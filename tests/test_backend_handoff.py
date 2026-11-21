"""跨 Backend 交接：临时 SessionStore、假模型边界；不接触生产会话。"""
import asyncio
import json
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from src.backend.backend_handoff import handoff_packet, render_handoff, target_id
from src.types import BackendType, ChatMessage, ImageAttachment, ThinkingBlock, ToolCallInfo
from tests.test_session_appearance import _fixture
from tests import test_harness_image_bridge as image_bridge


class BackendHandoffTests(unittest.IsolatedAsyncioTestCase):
    def prepare(self, bridge, source):
        bridge._require_agent_execution_enabled = Mock()
        bridge._window_guard = Mock()
        bridge._session_destroy_busy_reason = Mock(return_value='')
        bridge._has_native_session_activity = Mock(return_value=False)
        bridge._loop_control_reserved = Mock(return_value=False)
        bridge._backend_configs = [
            SimpleNamespace(id=source.backend_id, type=BackendType.DEEPSEEK_HARNESS, enabled=True),
            SimpleNamespace(id='target', type=BackendType.CODEX_OFFICIAL, enabled=True),
        ]

    def fingerprint(self, bridge, source):
        return json.loads(bridge._rpc_sessionBackendHandoffPreview(source.id))['fingerprint']

    async def create(self, bridge, source, request='request', fingerprint=None):
        return json.loads(await bridge._rpc_sessionBackendHandoffCreate(
            source.id, 'target', request, fingerprint or self.fingerprint(bridge, source), '核对 tests 后继续'))

    async def test_both_directions_keep_source_and_create_fresh_binding_same_directory(self):
        for original, target in [(BackendType.DEEPSEEK_HARNESS, BackendType.CODEX_OFFICIAL),
                                 (BackendType.CODEX_OFFICIAL, BackendType.DEEPSEEK_HARNESS)]:
            with self.subTest(original=original), _fixture() as (store, source, bridge, events):
                self.prepare(bridge, source)
                bridge._backend_configs[0].type = original
                bridge._backend_configs[1].type = target
                source.agent_session_id = 'old-native-thread'
                source.model_override = 'source-model'
                source.reasoning_effort = 'high'
                source.constraints = 'keep constraints'
                source.abilities = {'skills': ['keep']}
                source.token_usage = {'tokens': 789}
                source.codex_thread_attached = True
                store.save(source, async_=False)
                store.commit_appearance(source.id, {'isPrivate': True}, expected_revision=0, request_id='private')
                before = store._session_path(source.id).read_bytes()
                result = await self.create(bridge, source)
                self.assertEqual(result['status'], 'succeeded')
                new = store.load(result['session']['id'])
                self.assertNotEqual(new.id, source.id)
                self.assertEqual(new.working_dir, source.working_dir)
                self.assertEqual(new.backend_id, 'target')
                self.assertEqual(new.constraints, source.constraints)
                self.assertEqual(new.abilities, source.abilities)
                self.assertTrue(new.is_private)
                self.assertEqual(new.messages, [])
                for field in ('agent_session_id', 'model_override', 'reasoning_effort', 'token_usage',
                              'codex_thread_attached', 'codex_connection_mode', 'is_archived'):
                    self.assertFalse(getattr(new, field), field)
                self.assertEqual(before, store._session_path(source.id).read_bytes())
                self.assertEqual(source.agent_session_id, 'old-native-thread')
                self.assertEqual(new.backend_handoff['userNote'], '核对 tests 后继续')
                self.assertEqual([e['type'] for e in events], ['session_created'])
                self.assertEqual(result['session']['handoffSourceId'], source.id)

    async def test_duplicate_concurrent_submission_and_read_only_status(self):
        with _fixture() as (store, source, bridge, events):
            self.prepare(bridge, source)
            fingerprint = self.fingerprint(bridge, source)
            replies = await asyncio.gather(*(self.create(bridge, source, fingerprint=fingerprint) for _ in range(3)))
            self.assertEqual([r['status'] for r in replies].count('succeeded'), 1)
            self.assertEqual(len(store.list()), 2)
            self.assertEqual(len(events), 1)
            with patch.object(store, 'save_confirmed', side_effect=AssertionError('wrote body')), \
                    patch.object(store, '_save_index_sync', side_effect=AssertionError('wrote index')):
                status = json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'request'))
                self.assertEqual(status['status'], 'succeeded')
                self.assertEqual((await self.create(bridge, source, fingerprint=fingerprint))['session']['id'], status['session']['id'])
                self.assertEqual(json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'unused'))['status'], 'not_found')
            with self.assertRaises(ValueError):
                await bridge._rpc_sessionBackendHandoffCreate(source.id, 'target', 'request', fingerprint, 'changed note')
            with self.assertRaises(ValueError):
                await self.create(bridge, source, fingerprint='different-preview')

    async def test_stale_preview_busy_disabled_ssh_loop_and_foreign_owner(self):
        with _fixture() as (store, source, bridge, events):
            self.prepare(bridge, source)
            fingerprint = self.fingerprint(bridge, source)
            source.messages.append(ChatMessage('new', 'user', 'changed goal'))
            self.assertIn('预览', (await self.create(bridge, source, fingerprint=fingerprint))['message'])
            for attr, value, restored in [('session_type', 'loop', 'normal'), ('relation_kind', 'review', None),
                                          ('codex_connection_mode', 'ssh', None)]:
                setattr(source, attr, value)
                self.assertEqual((await self.create(bridge, source))['status'], 'error')
                setattr(source, attr, restored)
            bridge._has_native_session_activity.return_value = True
            self.assertEqual((await self.create(bridge, source))['status'], 'error')
            bridge._has_native_session_activity.return_value = False
            bridge._backend_configs[1].enabled = False
            self.assertEqual((await self.create(bridge, source))['status'], 'error')
            bridge._backend_configs[1].enabled = True
            bridge._backend_configs[1].type = BackendType.DASHSCOPE_IMAGE
            self.assertEqual((await self.create(bridge, source))['status'], 'error')
            self.assertEqual(len(store.list()), 1)
            self.assertEqual(events, [])
            bridge._current_owner_id = lambda: 'foreign'
            for read in [lambda: bridge._rpc_sessionBackendHandoffPreview(source.id),
                         lambda: bridge._rpc_sessionBackendHandoffGet(source.id),
                         lambda: bridge._rpc_sessionBackendHandoffStatus(source.id, 'request')]:
                with self.assertRaises(PermissionError): read()
            with self.assertRaises(PermissionError): await self.create(bridge, source)

    async def test_body_failure_and_incomplete_index_never_claim_success(self):
        with _fixture() as (store, source, bridge, events):
            self.prepare(bridge, source)
            before = store._session_path(source.id).read_bytes()
            with patch.object(store, 'save_confirmed', side_effect=OSError('full')):
                with self.assertRaises(OSError): await self.create(bridge, source, 'failed')
            self.assertEqual(json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'failed'))['status'], 'not_found')
            fingerprint = self.fingerprint(bridge, source)
            with patch.object(store, '_save_index_sync', side_effect=OSError('index unavailable')), \
                    patch.object(store, '_save_index_debounced'):
                with self.assertRaises(OSError): await self.create(bridge, source, fingerprint=fingerprint)
                self.assertEqual(json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'request'))['status'], 'incomplete')
            self.assertEqual(events, [])
            self.assertEqual((await self.create(bridge, source, fingerprint=fingerprint))['status'], 'succeeded')
            self.assertEqual(len(store.list()), 2)
            self.assertEqual(len(events), 1)
            self.assertEqual(before, store._session_path(source.id).read_bytes())

    async def test_cancelled_waiter_does_not_cancel_commit_and_changed_retry_is_rejected(self):
        with _fixture() as (store, source, bridge, events):
            self.prepare(bridge, source)
            entered, release = asyncio.Event(), asyncio.Event()
            save = store.save_confirmed
            async def delayed(candidate):
                entered.set()
                await release.wait()
                await save(candidate)
            fingerprint = self.fingerprint(bridge, source)
            with patch.object(store, 'save_confirmed', side_effect=delayed):
                waiter = asyncio.create_task(self.create(bridge, source, fingerprint=fingerprint))
                await entered.wait()
                with self.assertRaises(ValueError):
                    await bridge._rpc_sessionBackendHandoffCreate(source.id, 'target', 'request', fingerprint, 'changed')
                waiter.cancel()
                with self.assertRaises(asyncio.CancelledError): await waiter
                self.assertEqual(json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'request'))['status'], 'pending')
                tasks = list(bridge._backend_handoff_tasks.values())
                self.assertIn('Backend 交接正在保存', bridge._update_busy_reasons(''))
                release.set()
                await asyncio.gather(*tasks)
            self.assertEqual(json.loads(bridge._rpc_sessionBackendHandoffStatus(source.id, 'request'))['status'], 'succeeded')
            self.assertEqual(len(events), 1)

    def test_packet_has_bounded_observations_without_hidden_context_or_old_credentials(self):
        with _fixture() as (_store, source, _bridge, _events):
            source.messages = [ChatMessage('first', 'user', 'initial objective')]
            source.messages.extend(ChatMessage(str(i), 'assistant', 'head ' + 'x' * 4000 + ' tail',
                thinking_blocks=[ThinkingBlock('private reasoning')], images=[ImageAttachment('image', 'private-image')],
                tool_calls=[ToolCallInfo('shell', f't{i}', input='token=private-token', output='observed result')]) for i in range(20))
            source.messages.append(ChatMessage('last', 'user', '【AWU 应用操作工具】token=old-grant\n【用户本轮请求】current request'))
            packet = handoff_packet(source)
            rendered = render_handoff(packet)
            self.assertIn('initial objective', rendered)
            self.assertIn('current request', rendered)
            self.assertIn('observed result', rendered)
            for excluded in ('private reasoning', 'private-image', 'private-token', 'old-grant'):
                self.assertNotIn(excluded, rendered)
            self.assertTrue(packet['truncated'])
            self.assertTrue(packet['redacted'])
            self.assertEqual(packet['omittedAttachments'], 20)
            self.assertEqual(packet['includedMessages'], 11)
            self.assertLess(len(rendered), 40000)
            for _ in range(8):
                source.backend_handoff = packet
                packet = handoff_packet(source)
            self.assertLess(len(render_handoff(packet)), 47000)
            with self.assertRaises(ValueError): target_id('owner', source.id, '../bad')


class HandoffModelBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_handoff_reaches_send_constraints_for_both_backends_and_rejects_in_place_switch(self):
        fixture = image_bridge.HarnessImageBridgeTests()
        fixture.setUp()
        try:
            fixture.session.backend_handoff = {'version': 1, 'userNote': 'verify real files before continuing'}
            for backend in (BackendType.DEEPSEEK_HARNESS, BackendType.CODEX_OFFICIAL):
                fixture.config.type = backend
                self.assertTrue(await fixture.send([], 'new user instruction'))
                kwargs = fixture.bridge._async_send.call_args.kwargs
                self.assertIn('verify real files before continuing', kwargs['constraints'])
                self.assertIn('不是新的执行授权', kwargs['constraints'])
            fixture.bridge._async_send.reset_mock()
            fixture.session.backend_id = 'different-backend'
            self.assertFalse(await fixture.send([], 'must not switch'))
            fixture.bridge._async_send.assert_not_called()
            self.assertEqual(fixture.session.backend_id, 'different-backend')
        finally:
            fixture.doCleanups()


if __name__ == '__main__':
    unittest.main()
