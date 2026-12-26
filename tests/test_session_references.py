import unittest
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from src.backend.bridge_ws import BridgeWS
from src.backend.codex_app_server import CodexRequestRejected
from src.backend.codex_session_references import ReferenceScope, thread_context
from src.types import ChatMessage, Session


class SessionReferenceContextTests(unittest.TestCase):
    def test_normal_session_reference_keeps_visible_recent_messages(self):
        bridge = BridgeWS.__new__(BridgeWS)
        referenced = SimpleNamespace(
            id="session-ref",
            title="参考会话",
            backend_id="backend-ref",
            session_type="normal",
            messages=[
                ChatMessage(id="m1", role="user", content="关键背景"),
                ChatMessage(id="m2", role="assistant", content="已确认方案"),
            ],
        )
        bridge._resolve_session_ref_token = lambda token, _current: (
            referenced if token == "session-ref" else None
        )

        expanded = bridge._build_session_reference_context(
            "继续处理 @SESSION:session-ref ", "session-current",
        )

        self.assertIn("Referenced session: 参考会话 (session-ref)", expanded)
        self.assertIn("关键背景", expanded)
        self.assertIn("已确认方案", expanded)
        self.assertTrue(expanded.endswith("继续处理 @SESSION:session-ref "))

    def test_loop_session_reference_uses_stage_digest_instead_of_empty_chat(self):
        bridge = BridgeWS.__new__(BridgeWS)
        loop_state = object()
        referenced = SimpleNamespace(
            id="loop-ref",
            title="自动 LOOP",
            backend_id="backend-ref",
            session_type="loop",
            messages=[],
        )
        bridge._resolve_session_ref_token = lambda _token, _current: referenced
        bridge._loop_state = lambda sid: loop_state if sid == "loop-ref" else None
        bridge._loop_context_digest = lambda state: (
            "阶段(stage): loopexecute\n全局目标(goal): 完成交付"
            if state is loop_state else ""
        )

        expanded = bridge._build_session_reference_context(
            "参考 @SESSION:loop-ref 再规划", "session-current",
        )

        self.assertIn("阶段(stage): loopexecute", expanded)
        self.assertIn("全局目标(goal): 完成交付", expanded)
        self.assertNotIn("(empty session)", expanded)

    def test_plain_prompt_is_not_rewritten(self):
        bridge = BridgeWS.__new__(BridgeWS)
        prompt = "没有引用的普通提示"

        self.assertIs(bridge._build_session_reference_context(prompt, "current"), prompt)


class LoopSessionReferenceBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_loop_agent_expands_references_before_backend_call(self):
        captured = {}

        class Backend:
            async def send_message(self, **kwargs):
                captured.update(kwargs)
                return {}

            def clear_cancelled(self, _session_id):
                return None

        backend = Backend()
        bridge = BridgeWS.__new__(BridgeWS)
        bridge._loop_active_backends = {}
        bridge._project_check_write = Mock()
        bridge._prepare_runtime_skills = AsyncMock()
        bridge._new_backend_instance = lambda _backend_id: backend
        bridge._build_session_reference_context = lambda prompt, sid: (
            f"expanded[{sid}]:{prompt}"
        )
        bridge._emit_loop_progress = lambda *_args, **_kwargs: None
        bridge._add_runtime_kwargs = lambda *_args, **_kwargs: None
        session = Session(
            id="loop-current", title="Loop", messages=[], created_at=0, updated_at=0,
            backend_id="backend-current",
            agent_session_id=None,
            working_dir=".",
            sandbox_enabled=False,
        )

        await bridge._loop_run_agent(
            session,
            "使用 @SESSION:loop-ref",
            sub_stage="idea",
            seq=-1,
            resume=False,
        )

        self.assertEqual(
            captured["content"],
            "expanded[loop-current]:使用 @SESSION:loop-ref",
        )


