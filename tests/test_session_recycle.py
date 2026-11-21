import asyncio
import copy
import json
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from src.backend.bridge_ws import BridgeWS
from src.backend.chat_extras_store import ChatExtras, SeqTask
from src.backend.sequence_scheduler import SequenceScheduler
from src.backend.session_schedule_store import SessionScheduleStore
from src.backend.session_store import SessionStore
from tests.test_session_appearance import _fixture, _stop_store
from tests.test_session_schedule_rules import config, instant


class SessionRecycleTests(unittest.IsolatedAsyncioTestCase):
    def prepare(self, bridge):
        bridge._window_guard = Mock()
        bridge._session_destroy_busy_reason = Mock(return_value='')
        bridge._has_native_session_activity = Mock(return_value=False)
        bridge._loop_control_reserved = Mock(return_value=False)
        bridge._kit_get = Mock(return_value=SimpleNamespace(kits=[], runs=[]))
        bridge._pause_recycled_automation = AsyncMock()

    async def test_delete_restore_keep_bytes_identity_flags_and_survive_restart(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            session.agent_session_id = 'native-existing'
            session.is_private = session.pinned = session.is_archived = True
            store.save(session, async_=False)
            stale = copy.deepcopy(session)
            before = store._session_path(session.id).read_bytes()
            artifact = Path(session.working_dir) / 'result.txt'
            artifact.write_text('keep')
            deleted = json.loads(await bridge._rpc_sessionTrash(session.id, 0, 'delete'))
            self.assertTrue(deleted['session']['isTrashed'])
            self.assertEqual(store._session_path(session.id).read_bytes(), before)
            self.assertEqual([e['type'] for e in events], ['session_changed'])
            self.assertEqual(artifact.read_text(), 'keep')
            store.save(stale, async_=False)
            reopened = SessionStore()
            try:
                loaded = reopened.load(session.id)
                self.assertTrue(loaded.is_trashed)
                self.assertEqual(loaded.agent_session_id, 'native-existing')
                self.assertEqual(len(loaded.messages), 1)
            finally:
                _stop_store(reopened)
            restored = json.loads(await bridge._rpc_sessionTrashRestore(session.id, 1, 'restore'))
            self.assertFalse(restored['session']['isTrashed'])
            store.save(stale, async_=False)
            loaded = store.load(session.id)
            self.assertFalse(loaded.is_trashed)
            self.assertTrue(loaded.is_archived and loaded.is_private and loaded.pinned)
            self.assertEqual(loaded.trash_revision, 2)
            self.assertEqual(bridge._pause_recycled_automation.await_count, 2)

    async def test_receipts_conflicts_and_old_delete_never_retrash_restored_session(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            self.assertEqual(store.get_meta(session.id)['trashRevision'], 1)
            self.assertEqual(json.loads(await bridge._rpc_sessionTrashRestore(session.id, 0, 'stale'))['status'], 'conflict')
            await bridge._rpc_sessionTrashRestore(session.id, 1, 'restore')
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            self.assertFalse(store.load(session.id).is_trashed)
            self.assertEqual(len(events), 2)
            with self.assertRaises(ValueError):
                await bridge._rpc_sessionTrash(session.id, 2, 'delete')
            with self.assertRaises(ValueError):
                await bridge._rpc_sessionTrash(session.id, True, 'invalid')

    async def test_owner_window_busy_and_disk_failure_do_not_delete(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            bridge._current_owner_id = lambda: 'foreign'
            with self.assertRaises(PermissionError): await bridge._rpc_sessionTrash(session.id, 0, 'foreign')
            with self.assertRaises(PermissionError): bridge._rpc_sessionTrashStatus(session.id)
            bridge._current_owner_id = lambda: 'local'
            bridge._window_guard.side_effect = ValueError('wrong window')
            with self.assertRaises(ValueError): await bridge._rpc_sessionTrash(session.id, 0, 'window')
            bridge._window_guard.side_effect = None
            bridge._has_native_session_activity.return_value = True
            with self.assertRaises(ValueError): await bridge._rpc_sessionTrash(session.id, 0, 'busy')
            bridge._has_native_session_activity.return_value = False
            with patch.object(store, '_atomic_write_text', side_effect=OSError('disk full')):
                with self.assertRaises(OSError): await bridge._rpc_sessionTrash(session.id, 0, 'disk')
            self.assertFalse(store.load(session.id).is_trashed)
            self.assertEqual(events, [])

    async def test_legacy_delete_is_soft_and_status_is_read_only(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            self.assertTrue(await bridge._rpc_deleteSession(session.id))
            with patch.object(store, 'commit_trash', side_effect=AssertionError('status wrote')):
                self.assertTrue(json.loads(bridge._rpc_sessionTrashStatus(session.id))['session']['isTrashed'])
            self.assertIsNotNone(store.load(session.id))
            with self.assertRaises(ValueError): bridge._require_session_conversation(session.id)
            with self.assertRaises(ValueError): bridge._queue_workspace_kit_run(session.id, 'kit', {}, trigger='schedule', owner='ai')
            with self.assertRaises(ValueError): bridge._project_check_write(session_id=session.id)
            bridge._update_work_blocked = lambda: False
            self.assertFalse(bridge._schedule_loop_iteration(session.id))
            extras = ChatExtras(session_id=session.id, seq_auto=True, seq_tasks=[SeqTask(id='queued', text='keep')])
            bridge._chat_extras_get = lambda _: extras
            await SequenceScheduler(bridge)._drain(session.id)
            self.assertEqual(extras.seq_tasks[0].status, 'pending')

    async def test_cancelled_rpc_holds_guard_until_disk_commit_and_reports_status(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            entered, release = asyncio.Event(), threading.Event()
            loop = asyncio.get_running_loop()
            real = store.commit_trash
            def slow(*args, **kwargs):
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(5): raise RuntimeError('test timeout')
                return real(*args, **kwargs)
            with patch.object(store, 'commit_trash', side_effect=slow):
                task = asyncio.create_task(bridge._rpc_sessionTrash(session.id, 0, 'cancelled'))
                await entered.wait()
                task.cancel()
                await asyncio.sleep(0)
                try:
                    self.assertEqual(json.loads(bridge._rpc_sessionTrashStatus(session.id))['status'], 'pending')
                    with self.assertRaises(ValueError): bridge._require_session_conversation(session.id)
                    destroy = json.loads(await bridge._rpc_destroySession(session.id, 'DESTROY'))
                    self.assertEqual(destroy['status'], 'error')
                finally:
                    release.set()
                with self.assertRaises(asyncio.CancelledError): await task
            self.assertTrue(store.load(session.id).is_trashed)
            self.assertEqual(len(events), 1)

    async def test_restore_failure_stays_trashed_and_does_not_publish_success(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            bridge._pause_recycled_automation.side_effect = OSError('cannot pause automation')
            with self.assertRaises(OSError): await bridge._rpc_sessionTrashRestore(session.id, 1, 'restore')
            self.assertTrue(store.load(session.id).is_trashed)
            self.assertEqual(len(events), 1)

    async def test_restore_pauses_queue_loop_kits_and_persisted_schedules(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            del bridge._pause_recycled_automation
            ex = ChatExtras(session_id=session.id, seq_auto=True, seq_tasks=[SeqTask(id='keep', text='pending')])
            state = SimpleNamespace(auto=True)
            kit = SimpleNamespace(schedule={'mode': 'interval', 'intervalSeconds': 100, 'nextRunAt': 123})
            bridge._chat_extras_get = lambda _: ex
            bridge._chat_extras_save = Mock()
            bridge._loop_state = lambda _: state
            bridge._loop_save = Mock()
            bridge._kit_get = lambda _: SimpleNamespace(kits=[kit], runs=[])
            bridge._kit_save = Mock()
            bridge._loop_environment_executor = lambda: 'executor'
            schedule = SessionScheduleStore(Path(session.working_dir) / 'schedule.sqlite')
            schedule.initialize()
            now = instant('2026-01-01')
            scope = ('local', 'executor')
            schedule.mutate(scope, session.id, {'action': 'save', 'id': 'plan', 'requestId': 'plan-create', 'expectedRevision': 0,
                'config': config({'kind': 'interval', 'anchor': now + 60, 'seconds': 60})}, now)
            schedule.consume(now + 61)
            bridge._session_prompt_scheduler = SimpleNamespace(ready=True, error='', lock=asyncio.Lock(),
                io=SimpleNamespace(run=asyncio.to_thread), store=schedule)
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            await bridge._rpc_sessionTrashRestore(session.id, 1, 'restore')
            self.assertFalse(ex.seq_auto)
            self.assertEqual(ex.seq_tasks[0].text, 'pending')
            self.assertFalse(state.auto)
            self.assertEqual(kit.schedule['mode'], 'manual')
            self.assertEqual(bridge._kit_save.call_count, 2)
            reopened = SessionScheduleStore(schedule.path)
            self.assertFalse(reopened.listing(scope, session.id)['items'][0]['enabled'])
            self.assertEqual(reopened.work()[0]['state'], 'cancelled')

    async def test_dispatch_blocks_hidden_writes_but_preserves_read_access(self):
        with _fixture() as (store, session, bridge, events):
            self.prepare(bridge)
            await bridge._rpc_sessionTrash(session.id, 0, 'delete')
            bridge._ensure_kit_scheduler = Mock()
            bridge._authorize_rpc = Mock()
            for method, args in [('loopRunIteration', []), ('kitRun', ['kit']), ('seqtaskSetAuto', [True]),
                                 ('renameSession', ['new title']), ('syncAttachedCodexSession', [])]:
                with self.assertRaises(ValueError, msg=method):
                    await bridge._dispatch_admitted(method, [session.id, *args])
            response = json.loads(await bridge._dispatch_admitted('sessionTrashStatus', [session.id]))
            self.assertTrue(response['session']['isTrashed'])

