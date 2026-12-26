"""Synthetic app-server events only; no model or production thread is opened."""
import asyncio
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from src.backend.codex_office import CodexOfficeBackend
from src.backend.codex_app_server import CodexAppServerProcess
from src.backend.bridge_ws import BridgeWS
from src.backend.session_store import SessionStore
from src.types import BackendType, ChatMessage, ModelBackendConfig, Session
from src.backend.codex_turn_events import RootEventScope, CodexProtocolError
from tests.test_codex_remote import _FakeAppServer


ROOT = 'remote-thread-1'
TURN = 'turn-1'


def event(method, *, thread=ROOT, turn=TURN, **params):
    return {'method': method, 'params': {'threadId': thread, 'turnId': turn, **params}}


def text(value, item='a1', **identity):
    return event('item/agentMessage/delta', itemId=item, delta=value, **identity)


def completed(status='completed', *, thread=ROOT, turn=TURN):
    return {'method': 'turn/completed', 'params': {'threadId': thread,
            'turn': {'id': turn, 'status': status, 'items': []}}}


def item_done(value, item='a1', **identity):
    return event('item/completed', item={'id': item, 'type': 'agentMessage', 'text': value},
                 completedAtMs=1, **identity)


def collab(item_id, tool, status, states, method='item/completed', **identity):
    return event(method, item={'id': item_id, 'type': 'collabAgentToolCall', 'tool': tool,
        'status': status, 'senderThreadId': ROOT, 'receiverThreadIds': list(states),
        'agentsStates': {child: {'status': value, 'message': 'PRIVATE_RESULT'} for child, value in states.items()},
        'prompt': 'PRIVATE_INPUT'}, **identity)


def activity(item_id, child, kind, method='item/completed', **identity):
    return event(method, item={'id': item_id, 'type': 'subAgentActivity', 'kind': kind,
        'agentThreadId': child, 'agentPath': '/root/' + child}, **identity)


class EventServer(_FakeAppServer):
    def __init__(self, events):
        super().__init__()
        self.messages = list(events)
        self.closed = False
        self.at_gate = asyncio.Event()
        self.release = asyncio.Event()
        self.reading = False

    async def next_message(self, timeout=None):
        if self.reading:
            raise AssertionError('second stdout reader')
        self.reading = True
        try:
            if self.messages and self.messages[0] is None:
                self.at_gate.set()
                await asyncio.wait_for(self.release.wait(), timeout)
                self.messages.pop(0)
            if not self.messages:
                raise RuntimeError('synthetic EOF')
            return self.messages.pop(0)
        finally:
            self.reading = False

    async def request(self, method, params, timeout=30):
        if self.reading:
            raise AssertionError('control request raced stdout reader')
        if method == 'thread/resume':
            self.requests.append((method, params))
            return {'thread': {'id': ROOT}}
        if method == 'turn/steer':
            self.requests.append((method, params))
            return {'turnId': TURN}
        return await super().request(method, params, timeout)

    async def close(self):
        self.closed = True


