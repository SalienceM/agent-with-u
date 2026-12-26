"""隔离报告与模拟预算，不打开任何用户工程。"""
from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import random
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.aside_inspection import InspectionError, QueryBudget, clean_inspection
from src.backend.engine_workbench import WorkbenchError
from src.backend.java_review.inspection import review_evidence
from src.backend.java_review.store import ReviewStore, line_counts


class ReviewInspectionTests(unittest.TestCase):
    def setUp(self) -> None:
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(Path(root.name) / 'data')})
        env.start()
        self.addCleanup(env.stop)
        self.store = ReviewStore('a' * 64, 'u', 's')
        self.rid = 'f' * 64

    def prepare(self, base: dict[str, bytes], head: dict[str, bytes]) -> None:
        def snapshot(files: dict[str, bytes], ref: str) -> dict:
            return {'ref': ref, 'commit': 'b' * 40, 'files': files,
                    'manifest': {name: {'sha256': sha256(raw).hexdigest(), 'size': len(raw)}
                                 for name, raw in files.items()}}
        before, after = snapshot(base, 'HEAD'), snapshot(head, 'WORKTREE')
        after['indexFiles'] = {'staged.java': b'index only'}
        report = {'reviewId': self.rid, 'entries': [], 'base': {'methods': []}, 'head': {'methods': []}}
        self.store.reserve('request', 'test')
        self.store.publish(report, before, after, 'request', threading.Event())

    def test_frozen_diff_counts_real_files_even_among_hundreds_of_crlf_changes(self) -> None:
        base = {f'format/{i}.java': b'// \xef\xbf\xbd\n' for i in range(759)}
        head = {name: text.replace(b'\n', b'\r\n') for name, text in base.items()}
        for i in range(27):
            base[f'pkg{i}/Demo.java'] = b'class Demo {\n    int price = 10;\n}\n'
            head[f'pkg{i}/Demo.java'] = b'class Demo {\r\n    int price = 20;\r\n}\r\n'
        base['old.sql'] = b'select old'
        head['new.xml'] = b'<new/>'
        self.prepare(base, head)
        budget = QueryBudget()
        packet, coverage = review_evidence(self.store, self.rid, budget)
        self.assertEqual(coverage, dict(provided=29, total=29, partial=0, partialPaths=[], missingPaths=[]))
        self.assertEqual(budget.used_operations, 1)
        self.assertEqual(budget.used_chars, len(json.dumps(packet, ensure_ascii=False)))
        self.assertEqual(budget.used_bytes, len(json.dumps(packet, ensure_ascii=False).encode()))
        self.assertEqual(packet['head'], 'WORKTREE')
        rows = {row['path']: row for row in packet['files']}
        self.assertEqual(len(rows), 29)
        self.assertEqual(rows['old.sql']['diff'], '-L1 select old')
        self.assertEqual(rows['new.xml']['diff'], '+L1 <new/>')
        self.assertNotIn('index only', str(packet))
        self.assertNotIn('format/', str(packet))
        for path, added, removed in self.store.page(self.rid, 0)['review']['lineStats']:
            self.assertEqual((rows[path]['added'], rows[path]['removed']), (added, removed))
        self.assertIn('+L2     int price = 20;', rows['pkg26/Demo.java']['diff'])
        self.assertIn('-L2     int price = 10;', rows['pkg26/Demo.java']['diff'])

    def test_excerpts_share_budget_and_sensitive_or_corrupt_files_are_not_covered(self) -> None:
        long = b'line with quotes " and a tab \t\n' * 1900
        self.prepare({}, {'a.java': long, 'b.java': long, 'c.java': b'last change',
                          'd.properties': b'password=dontsend\nprice=5',
                          'e.java': b'-----BEGIN RSA PRIVATE KEY-----\ndontsend',
                          'auth.json': b'dontsend', 'target/foo.java': b'dontsend', 'broken.java': b'\x00dontsend',
                          'large.java': b'x' * 262145, 'corrupt.java': b'dontsend too'})
        with self.store._db() as db:
            db.execute('DELETE FROM blobs WHERE sha=?', (sha256(b'dontsend too').hexdigest(),))
        budget = QueryBudget(context_chars=3000)
        packet, coverage = review_evidence(self.store, self.rid, budget)
        self.assertNotIn('dontsend', str(packet))
        self.assertNotIn('auth.json', str(packet))
        self.assertNotIn('target/', str(packet))
        self.assertLessEqual(budget.used_chars, 3000)
        self.assertEqual(coverage['provided'], 4)
        self.assertEqual(coverage['partialPaths'], ['a.java', 'b.java', 'd.properties'])
        self.assertEqual(len(coverage['missingPaths']), 6)
        rows = {row['path']: row for row in packet['files']}
        self.assertIn('last change', rows['c.java']['diff'])
        self.assertIn('price=5', rows['d.properties']['diff'])
        self.assertNotIn('price=5', str(coverage))
        saved = clean_inspection({'reviewCoverage': dict(coverage, diff='dontsend', files=packet['files'])})
        self.assertEqual(saved, {'reviewCoverage': coverage})
        self.assertEqual(clean_inspection({'reviewCoverage': dict(coverage, provided=15)}), {})

    def test_unlisted_files_are_counted_and_never_assumed_to_be_supplied(self) -> None:
        self.prepare({}, {f'f{i}.java': b'hello' for i in range(200)})
        packet, coverage = review_evidence(self.store, self.rid, QueryBudget(context_chars=1800))
        self.assertGreater(packet['omittedFromList'], 0)
        self.assertEqual(len(packet['files']) + packet['omittedFromList'], 200)
        self.assertEqual(coverage['total'], 200)
        self.assertEqual(coverage['provided'], sum(bool(row.get('diff')) for row in packet['files']))
        self.assertLessEqual(len(json.dumps(packet, ensure_ascii=False)), 1800)

    def test_cancellation_and_foreign_identity_never_get_evidence(self) -> None:
        self.prepare({}, {'A.java': b'body'})
        budget = QueryBudget()
        check = budget.check_discovery
        checks = 0

        def cancel() -> None:
            nonlocal checks
            checks += 1
            if checks == 5:
                budget.cancelled.set()
            check()
        with patch.object(budget, 'check_discovery', cancel), self.assertRaises(InspectionError):
            review_evidence(self.store, self.rid, budget)
        self.assertEqual(budget.used_chars, 0)
        for store in (ReviewStore('b' * 64, 'u', 's'), ReviewStore('a' * 64, 'u2', 's'),
                      ReviewStore('a' * 64, 'u', 's2')):
            with self.assertRaisesRegex(WorkbenchError, 'review_not_found'):
                review_evidence(store, self.rid, QueryBudget())

    def test_frozen_evidence_shares_operation_byte_and_context_limits(self) -> None:
        self.prepare({}, {'A.java': b'body'})
        for field in ('operations', 'total_bytes', 'context_chars'):
            budget = QueryBudget()
            setattr(budget, field, 0)
            with self.assertRaises(InspectionError) as raised:
                review_evidence(self.store, self.rid, budget)
            self.assertEqual(raised.exception.reason, field)
            self.assertEqual(budget.used_chars, 0)

    def test_backtracking_agrees_with_counts_and_leaves_identical_common_lines(self) -> None:
        rng = random.Random(13)
        for _ in range(500):
            a, b = [[rng.choice(['', 'a', 'b', 'c']) for _ in range(rng.randrange(21))] for _ in range(2)]
            before, after = (''.join(line + '\n' for line in seq) for seq in (a, b))
            edits: list[tuple[str, int, str]] = []
            counts = line_counts(before, after, edits=edits)
            self.assertEqual(counts, line_counts(before, after))
            keep = []
            for sign, source, count in zip('+-', (b, a), counts):
                changed = {n: line for marker, n, line in edits if marker == sign}
                self.assertEqual(count, len(changed))
                for n, line in changed.items():
                    self.assertEqual(source[n - 1], line)
                keep.append([line for n, line in enumerate(source, 1) if n not in changed])
            self.assertEqual(*keep)
