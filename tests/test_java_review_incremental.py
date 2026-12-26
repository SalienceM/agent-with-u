"""位置迁移、行覆盖和局部重跑必须能和全量提取逐字段比对。"""
from copy import deepcopy
import shutil
from threading import Event
import unittest

from src.backend.java_review.compare import compare
from tests.test_java_review_compare import compare_sources, snapshot
from tests.test_java_review_workbench import method


class IncrementalTests(unittest.TestCase):
    def test_scope_includes_shared_and_incidental_edges_in_both_versions(self) -> None:
        a = snapshot({'F.java': b'class F {}'}, 'a')
        left = {'methods': [method('A', 'B', entry=True), method('C', 'B', entry=True),
                            method('D', 'E', entry=True), method('E'), method('B'), method('F', entry=True)]}
        right = deepcopy(left)
        original = deepcopy(compare(a, a, left, right, Event()))
        right['methods'][2]['calls'] = []
        stats = {'method': 'B'}
        rerun = compare(a, a, left, right, Event(), previous=original, stats=stats)
        self.assertEqual(stats['recalculated'], 3)
        self.assertEqual(stats['reused'], 1)
        self.assertEqual(rerun, compare(a, a, left, right, Event()))
        right['incompleteFiles'] = ['F.java']
        rerun = compare(a, a, left, right, Event(), previous=original, stats=stats)
        self.assertEqual(stats['reused'], 0)
        self.assertEqual(rerun, compare(a, a, left, right, Event()))

    def test_ambiguous_mapping_keeps_both_candidates_and_missing_parse_stays_unknown(self) -> None:
        a = snapshot({'F.java': b'class F {}'}, 'a')
        old = [dict(method('A', entry=True), blockHash='x')]
        new = [dict(method(n), blockHash='x') for n in ('B', 'C')]
        report = compare(a, a, {'methods': old}, {'methods': new, 'incompleteFiles': ['F.java']}, Event())
        self.assertEqual(report['entries'][0]['status'], 'unknown')
        self.assertEqual(report['moves'][0], dict(fromId='A', confidence='candidate', targets=['B', 'C'], total=2))

    @unittest.skipUnless(shutil.which('javac'), '需要 JDK 17+')
    def test_java_moves_overloads_and_unmapped_field(self) -> None:
        old = {'A.java': b'''class A {
 int value = 1;
 int read() { return load(1); }
 int load(int id) { return id; }
 int load(String id) { return 1; }
}''', 'app.yml': b'flag: false'}
        new = {'A.java': old['A.java'].replace(b'value = 1', b'value = 2').replace(b'load(', b'fetch('),
               'app.yml': b'flag: true'}
        result = compare_sources(old, new, {})
        pair = next(m for m in result['moves'] if m['fromId'] == 'A#load(int)')
        self.assertEqual(pair, dict(fromId='A#load(int)', targets=['A#fetch(int)'], confidence='unique', total=1))
        self.assertEqual([(m['file'], m['line'], m['side']) for m in result['lineGaps']],
                         [('A.java', 2, 'base'), ('A.java', 2, 'head'), ('app.yml', 1, 'base'), ('app.yml', 1, 'head')])

    def test_large_mixed_diff_marks_conservative_boundary(self) -> None:
        a = snapshot({'F.java': b'class F {}', 'flags.yml': b'a\n' * 1700}, 'a')
        b = snapshot({'F.java': b'class F {}', 'flags.yml': b'a\n' * 1699 + b'b\n'}, 'b')
        facts = {'methods': [method('S', entry=True)]}
        gaps = compare(a, b, facts, facts, Event())['lineGaps']
        self.assertEqual([(m['line'], m['end'], m['reason']) for m in gaps], [(1700, 1700, '大文件待核实范围')] * 2)
