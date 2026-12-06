"""临时来源/数据库，禁止启动模型或访问生产用户数据。"""
import asyncio
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from src.backend.notification_bridge import NotificationBridge
from src.backend.notification_store import NotificationStore
from src.backend.session_collaboration_store import CollaborationStore, CollaborationScope
from src.backend.workspace_kit_store import WorkspaceKitStore, WorkspaceKitState, KitRun


class FakeBridge(NotificationBridge):
    def __init__(self, root):
        self.scope = CollaborationScope('alice', 'node')
        self.allowed = ['s']
        self.source = CollaborationStore(root / 'db.sqlite3')
        self._session_store = SimpleNamespace(list=lambda: [{'id': s, 'ownerId': 'alice', 'title': '会话'} for s in self.allowed])
        self._kit_store = WorkspaceKitStore.__new__(WorkspaceKitStore)
        import threading
        self._kit_store._lock = threading.Lock()
        self._kit_store._dir = root / 'kits'
        self._kit_store._dir.mkdir()
        self._user_interaction_registry = SimpleNamespace(pending={}, registering=set(), delivering=set())
        self._permission_gate_ids = {}
        self.events = 0

    def _current_owner_id(self): return self.scope.owner
    def _loop_environment_executor(self): return self.scope.executor
    def _collaboration_store(self): return self.source
    def _collaboration_scope(self, sid):
        if sid not in self.allowed: raise PermissionError('revoked')
        return self.scope
    def _declare_interaction_client(self, _): pass
    def _notification_changed(self, _): self.events += 1
    def _merge_job_key(self, scope, operation): return operation
    def _merge_repair_jobs(self): return {}
    def _repair_elapsed(self, *args): return None


class NotificationBridgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bridge = FakeBridge(self.root)
        self.store = NotificationStore(self.bridge.source)

    async def recover(self, restart=False):
        self.assertEqual(self.bridge._notification_recovery(restart), 'recovering')
        await self.bridge._notification_recoveries[('alice', 'node')]['task']
        return self.bridge._notification_recovery()

    async def test_restart_expired_native_wait_and_active_request_are_not_conflated(self):
        for i in range(45):
            self.bridge.source.write(self.bridge.scope, 'interaction', f'q{i}', {'sessionId': 's', 'status': 'pending', 'kind': 'question'}, 0)
        self.bridge._user_interaction_registry.pending['q1'] = True
        self.bridge._notification_permission('s', 'permit-old', 'pending')
        self.assertEqual(await self.recover(), 'ready')
        action = json.loads(await self.bridge._rpc_notificationList())
        self.assertEqual([x['sourceId'] for x in action['items']], ['q1'])
        self.assertEqual(action['counts']['result'], 45)
        self.assertEqual(self.bridge.source.read(self.bridge.scope, 'interaction', 'q2')['status'], 'pending')

    async def test_kit_crash_gap_corruption_retry_and_deleted_source(self):
        state = WorkspaceKitState(session_id='s', runs=[KitRun(id='run', kit_id='k', session_id='s', status='waiting_approval')])
        self.bridge._kit_store.save(state)  # 模拟源保存后尚未投影即退出。
        (self.bridge._kit_store._dir / 's.json').write_text('{broken', encoding='utf-8')
        self.assertEqual(await self.recover(), 'partial')
        self.assertEqual(self.store.checkpoint(self.bridge.scope, 'kit:s'), '')
        self.bridge._kit_store.save(state)
        with patch.object(self.bridge, '_notification_kit', return_value=False):
            self.assertEqual(await self.recover(True), 'partial')
            self.assertEqual(self.store.checkpoint(self.bridge.scope, 'kit:s'), '')
        self.assertEqual(await self.recover(True), 'ready')
        self.assertEqual(json.loads(await self.bridge._rpc_notificationList())['counts']['action'], 1)
        (self.bridge._kit_store._dir / 's.json').unlink()
        await self.recover(True)
        result = json.loads(await self.bridge._rpc_notificationList('result'))
        self.assertEqual(result['items'][0]['state'], 'unavailable')

    async def test_kit_semantic_version_and_failed_source_save_never_projects(self):
        state = WorkspaceKitState(session_id='s', runs=[KitRun(id='run', kit_id='k', session_id='s', status='running')])
        self.bridge._kit_store.save(state)
        version = state.runs[0].notification_revision
        for _ in range(3): self.bridge._kit_store.save(state)
        self.assertEqual(state.runs[0].notification_revision, version)
        state.runs[0].status = 'waiting_approval'
        self.bridge._kit_store.save(state)
        self.assertEqual(self.bridge._kit_store.load('s').runs[0].notification_revision, version + 1)
        # 使用真实保存边界；落盘失败后不会调用投影或成功推送。
        from src.backend.bridge_ws import BridgeWS
        self.bridge._kit_states = {}
        self.bridge._kit_reconcile_chains = lambda _: None
        self.bridge._sync_kit_delegations = lambda _: None
        self.bridge._notification_kit = Mock()
        with patch.object(self.bridge._kit_store, 'save', side_effect=OSError('disk full')):
            with self.assertRaises(OSError): BridgeWS._kit_save(self.bridge, state)
        self.bridge._notification_kit.assert_not_called()

    async def test_rpc_rechecks_revoked_access_and_read_cannot_modify_source(self):
        source = self.bridge.source.write(self.bridge.scope, 'interaction', 'q', {'sessionId': 's', 'status': 'answered'}, 0)
        await self.recover()
        await self.bridge._rpc_notificationMarkRead(json.dumps([{'id': 'interaction:q', 'revision': 1}]))
        self.assertEqual(self.bridge.source.read(self.bridge.scope, 'interaction', 'q'), source)
        original = NotificationStore.list
        def revoke(store, *args):
            value = original(store, *args)
            self.bridge.allowed.clear()
            return value
        with patch.object(NotificationStore, 'list', revoke):
            with self.assertRaises(PermissionError): await self.bridge._rpc_notificationList('result')
        with self.assertRaises(PermissionError):
            await self.bridge._rpc_notificationMarkRead(json.dumps([{'id': 'interaction:q', 'revision': 1}]))

    async def test_window_session_filter_applies_to_merged_details_counts_and_unread(self):
        self.bridge.allowed.extend(['other', 'integration'])
        self.bridge.source.write(self.bridge.scope, 'merge', 'op', {
            'sourceSessionId': 's', 'target': {'sessionId': 'other'}, 'integration': {'sessionId': 'integration'},
            'status': 'candidate', 'repair': {'status': 'ready'}}, 0)
        await self.recover()
        for visible in ([], ['s', 'other'], ['s', 'integration']):
            page = json.loads(await self.bridge._rpc_notificationList(visible_sessions=visible))
            self.assertEqual((page['items'], page['counts']['action'], page['unread']), ([], 0, 0))
        page = json.loads(await self.bridge._rpc_notificationList(visible_sessions=self.bridge.allowed))
        self.assertCountEqual(page['items'][0]['requiredSessions'], self.bridge.allowed)
        self.assertEqual((page['counts']['action'], page['unread']), (1, 1))
        await self.bridge._rpc_notificationMarkAllRead(page['readThrough'], ['s', 'other'])
        self.assertEqual(self.store.list(self.bridge.scope, self.bridge.allowed)['unread'], 1)
        await self.bridge._rpc_notificationMarkAllRead(page['readThrough'], self.bridge.allowed)
        self.assertEqual(self.store.list(self.bridge.scope, self.bridge.allowed)['unread'], 0)
        self.assertEqual(self.bridge.source.read(self.bridge.scope, 'merge', 'op')['status'], 'candidate')

    async def test_callback_failure_does_not_report_committed_source_as_failed(self):
        self.bridge.source.notification_callback = Mock(side_effect=RuntimeError('client closed'))
        with self.assertLogs(level='ERROR'):
            value = self.bridge.source.write(self.bridge.scope, 'interaction', 'q', {'sessionId': 's', 'status': 'pending'}, 0)
        self.assertEqual(value['revision'], 1)
        self.assertEqual(self.store.list(self.bridge.scope, ['s'])['counts']['action'], 1)

    async def test_progress_does_not_touch_projection_and_deleted_sqlite_source_is_unavailable(self):
        state = WorkspaceKitState(session_id='s', runs=[KitRun(id='run', kit_id='k', session_id='s', status='running')])
        self.bridge._kit_store.save(state)
        self.assertTrue(self.bridge._notification_kit(state))
        with patch.object(NotificationStore, 'project', side_effect=AssertionError('progress wrote notification')):
            for _ in range(100): self.assertTrue(self.bridge._notification_kit(state))
        self.bridge.source.write(self.bridge.scope, 'interaction', 'q', {'sessionId': 's', 'status': 'pending'}, 0)
        with self.bridge.source._connection() as db: db.execute("DELETE FROM records WHERE id='q'")
        await self.recover()
        result = json.loads(await self.bridge._rpc_notificationList('result'))
        self.assertEqual(result['items'][0]['state'], 'unavailable')


if __name__ == '__main__': unittest.main()