class NativeReferenceTests(unittest.IsolatedAsyncioTestCase):
    tid = '12345678-1111-2222-3333-444444444444'
    other = '12345678-1111-2222-3333-555555555555'

    def setUp(self):
        self.bridge = BridgeWS.__new__(BridgeWS)
        self.session = Session('chat', 'Chat', 0, 0, [], working_dir='/here', backend_id='dsh', owner_id='local')
        self.rows = [self.session.meta_dict()]
        self.bridge._active_sessions = {'chat': self.session}
        self.bridge._session_store = Mock(list=lambda: self.rows)
        self.thread = {'id': self.tid, 'name': '设计记录', 'cwd': '/work', 'source': 'cli', 'updatedAt': 123,
            'turns': [{'status': 'completed', 'items': [
                {'type': 'userMessage', 'content': [{'type': 'text', 'text': '<user_request>\n【AWU 应用操作工具】secret\n【用户本轮请求】\n用户的原问题</user_request>'}]},
                {'type': 'reasoning', 'text': 'secret'}, {'type': 'commandExecution', 'output': 'secret'},
                {'type': 'agentMessage', 'text': '有据可查的结论'}]}]}
        self.rpc = AsyncMock(side_effect=self.reply)

        @asynccontextmanager
        async def connection(session):
            self.assertIs(session, self.session)
            yield SimpleNamespace(request=self.rpc)
        self.bridge._codex_reference_connection = connection

    def reply(self, method, params, timeout=30):
        if method == 'thread/list':
            if params['archived']:
                return {'data': [], 'nextCursor': None}
            if not params.get('cursor'):
                return {'data': [], 'nextCursor': 'page2'}
            return {'data': [self.thread], 'nextCursor': None}
        if method == 'thread/turns/list':
            self.assertEqual(params['threadId'], self.tid)
            return {'data': list(reversed(self.thread['turns'])), 'nextCursor': None}
        self.assertEqual(method, 'thread/read')
        if params['threadId'] != self.tid:
            raise CodexRequestRejected('not found')
        return {'thread': self.thread}

    async def test_picker_pages_then_selected_history_only_and_bounded(self):
        rows = json.loads(await self.bridge._rpc_listCodexSessionRefs('chat', '设计'))
        self.assertEqual(rows, [{'id': self.tid, 'title': '设计记录', 'cwd': '/work'}])
        self.assertEqual([call.args[0] for call in self.rpc.await_args_list], ['thread/list'] * 3)
        self.rpc.reset_mock()
        prompt = f'继续 @CODEXSESSION:{self.tid}，再比较 @codexsession:{self.tid}'
        expanded = await self.bridge._expand_session_references(prompt, self.session)
        for value in ('设计记录', '/work', '用户的原问题', '有据可查的结论'):
            self.assertIn(value, expanded)
        self.assertNotIn('secret', expanded)
        self.assertTrue(expanded.endswith(prompt))
        self.assertEqual([call.args[0] for call in self.rpc.await_args_list], ['thread/read', 'thread/turns/list'])
        self.assertFalse(self.rpc.await_args_list[0].args[1]['includeTurns'])
        self.thread['turns'][0]['items'] *= 40
        for item in self.thread['turns'][0]['items']:
            if item['type'] == 'agentMessage':
                item['text'] = 'x' * 6000
        recent = thread_context(self.thread)['recentMessages']
        self.assertLessEqual(len(recent), 12)
        self.assertLess(sum(len(m['text']) for m in recent), 8020)

    async def test_missing_unavailable_private_and_foreign(self):
        for failure in (CodexRequestRejected('missing'), OSError('offline')):
            self.rpc.side_effect = failure
            prompt = f'请继续 @CODEXSESSION:{self.other}'
            self.assertEqual(await self.bridge._expand_session_references(prompt, self.session), prompt)
            self.assertEqual(json.loads(await self.bridge._rpc_listCodexSessionRefs('chat')), [])
        self.rpc.side_effect = self.reply
        binding = {'id': 'bound', 'agentSessionId': self.tid, 'ownerId': 'local', 'isPrivate': True}
        self.rows.append(binding)
        self.assertEqual(json.loads(await self.bridge._rpc_listCodexSessionRefs('chat')), [])
        self.assertEqual(len(json.loads(await self.bridge._rpc_listCodexSessionRefs('chat', '', True))), 1)
        binding['ownerId'] = 'another-user'
        self.rpc.reset_mock()
        self.assertEqual(await self.bridge._codex_reference_context(self.session, [self.tid]), '')
        self.assertFalse(self.rpc.await_args.args[1]['includeTurns'])
        binding['ownerId'] = 'local'
        self.thread['source'] = {'subAgent': {}}
        self.assertEqual(await self.bridge._codex_reference_context(self.session, [self.tid]), '')
        self.assertFalse(self.rpc.await_args.args[1]['includeTurns'])
        self.assertFalse(ReferenceScope([], 'guest', False).allows(self.thread, True))

    async def test_other_reference_content_is_never_scanned(self):
        self.bridge._build_session_reference_context = lambda *_: '引用中的文字 @CODEXSESSION:' + self.tid
        await self.bridge._expand_session_references('只使用 @SESSION:old', self.session)
        self.rpc.assert_not_awaited()

    async def test_ssh_or_unconfigured_session_does_not_start_app_server(self):
        del self.bridge._codex_reference_connection
        self.bridge._backend_configs = []
        for mode in ('ssh', ''):
            self.session.codex_connection_mode = mode
            self.assertEqual(await self.bridge._rpc_listCodexSessionRefs('chat'), '[]')
            self.assertEqual(await self.bridge._codex_reference_context(self.session, [self.tid]), '')


if __name__ == "__main__":
    unittest.main()
