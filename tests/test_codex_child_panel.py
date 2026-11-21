"""子代理面板的原生轮次隔离、投递目标、回执和有界日志读取。"""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from src.backend.bridge_ws import BridgeWS
from src.backend.codex_app_server import CodexRequestRejected
from src.backend.codex_child_panel import Assignment, _saved_assignment, child_detail
from src.backend.codex_office import CodexOfficeBackend, _ActiveAppTurn
from src.types import BackendType, ChatMessage, ModelBackendConfig, ToolCallInfo


class ChildTransport:
    host = ''

    def __init__(self):
        self.direct = True
        self.parent = 'parent'
        self.status = 'inProgress'
        self.root_status = 'inProgress'
        self.writes = []
        self.failure = None

    async def request(self, method, params, **kwargs):
        if method == 'thread/read':
            return {'thread': {'id': 'a', 'parentThreadId': self.parent, 'canAcceptDirectInput': self.direct,
                    'source': {'subAgent': {'thread_spawn': {'agent_path': '/root/a', 'parent_thread_id': self.parent}}}}}
        if method == 'thread/turns/list':
            if params['threadId'] == 'parent':
                return {'data': [{'id': 'r', 'status': self.root_status}]}
            return {'data': [{'id': 'child-turn', 'rootTurnId': 'r', 'status': self.status, 'items': [
                {'type': 'userMessage', 'content': [{'type': 'text', 'text': '【AWU 应用操作工具】secret【用户本轮请求】 inspect'}]},
                {'type': 'reasoning', 'summary': 'private'},
                {'type': 'commandExecution', 'id': 'tool', 'command': 'check', 'aggregatedOutput': 'token=secret'},
                {'type': 'agentMessage', 'id': 'answer', 'phase': 'final_answer', 'text': 'visible result'}]},
                {'id': 'old-child', 'rootTurnId': 'other', 'items': [{'type': 'agentMessage', 'text': 'other turn'}]}]}
        self.writes.append((method, params))
        if self.failure:
            raise self.failure
        return {'turnId': params['expectedTurnId']} if method == 'turn/steer' else {}


class ChildPanelTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.conn = ChildTransport()
        self.evidence = Assignment()
        self.backend = CodexOfficeBackend(ModelBackendConfig('test', BackendType.CODEX_OFFICIAL, 'test'))
        self.handle = _ActiveAppTurn(self.conn, 'parent', 'r', message_id='m', assignments={'a': self.evidence})
        self.backend._active_app_turns['s'] = self.handle

    async def submit(self, action, turn='child-turn', content='', rid='req'):
        task = asyncio.create_task(self.backend.request_child('s', 'm', 'r', 'a', action, turn, content, rid))
        await asyncio.sleep(0)
        await self.backend._drain_steer_requests(self.handle, 's')
        return await task

    async def test_scoped_detail_and_saved_readonly(self):
        self.evidence.observe_child('turn/started', {'turn': {'id': 'child-turn', 'rootTurnId': 'r'}}, 'r')
        self.evidence.observe_child('item/started', {'turnId': 'child-turn',
            'item': {'id': 'live', 'type': 'mcpToolCall', 'tool': 'inspect'}}, 'r')
        detail = await self.submit('read')
        self.assertEqual(detail['task'], 'inspect')
        self.assertEqual(detail['result'], 'visible result')
        self.assertEqual([r['id'] for r in detail['timeline']], ['tool', 'live'])
        for excluded in ('private', 'secret', 'other turn'):
            self.assertNotIn(excluded, json.dumps(detail))
        saved = await child_detail(self.conn, 'parent', 'r', 'a', self.evidence, live=False)
        self.assertFalse(saved['canInterrupt'])
        self.assertFalse(saved['controlTurn'])
        self.conn.parent = 'unrelated'
        self.assertFalse((await self.submit('read'))['timeline'])

    async def test_direct_target_and_duplicate_receipt(self):
        reply = await self.submit('send', content='hello')
        self.assertEqual(reply['delivery'], 'child')
        self.assertEqual(await self.submit('send', content='hello'), reply)
        self.assertEqual((await self.submit('send', content='changed'))['status'], 'error')
        self.assertEqual(len(self.conn.writes), 1)
        self.assertEqual(self.conn.writes[0][1]['threadId'], 'a')
        self.assertEqual(self.conn.writes[0][1]['expectedTurnId'], 'child-turn')

    async def test_v2_relay_is_explicit_and_interrupt_targets_child(self):
        self.conn.direct = False
        self.assertEqual((await self.submit('send', content='hello'))['status'], 'unavailable')
        reply = await self.submit('relay', content='hello', rid='relay')
        self.assertEqual(reply['delivery'], 'parent')
        method, params = self.conn.writes[-1]
        self.assertEqual((method, params['threadId'], params['expectedTurnId']), ('turn/steer', 'parent', 'r'))
        self.assertIn('/root/a', params['input'][0]['text'])
        self.assertEqual((await self.submit('interrupt', rid='stop'))['status'], 'ok')
        self.assertEqual(self.conn.writes[-1], ('turn/interrupt', {'threadId': 'a', 'turnId': 'child-turn'}))

    async def test_stale_messages_children_turns_and_terminal(self):
        for message, root, child in [('other', 'r', 'a'), ('m', 'old', 'a'), ('m', 'r', 'b'), ('m', 'r', 'parent')]:
            value = await self.backend.request_child('s', message, root, child, 'interrupt', 'child-turn', '', 'attempt')
            self.assertEqual(value['status'], 'unavailable')
        self.assertEqual((await self.submit('interrupt', turn='old'))['status'], 'unavailable')
        self.conn.status = 'completed'
        self.assertEqual((await self.submit('interrupt', rid='stop'))['status'], 'unavailable')
        self.conn.status = 'inProgress'
        self.conn.root_status = 'completed'
        self.assertEqual((await self.submit('interrupt', rid='late'))['status'], 'unavailable')
        self.assertFalse(self.conn.writes)

    async def test_native_rejection_and_lost_receipt(self):
        self.conn.failure = CodexRequestRejected('synthetic')
        self.assertEqual((await self.submit('interrupt'))['status'], 'rejected')
        self.conn.failure = RuntimeError('lost')
        self.assertEqual((await self.submit('interrupt', rid='lost'))['status'], 'unknown')
        self.assertEqual((await self.submit('interrupt', rid='lost'))['status'], 'unknown')
        self.assertEqual(len(self.conn.writes), 2)

    async def test_rpc_resolves_message_membership_and_rechecks_window_before_control(self):
        bridge = BridgeWS.__new__(BridgeWS)
        card = ToolCallInfo('子代理', id='codex-agent:r:a', subagent={'codexRole': 'agent', 'taskId': 'a'})
        message = ChatMessage('m', 'assistant', '', streaming=True, tool_calls=[card], backend_id='test')
        bridge._active_sessions = {'s': SimpleNamespace(messages=[message], backend_id='test')}
        bridge._backends = {'test': self.backend}
        bridge._require_session_access = Mock()
        bridge._require_session_conversation = Mock()
        bridge._window_guard = Mock(side_effect=PermissionError('lease changed'))
        with self.assertRaises(ValueError):
            await bridge._rpc_codexChildDetail('s', 'wrong-message', 'r', 'a')
        with self.assertRaises(ValueError):
            await bridge._rpc_codexChildDetail('s', 'm', 'r', 'other')
        task = asyncio.create_task(bridge._rpc_codexChildControl('s', 'm', 'r', 'a', 'interrupt', 'child-turn', '', 'rpc'))
        await asyncio.sleep(0)
        await self.backend._drain_steer_requests(self.handle, 's')
        self.assertEqual((await task)['status'], 'unavailable')
        bridge._window_guard.assert_called_once_with('s')
        self.assertFalse(self.conn.writes)
        bridge._require_session_access.side_effect = PermissionError('foreign owner')
        with self.assertRaises(PermissionError):
            await bridge._rpc_codexChildDetail('s', 'm', 'r', 'a')

    def test_v2_assignment_requires_matching_file_thread_turn_and_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'rollout-test-parent.jsonl'
            rows = [{'type': 'session_meta', 'payload': {'id': 'parent'}},
                    {'type': 'response_item', 'payload': {'type': 'function_call', 'namespace': 'collaboration',
                     'name': 'spawn_agent', 'arguments': '{"message":"work"}', 'call_id': 'call',
                     'internal_chat_message_metadata_passthrough': {'turn_id': 'r'}}}]
            path.write_text('\n'.join(json.dumps(row) for row in rows), encoding='utf-8')
            self.assertEqual(_saved_assignment(str(path), 'parent', 'r', 'call'), 'work')
            for root, turn, call in [('parent', 'r', 'x'), ('parent', 'x', 'call'), ('x', 'r', 'call')]:
                self.assertFalse(_saved_assignment(str(path), root, turn, call))
