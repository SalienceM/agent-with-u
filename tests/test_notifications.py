import json
from pathlib import Path
import tempfile
import unittest

from src.backend.notification_store import NotificationStore, project_record
from src.backend.session_collaboration_store import CollaborationStore, CollaborationScope


class NotificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / 'notifications.sqlite3'
        self.source = CollaborationStore(self.db)
        self.store = NotificationStore(self.source)
        self.scope = CollaborationScope('alice', 'node')

    def kit(self, name='run', status='running', revision=1, **extra):
        return self.store.project(self.scope, 'kit', {'id': name, 'sessionId': 's', 'status': status, **extra}, revision)

    def page(self, category='action', **kw):
        return self.store.list(self.scope, ['s', 'other', 'integration'], category, **kw)

    def test_protocol_whitelist_and_progress_is_not_a_notification(self):
        self.kit(inputs={'secret': 'password'}, stdout='private log', approvalDelegation={'token': 'secret'})
        for n in range(100):
            self.assertFalse(self.kit(revision=n + 2, stdout=str(n)))
        page = self.page('running')
        self.assertEqual(len(page['items']), 1)
        row = page['items'][0]
        self.assertEqual(row['revision'], 1)
        self.assertNotIn('private', json.dumps(page))
        self.assertNotIn('password', json.dumps(page))
        self.assertEqual(row['target'], {'kind': 'kit', 'runId': 'run', 'stepId': ''})

    def test_read_is_scoped_to_seen_revision_and_survives_restart(self):
        self.kit(status='waiting_approval', stepId='one')
        self.store.mark_read(self.scope, ['s'], [{'id': 'kit:run', 'revision': 1}])
        self.assertFalse(self.page()['items'][0]['unread'])
        self.assertEqual(self.page()['counts']['action'], 1)
        self.kit(status='waiting_approval', revision=2, stepId='two')
        self.store.mark_read(self.scope, ['s'], [{'id': 'kit:run', 'revision': 1}])
        self.store = NotificationStore(CollaborationStore(self.db))
        self.assertTrue(self.page()['items'][0]['unread'])
        self.assertFalse(self.kit(status='succeeded', revision=1))
        self.assertEqual(self.page()['items'][0]['target']['stepId'], 'two')

    def test_paging_scope_privacy_and_access_revocation(self):
        for n in range(8):
            self.kit(str(n), 'succeeded')
        first = self.page('result', limit=3)
        second = self.page('result', cursor=first['nextCursor'], limit=3)
        self.assertEqual(len(second['items']), 3)
        self.assertFalse(set(r['id'] for r in first['items']) & set(r['id'] for r in second['items']))
        self.assertEqual(self.store.list(self.scope, [], 'result')['items'], [])
        self.assertEqual(self.store.list(CollaborationScope('bob', 'node'), ['s'], 'result')['items'], [])
        with self.assertRaises(ValueError):
            self.store.list(CollaborationScope('alice', 'other-node'), ['s'], 'result', first['nextCursor'])
        with self.assertRaises(PermissionError):
            self.store.mark_read(self.scope, [], [{'id': 'kit:1', 'revision': 1}])

    def test_bulk_read_spans_all_pages_and_preserves_later_and_hidden_notifications(self):
        for n in range(35):
            self.kit(str(n), 'succeeded')
        self.kit('running')
        self.kit('approval', 'waiting_approval', stepId='one')
        self.kit('private', sessionId='private')
        self.source.write(self.scope, 'merge', 'op', {'sourceSessionId': 's', 'status': 'candidate',
                          'integration': {'sessionId': 'hidden-integration'}}, 0)
        page = self.store.list(self.scope, ['s'], 'action')
        self.assertEqual((len(page['items']), page['unread']), (1, 37))
        self.kit('approval', 'waiting_approval', revision=2, stepId='two')
        self.kit('new')
        for _ in range(2):
            self.store.mark_all_read(self.scope, ['s'], page['readThrough'])
        latest = self.store.list(self.scope, ['s'], 'running')
        self.assertEqual(latest['unread'], 2)
        self.assertEqual({row['sourceId'] for row in latest['items'] if row['unread']}, {'new'})
        self.assertEqual(latest['counts'], {'action': 1, 'running': 2, 'result': 35})
        self.assertEqual(self.store.list(self.scope, ['s', 'private', 'hidden-integration'])['unread'], 4)

    def test_bulk_read_includes_grouped_children_beyond_detail_limit(self):
        self.source.write(self.scope, 'merge', 'op', {'sourceSessionId': 's', 'status': 'conflict',
                          'integration': {'sessionId': 'integration'}}, 0)
        self.source.write(self.scope, 'workspace', 'w', {'sessionId': 'integration', 'mergeOperationId': 'op'}, 0)
        for n in range(32):
            self.source.write(self.scope, 'interaction', str(n), {'sessionId': 'integration', 'status': 'pending'}, 0)
        page = self.page()
        self.assertEqual(len(page['items'][0]['relatedNotifications']), 30)
        self.store.mark_all_read(self.scope, ['s', 'integration'], page['readThrough'])
        self.assertEqual((self.page()['unread'], self.page()['items'][0]['relatedCount']), (0, 32))

    def test_atomic_source_projection_and_merge_ready_is_not_applied(self):
        merge = {'sourceSessionId': 's', 'source': {'sessionId': 's'}, 'target': {'sessionId': 'other'},
                 'integration': {'sessionId': 'integration'}, 'status': 'candidate', 'repair': {'status': 'ready'}, 'createdAt': 1}
        self.source.write(self.scope, 'merge', 'op', merge, 0)
        row = self.page()['items'][0]
        self.assertEqual(row['label'], '待确认合并')
        self.assertEqual(row['target']['operationId'], 'op')
        self.assertEqual(self.store.list(self.scope, ['s'])['items'], [])
        self.source.write(self.scope, 'merge', 'op', {**merge, 'status': 'succeeded'}, 1)
        self.assertEqual(self.page('result')['items'][0]['label'], '已合并')

    def test_verified_merge_question_group_and_historic_failures(self):
        base = {'sourceSessionId': 's', 'source': {'sessionId': 's'}, 'target': {'sessionId': 'other'},
                'integration': {'sessionId': 'integration'}, 'status': 'conflict', 'repair': {'status': 'running'}, 'createdAt': 1}
        self.source.write(self.scope, 'merge', 'op', base, 0)
        self.source.write(self.scope, 'workspace', 'workspace', {'sessionId': 'integration', 'mergeOperationId': 'op'}, 0)
        self.source.write(self.scope, 'interaction', 'q', {'sessionId': 'integration', 'status': 'pending', 'kind': 'question', 'title': '选择'}, 0)
        page = self.page()
        self.assertEqual(page['counts']['action'], 1)
        self.assertEqual(page['items'][0]['relatedCount'], 1)
        self.assertEqual(page['items'][0]['id'], 'merge:op')
        self.source.write(self.scope, 'interaction', 'q', {'sessionId': 'integration', 'status': 'answered'}, 1)
        self.assertEqual(self.page()['counts']['action'], 0)
        self.source.write(self.scope, 'merge', 'op', {**base, 'status': 'error'}, 1)
        self.assertEqual(self.page()['counts']['action'], 0)

    def test_recovery_is_bounded_and_does_not_mutate_source(self):
        for n in range(25):
            self.source.write(self.scope, 'interaction', str(n), {'sessionId': 's', 'status': 'pending', 'detail': 'secret'}, 0)
        with self.source._connection() as db:
            db.execute('DELETE FROM notifications')
        cursor, more = self.store.recover_records(self.scope)
        self.assertTrue(more)
        self.assertEqual(self.page()['counts']['action'], 20)
        self.store.checkpoint(self.scope, 'records', cursor)
        self.assertEqual(self.store.checkpoint(self.scope, 'records'), cursor)
        _, more = self.store.recover_records(self.scope, cursor)
        self.assertFalse(more)
        self.assertEqual(self.page()['counts']['action'], 25)
        self.assertEqual(self.source.read(self.scope, 'interaction', '0')['detail'], 'secret')

    def test_unknown_and_failure_are_distinct(self):
        for kind in ('kit', 'interaction', 'permission'):
            self.assertEqual(project_record(kind, {'id': 'i', 'sessionId': 's', 'status': 'unknown'})['category'], 'action')
            self.assertEqual(project_record(kind, {'id': 'i', 'sessionId': 's', 'status': 'failed'})['category'], 'result')
        for status in ('evaluating', 'handing_off', 'waiting_restart', 'verifying'):
            self.assertEqual(project_record('kit', {'id': 'i', 'sessionId': 's', 'status': status})['category'], 'running')
        self.assertEqual(project_record('kit', {'id': 'i', 'sessionId': 's', 'status': 'result_unknown'})['category'], 'action')

    def test_running_step_changes_do_not_realert_and_old_concurrent_read_cannot_hide_result(self):
        from concurrent.futures import ThreadPoolExecutor
        self.kit()
        self.store.mark_read(self.scope, ['s'], [{'id': 'kit:run', 'revision': 1}])
        for i in range(100): self.kit(revision=i + 2, stepId=str(i))
        self.assertFalse(self.page('running')['items'][0]['unread'])
        with ThreadPoolExecutor(max_workers=2) as pool:
            marked = pool.submit(self.store.mark_read, self.scope, ['s'], [{'id': 'kit:run', 'revision': 1}])
            changed = pool.submit(self.kit, status='succeeded', revision=103)
            marked.result(); changed.result()
        self.assertTrue(self.page('result')['items'][0]['unread'])


if __name__ == '__main__':
    unittest.main()