class CodexEventIsolationTests(unittest.IsolatedAsyncioTestCase):
    def make_backend(self):
        return CodexOfficeBackend(ModelBackendConfig(
            id='codex', type=BackendType.CODEX_OFFICIAL, label='Codex', model='synthetic'))

    async def run_events(self, events, **kwargs):
        server = EventServer(events)
        backend = self.make_backend()
        deltas = []
        with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
             patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
            result = await asyncio.wait_for(backend.send_message(
                messages=[], content='fixture', images=None, session_id='s', message_id='m',
                on_delta=deltas.append, app_server_local=True, **kwargs), 3)
        return result, deltas, server

    async def test_child_completion_keeps_root_connection_open_until_root_final(self):
        server = EventServer([text('ROOT_INTRO'), item_done('ROOT_INTRO'),
            text('CHILD_REVIEW', thread='child'), completed(thread='child'), None,
            text('ROOT_FINAL', item='final'), item_done('ROOT_FINAL', item='final'), completed()])
        backend = self.make_backend()
        deltas = []
        with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
             patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
            task = asyncio.create_task(backend.send_message(messages=[], content='fixture', images=None,
                session_id='s', message_id='m', on_delta=deltas.append, app_server_local=True))
            gate = asyncio.create_task(server.at_gate.wait())
            try:
                await asyncio.wait({task, gate}, timeout=2, return_when=asyncio.FIRST_COMPLETED)
                self.assertTrue(server.at_gate.is_set(), 'child completion closed the root before its final')
                self.assertFalse(task.done())
                self.assertFalse(server.closed)
                self.assertFalse(any(d.type in {'done', 'error'} for d in deltas))
                server.release.set()
                result = await asyncio.wait_for(task, 2)
            finally:
                gate.cancel()
                if not task.done():
                    server.release.set()
                    task.cancel()
                await asyncio.gather(gate, task, return_exceptions=True)
        self.assertTrue(result['success'])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'ROOT_INTROROOT_FINAL')
        self.assertEqual(sum(d.type == 'done' for d in deltas), 1)
        self.assertTrue(server.closed)

    async def test_completed_text_recovers_only_missing_suffix(self):
        result, deltas, _ = await self.run_events([text('ROOT_'), item_done('ROOT_FINAL'), completed()])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'ROOT_FINAL')
        self.assertTrue(result['success'])

    async def test_existing_tool_updates_do_not_split_a_later_streaming_message(self):
        for kind in ('commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'webSearch'):
            with self.subTest(kind=kind):
                tool = {'id': 't', 'type': kind}
                start = event('item/started', item=tool)
                result, deltas, _ = await self.run_events([
                    start, text('正在'), start, text('检查'), event('item/completed', item=tool),
                    item_done('正在检查。'), completed(),
                ])
                self.assertTrue(result['success'])
                self.assertEqual([d.type for d in deltas if d.type.startswith('tool_')],
                                 ['tool_start', 'tool_result'])
                self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), '正在检查。')

    async def test_pending_message_does_not_close_visible_text_until_it_emits(self):
        later = event('item/started', item={'type': 'agentMessage', 'id': 'b', 'text': ''})
        result, deltas, _ = await self.run_events([
            text('前'), later, text('', item='b'), text('一'), item_done('前一句'),
            item_done('下一句', item='b'), completed(),
        ])
        self.assertTrue(result['success'])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), '前一句下一句')

    async def test_out_of_order_text_still_fails_after_new_tool_or_other_visible_message(self):
        for boundary in (
            event('item/completed', item={'id': 'new', 'type': 'commandExecution'}),
            collab('new', 'spawnAgent', 'completed', {'child': 'running'}),
            text('NEXT', item='b'),
        ):
            for late in (text('LATE'), item_done('ROOTLATE')):
                with self.subTest(boundary=boundary, late=late):
                    result, deltas, _ = await self.run_events([text('ROOT'), boundary, late, completed()])
                    self.assertFalse(result['success'])
                    self.assertIn('text_order_conflict', result['error'])
                    self.assertIn('先核对进度，再继续', result['error'])
                    self.assertNotIn('LATE', ''.join(d.text for d in deltas if d.type == 'text_delta'))

    async def test_interrupted_is_not_success(self):
        result, deltas, _ = await self.run_events([text('PARTIAL'), completed('interrupted')])
        self.assertIs(result.get('success'), False)
        self.assertEqual(result['stopReason'], 'interrupted')
        self.assertTrue(any(d.type == 'error' for d in deltas))

    async def test_foreign_and_old_events_cannot_pollute_any_root_projection(self):
        events = [text('ROOT')]
        for identity in ({'thread': 'child'}, {'turn': 'old-turn'}):
            events.extend([
                text('FOREIGN', **identity), item_done('FOREIGN', **identity),
                event('item/reasoning/textDelta', itemId='r', delta='FOREIGN_THOUGHT', **identity),
                event('item/started', item={'type': 'commandExecution', 'id': 'cmd', 'command': 'FOREIGN_CMD'}, **identity),
                event('error', error={'message': 'FOREIGN_ERROR'}, willRetry=False, **identity),
                event('thread/tokenUsage/updated', tokenUsage={'total': {'inputTokens': 999, 'outputTokens': 999}}, **identity),
                completed('failed', **identity), completed('interrupted', **identity),
            ])
        events.extend([item_done('ROOT'),
            event('item/reasoning/textDelta', itemId='r', delta='ROOT_THOUGHT'),
            event('item/completed', item={'type': 'commandExecution', 'id': 'cmd',
                  'command': 'echo root', 'aggregatedOutput': 'ROOT_OUTPUT', 'exitCode': 0}), completed()])
        result, deltas, _ = await self.run_events(events)
        self.assertTrue(result['success'])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'ROOT')
        self.assertEqual([d.text for d in deltas if d.type == 'thinking'], ['ROOT_THOUGHT'])
        self.assertEqual([d.tool_call['output'] for d in deltas if d.type == 'tool_result'], ['ROOT_OUTPUT'])
        self.assertFalse(any(d.type == 'error' for d in deltas))
        self.assertIsNone(deltas[-1].usage)

    async def test_missing_and_conflicting_identity_fail_without_inventing_root(self):
        malformed = [
            {'method': 'item/agentMessage/delta', 'params': {'delta': 'BAD', 'itemId': 'a1'}},
            event('item/agentMessage/delta', itemId='a1', delta='BAD', turn=None),
            {'method': 'turn/completed', 'params': {'turn': {'id': TURN, 'status': 'completed'}}},
            {'method': 'turn/completed', 'params': {'threadId': ROOT, 'turnId': TURN,
                'turn': {'id': 'other', 'status': 'completed'}}},
            {'method': 'turn/completed', 'params': {'threadId': ROOT, 'turnId': TURN, 'turn': {'status': 'completed'}}},
        ]
        for bad in malformed:
            with self.subTest(event=bad):
                result, deltas, _ = await self.run_events([text('PARTIAL'), bad, completed()])
                self.assertFalse(result['success'])
                self.assertEqual(result['stopReason'], 'error')
                self.assertIn('Codex', result['error'])
                self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'PARTIAL')

    async def test_unknown_extensions_and_foreign_bad_terminal_are_ignored(self):
        result, deltas, _ = await self.run_events([
            {'method': 'new/extension', 'params': {'whatever': 'irrelevant'}},
            {'method': 'turn/completed', 'params': {'threadId': 'child', 'turn': {'status': 'nonsense'}}},
            item_done('FINAL'), completed()])
        self.assertTrue(result['success'])
        self.assertFalse(any(d.type == 'error' for d in deltas))

    async def test_native_failure_unknown_terminal_and_eof_are_not_success(self):
        for ending in ([completed('failed')], [completed(None)], [completed('inProgress')], []):
            with self.subTest(ending=ending):
                result, deltas, server = await self.run_events([text('PARTIAL'), *ending])
                self.assertFalse(result['success'])
                self.assertEqual(result['stopReason'], 'error')
                self.assertEqual(result['agentSessionId'], ROOT)
                self.assertTrue(server.closed)
                self.assertEqual(sum(d.type == 'done' for d in deltas), 1)
                self.assertTrue(any(d.type == 'error' for d in deltas))
                self.assertEqual(sum(m == 'turn/start' for m, _ in server.requests), 1)

    async def test_later_completion_preserves_failure_but_native_retry_can_recover(self):
        for retry in (True, False):
            with self.subTest(retry=retry):
                result, deltas, server = await self.run_events([text('ROOT'),
                    event('error', error={'message': 'first error'}, willRetry=retry),
                    item_done('ROOT_FINAL'), completed()])
                self.assertEqual(result['success'], retry)
                self.assertEqual(result.get('error'), None if retry else 'first error')
                self.assertEqual(any(d.type == 'error' for d in deltas), not retry)
                self.assertEqual(sum(m == 'turn/start' for m, _ in server.requests), 1)

    async def test_first_error_is_preserved_in_visible_stream_and_result(self):
        terminal = completed('failed')
        terminal['params']['turn']['error'] = {'message': 'second error'}
        result, deltas, _ = await self.run_events([
            event('error', error={'message': 'first error'}, willRetry=False), terminal])
        self.assertFalse(result['success'])
        self.assertEqual(result['error'], 'first error')
        self.assertEqual([d.error for d in deltas if d.type == 'error'], ['first error'])

    async def test_resume_identity_mismatch_preserves_original_binding_without_starting_turn(self):
        server = EventServer([])
        server.request = AsyncMock(return_value={'thread': {'id': 'unexpected-thread'}})
        with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
             patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
            result = await self.make_backend().send_message(messages=[], content='fixture', images=None,
                session_id='s', message_id='m', on_delta=lambda _: None, app_server_local=True, agent_session_id=ROOT)
        self.assertFalse(result['success'])
        self.assertEqual(result['agentSessionId'], ROOT)
        self.assertEqual([call.args[0] for call in server.request.call_args_list], ['thread/resume'])

    async def test_full_text_only_and_repeated_completion_emit_once_per_item(self):
        for prefix in ([], [text('WHOLE')], [text('WH'), text('OLE')]):
            with self.subTest(prefix=prefix):
                result, deltas, _ = await self.run_events([*prefix, item_done('WHOLE'), item_done('WHOLE'),
                    item_done('WHOLE', item='second'), completed()])
                self.assertTrue(result['success'])
                self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'WHOLEWHOLE')

    async def test_conflicting_and_late_text_preserves_already_displayed_order(self):
        cases = [
            ([text('first'), item_done('different')], 'first'),
            ([item_done('first'), item_done('different')], 'first'),
            ([item_done('first'), text('late')], 'first'),
            ([text('first'), text('second', item='b'), item_done('first_tail')], 'firstsecond'),
            ([text('first'), event('item/started', item={'type': 'commandExecution', 'id': 'cmd', 'command': 'x'}),
              item_done('first_tail')], 'first'),
            ([event('item/started', item={'type': 'agentMessage', 'id': 'a1', 'text': ''}),
              item_done('second', item='b'), item_done('late')], 'second'),
        ]
        for events, expected in cases:
            with self.subTest(events=events):
                result, deltas, _ = await self.run_events([*events, completed()])
                self.assertFalse(result['success'])
                self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), expected)

    async def test_only_root_mcp_screenshots_enter_the_reply_and_split_text(self):
        screenshot = '/api/skill-images/cua-' + 'a' * 64 + '.png'
        tool = {'type': 'mcpToolCall', 'id': 'shot', 'tool': 'cua_run_code',
                'arguments': {}, 'result': {'content': [{'type': 'text', 'text': 'AWU_SCREENSHOT:' + screenshot}]}}
        result, deltas, _ = await self.run_events([
            text('one'), event('item/completed', thread='child', item=tool), item_done('one two'),
            text('three', item='b'), event('item/completed', item=tool), item_done('three four', item='b'),
            completed(),
        ])
        self.assertFalse(result['success'])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'one twothree')
        tools = [d.tool_call for d in deltas if d.type == 'tool_result']
        self.assertEqual([t['id'] for t in tools], ['shot'])
        self.assertEqual([img['src'] for img in tools[0]['images']], [screenshot])

    async def test_identical_completed_item_after_tool_does_not_move_or_repeat_text(self):
        result, deltas, _ = await self.run_events([item_done('first'),
            event('item/completed', item={'type': 'commandExecution', 'id': 'cmd', 'command': 'x'}),
            item_done('first'), item_done('second', item='b'), completed()])
        self.assertTrue(result['success'])
        self.assertEqual([d.type for d in deltas if d.type in {'text_delta', 'tool_start', 'tool_result'}],
                         ['text_delta', 'tool_start', 'tool_result', 'text_delta'])

    async def test_root_child_activity_metadata_excludes_child_answer_and_prompt(self):
        activity = {'type': 'collabAgentToolCall', 'id': 'collab', 'tool': 'spawnAgent',
                    'senderThreadId': ROOT, 'receiverThreadIds': ['child'], 'status': 'completed',
                    'prompt': 'PRIVATE_PROMPT', 'agentsStates': {'child': {'status': 'completed', 'message': 'CHILD_ANSWER'}}}
        result, deltas, _ = await self.run_events([event('item/started', item=activity),
            text('CHILD_ANSWER', thread='child'), event('item/completed', item=activity), item_done('ROOT'), completed()])
        self.assertTrue(result['success'])
        tools = [d.tool_call for d in deltas if d.type.startswith('tool_')]
        self.assertEqual(len(tools), 2)
        self.assertIn('child', tools[-1]['output'])
        self.assertNotIn('CHILD_ANSWER', json.dumps(tools))
        self.assertNotIn('PRIVATE_PROMPT', json.dumps(tools))

    async def test_dispatch_wait_and_children_have_independent_outcomes(self):
        events = [
            collab('s', 'spawnAgent', 'completed', {'a': 'running'}),
            activity('start-a', 'a', 'started', method='item/started'),
            collab('w', 'wait', 'inProgress', {'a': 'running', 'b': 'pendingInit'}, method='item/started'),
            activity('stop-a', 'a', 'interrupted'),
            activity('start-a', 'a', 'started'),  # 同一观察的迟到包装
            collab('w', 'wait', 'interrupted', {'a': 'running', 'b': 'errored'}),
            collab('w', 'wait', 'interrupted', {'a': 'running', 'b': 'errored'}),
            activity('end-b', 'b', 'completed'),
            collab('bad', 'listAgents', 'failed', {}),
            activity('other', 'a', 'completed', thread='foreign'),
            activity('other', 'a', 'completed', turn='previous'),
            item_done('ROOT'), completed(),
        ]
        result, deltas, _ = await self.run_events(events)
        self.assertTrue(result['success'])
        actions = [(d.tool_call['id'], d.tool_call['status']) for d in deltas if d.type == 'tool_result']
        self.assertEqual(actions, [('s', 'done'), ('w', 'interrupted'), ('bad', 'error')])
        observations = [d.subagent for d in deltas if d.subagent]
        self.assertEqual([s['status'] for s in observations if s['taskId'] == 'a'],
                         ['running', 'running', 'interrupted'])
        self.assertEqual([s['status'] for s in observations if s['taskId'] == 'b'],
                         ['pendingInit', 'errored', 'errored'])
        self.assertEqual(len({s['parentToolUseId'] for s in observations}), 2)
        self.assertNotIn('PRIVATE_', json.dumps([d.to_dict() for d in deltas]))

    async def test_async_activity_preserves_root_text_and_explicit_restart(self):
        result, deltas, _ = await self.run_events([
            text('root'), activity('only', 'a', 'completed'),
            activity('interact', 'a', 'interacted'), activity('restart', 'a', 'started'),
            activity('restart', 'a', 'started'), item_done('root suffix'),
            collab('lookup', 'wait', 'completed', {'b': 'notFound', 'c': 'shutdown', 'd': 'futureValue'}),
            completed(),
        ])
        self.assertTrue(result['success'])
        self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'root suffix')
        self.assertEqual([(d.subagent['taskId'], d.subagent['status']) for d in deltas if d.subagent],
                         [('a', 'completed'), ('a', 'running'), ('b', 'notFound'), ('c', 'shutdown'), ('d', 'unknown')])

    async def test_child_and_old_usage_do_not_override_root_totals(self):
        def usage(n, **identity):
            return event('thread/tokenUsage/updated', tokenUsage={'total': {'inputTokens': n, 'outputTokens': 3},
                         'last': {'inputTokens': 10}, 'modelContextWindow': 1000}, **identity)
        for resumed in (False, True):
            result, deltas, _ = await self.run_events([
                usage(100), usage(999, thread='child'), usage(888, turn='old'), completed()],
                agent_session_id=ROOT if resumed else None)
            self.assertTrue(result['success'])
            saved = deltas[-1].usage
            self.assertEqual(saved['inputTokens'], 100)
            self.assertEqual(saved['contextId'], ROOT)
            self.assertEqual(saved['baselineRequired'], resumed)
            self.assertTrue(saved['cumulative'])
        thread_usage = usage(123)
        del thread_usage['params']['turnId']
        _, deltas, _ = await self.run_events([thread_usage, completed()])
        self.assertEqual(deltas[-1].usage['inputTokens'], 123)

    async def test_foreign_or_unverifiable_requests_get_rejection_not_root_authorization(self):
        requests = []
        for method in ('item/tool/requestUserInput', 'item/commandExecution/requestApproval',
                       'item/fileChange/requestApproval', 'item/tool/call'):
            for identity in ({'thread': 'child'}, {'turn': 'old'}, {'turn': None}):
                requests.append(dict(event(method, itemId='i', callId='i', **identity), id=len(requests)))
        requests.append({'method': 'unsupported/request', 'id': 'opaque-id', 'params': {}})
        async def unexpected(_request):
            self.fail('foreign request reached root authorization')
        result, deltas, server = await self.run_events([*requests, completed()],
            on_permission_request=unexpected, on_user_interaction=unexpected)
        self.assertTrue(result['success'])
        self.assertEqual([r[0] for r in server.responses], [r['id'] for r in requests])
        self.assertTrue(all('error' in r[1] for r in server.responses))
        self.assertFalse(any(d.type == 'error' for d in deltas))

    async def test_diagnostics_are_bounded_and_do_not_include_event_contents(self):
        events = []
        for n in range(300):
            events.extend([text('BODY_SECRET', thread='child'),
                event('item/reasoning/textDelta', itemId='r', delta='THOUGHT_SECRET', thread='child'),
                event('item/started', item={'type': 'dynamicToolCall', 'id': 't', 'arguments': 'TOKEN_SECRET'}, thread='child'),
                {'method': f'UNKNOWN_SECRET_{n}', 'params': {'token': 'TOKEN_SECRET'}}])
        output = io.StringIO()
        with redirect_stderr(output):
            result, deltas, _ = await self.run_events([*events, completed()])
        self.assertTrue(result['success'])
        self.assertLess(len(output.getvalue()), 2000)
        self.assertIn('300', output.getvalue())
        self.assertNotIn('SECRET', output.getvalue())
        self.assertFalse(any(d.type == 'error' for d in deltas))

    async def test_question_and_approval_survive_child_completion_and_native_steer(self):
        question = dict(event('item/tool/requestUserInput', itemId='q', isBlocking=True,
            questions=[{'id': 'answer', 'header': 'Choice', 'question': 'Which?', 'options': None}]), id='q-id')
        approval = dict(event('item/commandExecution/requestApproval', itemId='cmd', command='echo fixture'), id=42)
        server = EventServer([question, approval, completed(thread='child'), None, item_done('FINAL'), completed()])
        backend = self.make_backend()
        deltas, answers, permissions = [], [], []
        ready_answer, ready_approval, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
        async def answer(request):
            answers.append(request)
            ready_answer.set()
            await release.wait()
            return {'kind': 'answers', 'answers': {'answer': ['chosen']}}
        async def approve(request):
            permissions.append(request)
            ready_approval.set()
            await release.wait()
            return True
        with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
             patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
            task = asyncio.create_task(backend.send_message(messages=[], content='fixture', images=None,
                session_id='s', message_id='m', on_delta=deltas.append, app_server_local=True,
                on_user_interaction=answer, on_permission_request=approve))
            try:
                await asyncio.wait_for(asyncio.gather(ready_answer.wait(), ready_approval.wait(), server.at_gate.wait()), 2)
                self.assertFalse(task.done())
                self.assertFalse(server.closed)
                steered = await asyncio.wait_for(backend.steer_message(session_id='s', content='correction',
                    client_message_id='followup'), 2)
                self.assertEqual(steered['status'], 'ok')
                self.assertEqual(server.requests[-1][1]['expectedTurnId'], TURN)
                release.set()
                for _ in range(10):
                    if len(server.responses) == 2:
                        break
                    await asyncio.sleep(0)
                self.assertEqual(dict(server.responses)['q-id']['result']['answers']['answer']['answers'], ['chosen'])
                self.assertEqual(dict(server.responses)[42]['result'], {'decision': 'accept'})
                server.release.set()
                result = await asyncio.wait_for(task, 2)
            finally:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(result['success'])
        self.assertEqual(answers[0].native_thread_id, ROOT)
        self.assertEqual(permissions[0].native_request_id, '42')
        self.assertEqual(sum(d.type == 'done' for d in deltas), 1)

    async def test_stop_rejects_late_answers_and_permissions_and_interrupts_only_root(self):
        for method in ('item/tool/requestUserInput', 'item/commandExecution/requestApproval'):
            with self.subTest(method=method):
                request = dict(event(method, itemId='q', command='echo fixture',
                    questions=[{'id': 'a', 'header': 'A', 'question': 'Which?', 'options': None}]), id=77)
                server = EventServer([text('PARTIAL'), request, None, completed()])
                backend = self.make_backend()
                deltas, acknowledgements = [], []
                ready, release = asyncio.Event(), asyncio.Event()
                async def answer(request):
                    request.acknowledge = lambda ok: acknowledgements.append(ok)
                    ready.set()
                    await release.wait()
                    return {'kind': 'answers', 'answers': {'a': ['late']}}
                async def approve(request):
                    ready.set()
                    await release.wait()
                    return True
                with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
                     patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
                    task = asyncio.create_task(backend.send_message(messages=[], content='fixture', images=None,
                        session_id='s', message_id='m', on_delta=deltas.append, app_server_local=True,
                        on_user_interaction=answer, on_permission_request=approve))
                    try:
                        await asyncio.wait_for(asyncio.gather(ready.wait(), server.at_gate.wait()), 2)
                        backend.abort('s')
                        release.set()
                        result = await asyncio.wait_for(task, 2)
                    finally:
                        if not task.done():
                            task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                self.assertFalse(result['success'])
                self.assertEqual(result['stopReason'], 'interrupted')
                self.assertEqual(result['agentSessionId'], ROOT)
                self.assertFalse(server.responses, 'late authorization/answer written after stop')
                self.assertEqual([p for m, p in server.requests if m == 'turn/interrupt'],
                                 [{'threadId': ROOT, 'turnId': TURN}])
                self.assertTrue(server.closed)
                self.assertNotIn('s', backend._active_app_turns)
                self.assertEqual(sum(d.type == 'done' for d in deltas), 1)
                if method == 'item/tool/requestUserInput':
                    self.assertEqual(acknowledgements, [False])

    async def test_cleanup_does_not_release_replacement_active_connection(self):
        backend = self.make_backend()
        replacement = Mock(conn=object())
        class ReplacingServer(EventServer):
            async def next_message(self, timeout=None):
                message = await super().next_message(timeout)
                if message['method'] == 'turn/completed':
                    backend._active_app_turns['s'] = replacement
                return message
        server = ReplacingServer([completed()])
        with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
             patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
            await backend.send_message(messages=[], content='fixture', images=None, session_id='s',
                message_id='m', on_delta=lambda _: None, app_server_local=True)
        self.assertIs(backend._active_app_turns['s'], replacement)
        self.assertTrue(server.closed)

    async def test_environment_cleanup_evidence_retains_unknown_exit(self):
        for confirmed in (False, True):
            server = EventServer([completed('failed')])
            server.cleanup_confirmed = confirmed
            observer = Mock()
            with patch('src.backend.codex_environment.ProbeAppServerProcess', return_value=server), \
                 patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
                result = await self.make_backend().send_message(messages=[], content='fixture', images=None,
                    session_id='s', message_id='m', on_delta=lambda _: None, app_server_local=True,
                    environment_gate=AsyncMock(return_value=''), environment_observer=observer)
            self.assertFalse(result['success'])
            cleanup = [call.args[1] for call in observer.call_args_list if call.args[0] == 'cleanup']
            self.assertEqual(cleanup, [{'quiesced': confirmed, 'connection': server}])

    async def test_local_node_and_ssh_routes_share_same_root_rules(self):
        for mode in ('', 'node', 'ssh'):
            for model in ('model-a', 'model-b'):
                with self.subTest(mode=mode, model=model):
                    backend = self.make_backend()
                    server = EventServer([text('CHILD', thread='child'), completed(thread='child'),
                                          item_done('ROOT'), completed()])
                    session = Session(id='s', title='fixture', created_at=1, updated_at=1, messages=[],
                        working_dir='.', backend_id='codex',
                        codex_connection_mode=mode, codex_remote_host='fixture-host' if mode == 'ssh' else '')
                    kwargs = {}
                    BridgeWS._add_runtime_kwargs(backend, kwargs, {'model': model}, session)
                    deltas = []
                    with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
                         patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
                        result = await backend.send_message(messages=[], content='fixture', images=None,
                            session_id='s', message_id='m', on_delta=deltas.append, **kwargs)
                    self.assertTrue(result['success'])
                    self.assertEqual(''.join(d.text for d in deltas if d.type == 'text_delta'), 'ROOT')

    async def test_real_request_reader_preserves_queued_events_for_owner_filter(self):
        conn = CodexAppServerProcess()
        child = text('CHILD', thread='child')
        old = text('OLD', turn='old')
        conn.send = AsyncMock()
        conn._read_one = AsyncMock(side_effect=[child, old, {'id': 1, 'result': {'turn': {'id': TURN}}}, completed()])
        result = await conn.request('turn/start', {'threadId': ROOT})
        scope = RootEventScope(ROOT, result['turn']['id'])
        for expected in (child, old):
            message = await conn.next_message()
            self.assertEqual(message, expected)
            self.assertFalse(scope.owns(message['method'], message['params']))
        self.assertEqual(await conn.next_message(), completed())


class CodexBridgePersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_root_results_survive_real_store_and_one_visible_terminal(self):
        for ending in ('completed', 'interrupted', 'failed', 'eof'):
            with self.subTest(ending=ending), tempfile.TemporaryDirectory(prefix='awu-codex-store-') as tmp, \
                 patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': tmp}):
                store = SessionStore()
                self.assertEqual(store._dir.resolve(), (Path(tmp) / 'sessions').resolve())
                try:
                    backend = CodexOfficeBackend(ModelBackendConfig(id='codex', label='Codex', type=BackendType.CODEX_OFFICIAL))
                    events = [collab('s', 'spawnAgent', 'completed', {'a': 'running', 'b': 'pendingInit'}),
                              text('ROOT_INTRO'), item_done('ROOT_INTRO'),
                              text('CHILD', thread='child'), completed(thread='child'), None,
                              activity('stop', 'a', 'interrupted'),
                              text('ROOT_ANSWER', item='final'), item_done('ROOT_ANSWER', item='final')]
                    if ending != 'eof':
                        events.append(completed(ending))
                    server = EventServer(events)
                    session = Session(id='fixture', title='Fixture', created_at=1, updated_at=1,
                        messages=[ChatMessage(id='old', role='assistant', content='HISTORY'),
                                  ChatMessage(id='u', role='user', content='fixture'),
                                  ChatMessage(id='m', role='assistant', content='', streaming=True)],
                        working_dir=tmp, backend_id='codex')
                    store.save(session, async_=False)
                    bridge = BridgeWS.__new__(BridgeWS)
                    bridge._get_backend = lambda _: backend
                    bridge._backend_configs = [backend.config]
                    bridge._collect_backend_skills = Mock(return_value=([], {}))
                    bridge._clear_skip_permission = Mock()
                    bridge._emit_session_updated = Mock()
                    bridge._completed_followup = Mock()
                    bridge._session_store = store
                    deltas = []
                    bridge._emit_delta = deltas.append
                    with patch('src.backend.codex_office.CodexAppServerProcess', return_value=server), \
                         patch('src.backend.codex_office.resolve_codex_cli', return_value='codex'):
                        task = asyncio.create_task(bridge._async_send_with_kit_tools(session=session, backend_id='codex',
                            content='fixture', images=None, message_id='m', runtime={}))
                        try:
                            await asyncio.wait_for(server.at_gate.wait(), 2)
                            self.assertFalse(task.done())
                            self.assertTrue(session.messages[-1].streaming)
                            self.assertEqual(session.messages[-1].content, 'ROOT_INTRO')
                            self.assertEqual([tc.status for tc in session.messages[-1].tool_calls],
                                             ['done', 'running', 'pendingInit'])
                            self.assertFalse(any(d.type == 'done' for d in deltas))
                            server.release.set()
                            success = await asyncio.wait_for(task, 3)
                        finally:
                            if not task.done():
                                task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
                    await store.save_confirmed(session)
                    saved = store.load(session.id)
                    self.assertEqual(success, ending == 'completed')
                    self.assertEqual(saved.messages[-1].content, 'ROOT_INTROROOT_ANSWER')
                    cards = saved.messages[-1].tool_calls
                    self.assertEqual([(tc.subagent['codexRole'], tc.status) for tc in cards],
                                     [('action', 'done'), ('agent', 'interrupted'), ('agent', 'pendingInit')])
                    self.assertEqual(cards[1].subagent['agentPath'], '/root/a')
                    self.assertEqual(saved.messages[0].content, 'HISTORY')
                    self.assertEqual(bool(saved.messages[-1].error), ending != 'completed')
                    self.assertFalse(saved.messages[-1].streaming)
                    self.assertEqual(saved.agent_session_id, ROOT)
                    self.assertEqual(sum(d.type == 'done' for d in deltas), 1)
                    self.assertEqual(deltas[-1].error, saved.messages[-1].error)
                    self.assertEqual(sum(m == 'turn/start' for m, _ in server.requests), 1)
                finally:
                    store.close()


