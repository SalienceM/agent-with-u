"""所有走查库、清理候选和模拟的其他用户文件都位于独立临时根内。"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.engine_workbench import WorkbenchError
from src.backend.java_review.compare import encode
from src.backend.java_review.store import ReviewStore, line_counts, purge_session


class JavaReviewStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(prefix='awu-review-store-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(self.root / 'data')})
        env.start()
        self.addCleanup(env.stop)
        self.store = ReviewStore('a' * 64, 'owner', 'session')
        self.assertTrue(self.store.path.is_relative_to(self.root))
        self.rid = '1' * 64
        self.files = {'Main.java': b'void method() {\n}\n', 'Other.java': b'other\n'}
        self.snap = {'ref': 'HEAD', 'commit': 'b' * 40, 'files': self.files,
                     'manifest': {n: {'sha256': sha256(raw).hexdigest()} for n, raw in self.files.items()}}
        self.report = {'reviewId': self.rid, 'entries': [], 'base': {'methods': []}, 'head': {'methods': []}}

    def publish(self) -> None:
        self.assertTrue(self.store.reserve('req', 'fp'))
        self.store.publish(self.report, self.snap, self.snap, 'req', threading.Event())

    def test_isolation_across_owners_sessions_and_repository_replacements(self) -> None:
        self.assertEqual(self.store.history()['reviews'], [])
        self.assertFalse(self.store.path.parent.exists())
        self.publish()
        other_owner = ReviewStore('a' * 64, 'other', 'session')
        other_session = ReviewStore('a' * 64, 'owner', 'other')
        moved = ReviewStore('b' * 64, 'owner', 'session')
        for store in (other_owner, other_session, moved):
            self.assertIsNone(store.receipt('req'))
            self.assertTrue(store.reserve('other', 'fp'))
        unrelated = self.store.path.parent / 'notes.txt'
        unrelated.write_bytes(b'keep')
        unknown = self.store.path.parent / ('c' * 64 + '.sqlite3')
        unknown.write_bytes(b'not owned')
        nested = self.store.path.parent / 'private'
        nested.mkdir()
        (nested / self.store.path.name).write_bytes(b'outside scope')
        purge_session('owner', 'session')
        purge_session('owner', 'session')
        self.assertFalse(self.store.path.exists())
        self.assertFalse(moved.path.exists())
        self.assertEqual(unknown.read_bytes(), b'not owned')
        self.assertEqual(unrelated.read_bytes(), b'keep')
        self.assertEqual((nested / self.store.path.name).read_bytes(), b'outside scope')
        for store in (other_owner, other_session):
            self.assertIsNotNone(store.receipt('other'))
        with self.assertRaisesRegex(WorkbenchError, 'review_not_found'):
            self.store.source(self.rid, 'base', 'Main.java')
        self.assertFalse(self.store.path.exists())

    def test_reservation_is_serialized_and_publish_is_atomic(self) -> None:
        with ThreadPoolExecutor(max_workers=3) as pool:
            created = list(pool.map(lambda _: self.store.reserve('once', 'fp'), range(3)))
        self.assertEqual(sum(created), 1)
        with self.assertRaisesRegex(WorkbenchError, 'request_conflict'):
            self.store.reserve('once', 'other')
        stop = threading.Event()
        stop.set()
        with self.assertRaisesRegex(WorkbenchError, 'cancelled'):
            self.store.publish(self.report, self.snap, self.snap, 'once', stop)
        self.assertEqual(self.store.history()['reviews'], [])
        self.assertEqual(self.store.receipt('once')['state'], 'failed')
        with self.assertRaisesRegex(WorkbenchError, 'review_not_found'):
            self.store.publish(self.report, self.snap, self.snap, 'missing', threading.Event())
        self.assertEqual(self.store.history()['reviews'], [])
        self.store.publish(self.report, self.snap, self.snap, 'once', threading.Event())
        self.assertEqual(self.store.receipt('once')['state'], 'succeeded')
        self.assertEqual(self.store.report(self.rid), self.report)
        page = self.store.page(self.rid, 0)
        self.assertIsNone(page['nextOffset'])
        for side in ('base', 'head'):
            self.assertEqual(page['review'][side]['files'], sorted(self.files))

    def test_history_pages_include_frozen_paths_without_methods_or_index_copies(self) -> None:
        def snapshot(paths: list[str]) -> dict:
            files = {p: b'no methods' for p in paths}
            manifest = {p: {'sha256': sha256(raw).hexdigest()} for p, raw in files.items()}
            manifest['private.env'] = {'reason': 'sensitive_path'}
            return dict(self.snap, files=files, manifest=manifest)

        left = snapshot(['src/main/Old.java', 'pom.xml', 'doc/说明.md', 'sql/tables.sql'])
        right = snapshot(['src/main/New.java', 'pom.xml', 'doc/说明.md', 'mapper/Trip.xml'])
        right['indexFiles'] = {'index/Only.java': b'staged'}
        self.store.reserve('req', 'fp')
        self.store.publish(self.report, left, right, 'req', threading.Event())
        # 原始报告未写入目录，重开相同数据库时仍能取回两侧冻结路径。
        store = ReviewStore('a' * 64, 'owner', 'session')
        self.assertEqual(store.report(self.rid), self.report)
        with patch('src.backend.java_review.store.PAGE_BYTES', 210):
            paths = {'base': [], 'head': []}
            offset = 0
            pages = 0
            while True:
                result = store.page(self.rid, offset)
                page = result['review']
                self.assertLessEqual(len(encode(page)), 210)
                self.assertEqual(page['reviewId'], self.rid)
                for side in paths:
                    self.assertEqual(page[side]['methods'], [])
                    paths[side].extend(page[side]['files'])
                pages += 1
                if result['nextOffset'] is None:
                    break
                self.assertGreater(result['nextOffset'], offset)
                offset = result['nextOffset']
            self.assertGreater(pages, 1)
            self.assertEqual(paths['base'], sorted(left['files']))
            self.assertEqual(paths['head'], sorted(right['files']))
            with self.assertRaisesRegex(WorkbenchError, 'review_not_found'):
                store.page(self.rid, 99999)
            with self.assertRaisesRegex(WorkbenchError, 'review_not_found'):
                store.page('2' * 64, 1)

    def test_directory_filters_only_equivalent_lines_without_rewriting_evidence(self) -> None:
        pairs = {
            'pom.xml': (b'<xml>\n  value\n</xml>\n', b'<xml>\r\n  value\r\n</xml>\r\n'),
            'bom.java': (b'abc', b'\xef\xbb\xbfabc\n'),
            'end.sql': (b'select 1\n', b'select 1'),
            'literal.sql': ('-- \ufffd\nselect 1;\n'.encode(), '-- \ufffd\r\nselect 1;\r\n'.encode()),
            'edit.sql': ('-- \ufffd\nselect 1;\n'.encode(), '-- \ufffd\r\nselect 2;\r\n'.encode()),
            'invalid.sql': (b'-- \xff\n', b'-- \xff\r\n'),
            'mixed.xml': (b'a\nb\nc\n', b'a\rb\r\nc\n'),
            'encoding.txt': ('示例'.encode(), '示例'.encode('utf-16')),
            'content.java': (b'x\ny\n', b'x\r\nz\r\n'),
            'blank.txt': (b'\n', b'\n\n'),
            'empty.txt': (b'', b'\n'),
            'space.java': (b'x\n', b'x \r\n'),
            'bad.txt': (b'\xff\xfe\x00', b'\xff\xfe\x01'),
            'binary.txt': (b'\x01\n', b'\x01\r\n'),
            'new.txt': (None, b''),
            'deleted.txt': (b'', None),
            'src/new.java': (None, b'one\r\ntwo\r\nthree'),
            'src/old.java': (b'one\ntwo\n', None),
            'src/repeated.java': (b'a\nx\na\nb\na\n', b'a\nb\na\ny\na\nz\n'),
        }

        def snapshot(side: int) -> dict:
            files = {p: pair[side] for p, pair in pairs.items() if pair[side] is not None}
            return dict(self.snap, files=files, manifest={p: {'sha256': sha256(raw).hexdigest()}
                                                        for p, raw in files.items()})

        self.report['changedFiles'] = list(pairs)
        self.store.reserve('req', 'fp')
        self.store.publish(self.report, snapshot(0), snapshot(1), 'req', threading.Event())
        result = self.store.page(self.rid, 0)['review']
        stats = {path: (added, deleted) for path, added, deleted in result['lineStats']}
        self.assertEqual(stats, {
            'content.java': (1, 1), 'blank.txt': (1, 0), 'empty.txt': (1, 0), 'space.java': (1, 1),
            'new.txt': (0, 0), 'deleted.txt': (0, 0), 'src/new.java': (3, 0), 'src/old.java': (0, 2),
            'src/repeated.java': (3, 2),
        })
        self.assertEqual(sorted(result['formatOnly']), ['bom.java', 'encoding.txt', 'end.sql', 'literal.sql', 'mixed.xml', 'pom.xml'])
        self.assertEqual(result['changedFiles'], list(pairs))
        self.assertEqual(self.store.report(self.rid), self.report)
        self.assertNotEqual(self.store.source(self.rid, 'base', 'pom.xml')['blob'],
                            self.store.source(self.rid, 'head', 'pom.xml')['blob'])
        # 旧报告的目录可以独立分页，格式标记随对应路径返回。
        with patch('src.backend.java_review.store.PAGE_BYTES', 216):
            offset, paths, counts = 0, [], []
            while offset is not None:
                chunk = self.store.page(self.rid, offset)
                page = chunk['review']
                if offset:
                    self.assertLessEqual(len(encode(page)), 216)
                for name in page.get('formatOnly', []):
                    self.assertIn(name, page['head']['files'])
                    paths.append(name)
                for stat in page.get('lineStats', []):
                    self.assertIn(stat[0], page['base']['files'] + page['head']['files'])
                    counts.append(stat)
                offset = chunk['nextOffset']
            self.assertEqual(paths, result['formatOnly'])
            self.assertEqual(counts, result['lineStats'])

    def test_counts_use_shortest_edit_path_and_never_guess_beyond_limit(self) -> None:
        self.assertEqual(line_counts('a\nb\na\nb\n', 'b\na\nb\na\n'), (1, 1))
        self.assertEqual(line_counts('a\nb\n', 'a\nc\nd\n'), (2, 1))
        self.assertIsNone(line_counts('x\n' * 20001, 'y\n'))
        self.assertEqual(line_counts('', 'x\n' * 20001), (20001, 0))

    def test_missing_or_corrupt_evidence_is_not_counted_as_an_empty_side(self) -> None:
        before = dict(self.snap, files={}, manifest={'Other.java': {'reason': 'too_large'}})
        self.store.reserve('req', 'fp')
        self.store.publish(self.report, before, self.snap, 'req', threading.Event())
        page = self.store.page(self.rid, 0)['review']
        self.assertEqual(page['lineStats'], [['Main.java', 2, 0]])
        with self.store._db() as db:
            db.execute('UPDATE blobs SET data=? WHERE sha=?', (b'invalid', sha256(self.files['Main.java']).hexdigest()))
        page = self.store.page(self.rid, 0)['review']
        self.assertEqual(page['lineStats'], [])
        self.assertEqual(page['head']['files'], sorted(self.files))

    def test_large_legacy_page_keeps_size_limit_and_rejects_corrupt_paths(self) -> None:
        self.report['entries'] = [{'status': 'changed', 'label': 'x' * 200}]
        self.publish()
        with patch('src.backend.java_review.store.MAX_RESPONSE', len(encode(self.report))):
            first = self.store.page(self.rid, 0)
            self.assertEqual(first['review'], self.report)
            self.assertEqual(first['nextOffset'], 1)
            second = self.store.page(self.rid, first['nextOffset'])
            self.assertEqual(second['review']['base']['files'], sorted(self.files))
            self.assertIsNone(second['nextOffset'])
        with self.store._db() as db:
            db.execute("UPDATE files SET path='../outside.java' WHERE side='base' AND path='Main.java'")
        with self.assertRaisesRegex(WorkbenchError, 'invalid_path'):
            self.store.page(self.rid, 0)

    def test_comments_are_paged_latest_first_and_bind_to_original_evidence(self) -> None:
        self.publish()
        note = {'action': 'comment', 'side': 'base', 'file': 'Main.java', 'line': 2, 'reviewId': self.rid}
        with patch('src.backend.java_review.store.COMMENT_PAGE', 2):
            for i in range(5):
                note.update(requestId=f'note-{i}', text=f'text-{i}')
                self.store.comments(self.rid, note, 'owner')
            self.store.comments(self.rid, note, 'owner')
            with self.assertRaisesRegex(WorkbenchError, 'request_conflict'):
                self.store.comments(self.rid, dict(note, text='altered'), 'owner')
            comments = []
            offset = 0
            while offset is not None:
                page = self.store.comments(self.rid, {'action': 'comments', 'offset': offset}, 'owner')
                self.assertLessEqual(len(page['comments']), 2)
                self.assertEqual(page['more'], page['nextOffset'] is not None)
                comments.extend(page['comments'])
                offset = page['nextOffset']
            self.assertEqual([n['text'] for n in comments], [f'text-{i}' for i in reversed(range(5))])
            self.assertEqual(comments[0]['blob'], sha256(self.files['Main.java']).hexdigest())
        with self.assertRaisesRegex(WorkbenchError, 'invalid_request'):
            self.store.comments(self.rid, {'action': 'comments', 'offset': -1}, 'owner')
        with self.assertRaisesRegex(WorkbenchError, 'invalid_request'):
            self.store.comments(self.rid, note, 'other')

    def test_wrong_blob_mapping_does_not_display_unrelated_evidence(self) -> None:
        self.publish()
        with self.store._db() as db:
            db.execute('UPDATE files SET sha=? WHERE path=?', (sha256(self.files['Other.java']).hexdigest(), 'Main.java'))
        with self.assertRaisesRegex(WorkbenchError, 'invalid_evidence'):
            self.store.source(self.rid, 'head', 'Main.java')

    def test_paths_and_hardlinked_sidecars_fail_closed_before_removing_any_store(self) -> None:
        with self.assertRaisesRegex(WorkbenchError, 'invalid_request'):
            ReviewStore('../x', 'owner', 'session')
        self.publish()
        external = self.root / 'external'
        external.write_bytes(b'keep')
        os.link(external, self.store.path.with_name(self.store.path.name + '-shm'))
        with self.assertRaisesRegex(WorkbenchError, 'review_unsafe_file'):
            purge_session('owner', 'session')
        with self.assertRaisesRegex(WorkbenchError, 'review_unsafe_file'):
            self.store.history()
        self.assertTrue(self.store.path.exists())
        self.assertEqual(external.read_bytes(), b'keep')

    def test_linked_directory_rejected_for_open_and_purge(self) -> None:
        self.store.path.parent.parent.mkdir(parents=True)
        outside = self.root / 'outside'
        outside.mkdir()
        try:
            self.store.path.parent.symlink_to(outside, target_is_directory=True)
        except OSError as error:
            self.skipTest(str(error))
        with self.assertRaisesRegex(WorkbenchError, 'review_unsafe_file'):
            self.store.reserve('req', 'fp')
        with self.assertRaisesRegex(WorkbenchError, 'review_unsafe_file'):
            purge_session('owner', 'session')
        self.assertEqual(list(outside.iterdir()), [])