class CodexSchemaEvidenceTests(unittest.TestCase):
    def test_locked_schema_matches_identity_boundary(self):
        fixture = Path(__file__).parent / 'fixtures/codex-0.167.0/event-identity-schema.json'
        evidence = json.loads(fixture.read_text(encoding='utf-8'))
        self.assertEqual(evidence['version'], 'codex-cli 0.167.0')
        for name, schema in evidence['schemas'].items():
            self.assertEqual(len(schema['sha256']), 64)
            self.assertIn('threadId', schema['required'])
            self.assertIn('turn' if name == 'TurnCompletedNotification' else 'turnId', schema['required'])
        self.assertEqual(set(evidence['schemas']['TurnCompletedNotification']['TurnStatus']['enum']),
                         {'completed', 'interrupted', 'failed', 'inProgress'})
        old = json.loads((fixture.parent.parent / 'codex-0.166.0/ToolRequestUserInputParams.json').read_text())
        new = evidence['schemas']['ToolRequestUserInputParams']
        for key in ('threadId', 'turnId', 'itemId'):
            self.assertEqual(old['properties'][key], new['properties'][key])

    def test_root_scope_has_no_arrival_or_item_id_fallback(self):
        scope = RootEventScope(ROOT, TURN)
        for params in ({}, {'threadId': ROOT}, {'threadId': None, 'turnId': TURN}):
            with self.assertRaises(CodexProtocolError):
                scope.owns('item/agentMessage/delta', params)
        self.assertFalse(scope.owns('item/agentMessage/delta', {'threadId': ROOT, 'turnId': 'old', 'itemId': 'a1'}))
        self.assertTrue(scope.owns('item/agentMessage/delta', {'threadId': ROOT, 'turnId': TURN, 'itemId': 'a1'}))
