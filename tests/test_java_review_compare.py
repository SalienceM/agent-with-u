"""AWU 正式比较器回归。直接调用本地 JDK 提取与比较函数，不启动任何模型。"""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import shutil
import threading
import unittest
from unittest.mock import patch

from src.backend.engine_workbench import WorkbenchError
from src.backend.java_review.analyzer import analyze
from src.backend.java_review.compare import Row, compare, digest

FIXTURES = Path(__file__).resolve().parents[1] / 'openspec/changes/add-java-review-workbench/proof/fixtures'
QUERY = 'demo.FlightApi#get(java.lang.String)'
EXPORT = 'demo.ExportApi#csv(java.lang.String)'
SYNC = 'demo.SyncJob#run()'
SERVICE = 'demo.FlightService#find(java.lang.String)'
DIRECT = 'demo.FlightDao#select(java.lang.String)'
ASIDE = 'demo.CacheAside#load(java.lang.String)'
PUT = 'demo.CacheDao#put(demo.Flight)'


def snapshot(files: dict[str, bytes], side: str) -> Row:
    return dict(id=side, ref=side, commit=side * 40, files=files)


def fixture(side: str) -> Row:
    root = FIXTURES / side
    return snapshot({p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob('*.java')},
                    'a' if side == 'base' else 'b')


def compare_sources(old: dict[str, bytes], new: dict[str, bytes], policy: Row) -> Row:
    stop = threading.Event()
    return compare(snapshot(old, 'a'), snapshot(new, 'b'), analyze(old, stop), analyze(new, stop), stop, policy)


@unittest.skipUnless(shutil.which('javac'), '需要 JDK 17+')
class JavaReviewAcceptanceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.base, cls.head = fixture('base'), fixture('head')
        cls.stop = threading.Event()
        cls.left, cls.right = (analyze(side['files'], cls.stop) for side in (cls.base, cls.head))
        cls.policy = {'readOnlyEntries': [QUERY]}
        cls.report = compare(cls.base, cls.head, cls.left, cls.right, cls.stop, cls.policy)

    def test_a01_a02_extract_frozen_sources_and_compare_actual_call_sites(self) -> None:
        for side, source, count, calls in [('base', self.base, 9, 5), ('head', self.head, 10, 8)]:
            methods = self.report[side]['methods']
            self.assertEqual(len(methods), count)
            self.assertEqual(sum(len(m['calls']) for m in methods), calls)
            self.assertEqual(sum(bool(m.get('entry')) for m in methods), 3)
            self.assertTrue({DIRECT, PUT}.issubset({m['id'] for m in methods}))
            for m in methods:
                self.assertLessEqual(m['end'], len(source['files'][m['file']].splitlines()))
        diff = self.report['callDiff']
        self.assertEqual(diff['removed'], [dict(caller=SERVICE, target=DIRECT, line=5, side='base')])
        self.assertEqual(diff['unknown'], [])
        self.assertEqual(len(diff['added']), 4)
        self.assertIn(dict(caller=ASIDE, target=PUT, line=11, side='head'), diff['added'])

    def test_a03_a04_unchanged_export_also_writes_but_only_query_is_restricted(self) -> None:
        entries = {e['id']: e for e in self.report['entries']}
        self.assertEqual({k: e['status'] for k, e in entries.items()},
                         {QUERY: 'changed', EXPORT: 'changed', SYNC: 'unchanged'})
        self.assertNotIn('demo/ExportApi.java', self.report['changedFiles'])
        for mid in (QUERY, EXPORT):
            row = entries[mid]
            self.assertEqual(row['before'], [mid, SERVICE, DIRECT])
            self.assertEqual(row['after'], [mid, SERVICE, ASIDE, PUT])
            self.assertEqual(row['addedWrites'], ['flight_cache'])
            self.assertEqual(row['rules']['R01'], 'BLOCK' if mid == QUERY else 'NOT_CONFIGURED')
            self.assertEqual(row['rules']['R03'], 'UNKNOWN')
        dao = next(m for m in self.right['methods'] if m['id'] == PUT)
        effect = dao['features'][0]
        self.assertEqual((effect['line'], effect['kind'], effect['value']), (9, 'WRITE', 'flight_cache'))
        self.assertIn(b'REPLACE INTO flight_cache', self.head['files'][dao['file']].splitlines()[8])
        self.assertEqual(self.report['unreachedMethods'], [])

    def test_a05_no_diff_reversed_drift_version_identity_and_swapped_hashes(self) -> None:
        same = compare(self.head, self.head, self.right, self.right, self.stop, self.policy)
        self.assertEqual(same['callDiff'], dict(added=[], removed=[], unknown=[]))
        self.assertTrue(all(e['status'] == 'unchanged' for e in same['entries']))
        query = next(e for e in same['entries'] if e['id'] == QUERY)
        self.assertEqual(query['existingWrites'], ['flight_cache'])
        self.assertEqual(query['rules']['R01'], 'PASS')
        reverse = compare(self.head, self.base, self.right, self.left, self.stop, self.policy)
        self.assertEqual(len(reverse['callDiff']['removed']), 4)
        self.assertEqual(len(reverse['callDiff']['added']), 1)
        self.assertEqual(next(e for e in reverse['entries'] if e['id'] == QUERY)['before'][-1], PUT)
        for key in ('analyzer', 'schema', 'jdk'):
            with self.assertRaisesRegex(WorkbenchError, 'incompatible_analyzer'):
                compare(self.base, self.head, self.left, dict(self.right, **{key: 'drift'}), self.stop)
        with self.assertRaisesRegex(WorkbenchError, 'invalid_evidence'):
            compare(self.base, self.head, self.right, self.left, self.stop)
        rid = self.report['reviewId']
        self.assertNotEqual(rid, digest(['java-review/1', self.report['base']['factId'],
                                         self.report['head']['factId'], self.policy]))
        self.assertNotEqual(rid, compare(self.base, self.head, self.left, self.right, self.stop)['reviewId'])
        self.assertEqual(self.report, compare(self.base, self.head, self.left, self.right, self.stop, self.policy))

    def test_a06_java_parallel_branch_keeps_original_direct_edge(self) -> None:
        files = self.head['files'].copy()
        path = 'demo/FlightService.java'
        files[path] = self.base['files'][path].replace(
            b'return FlightDao.select(id);',
            b'if (id.isEmpty()) return CacheAside.load(id);\n        return FlightDao.select(id);')
        changed = compare(self.base, snapshot(files, 'c'), self.left, analyze(files, self.stop), self.stop, self.policy)
        self.assertEqual(changed['callDiff']['removed'], [])
        self.assertEqual(len(changed['callDiff']['added']), 4)
        service = next(m for m in changed['head']['methods'] if m['id'] == SERVICE)
        self.assertEqual([c['target'] for c in service['calls']], [ASIDE, DIRECT])
        query = next(e for e in changed['entries'] if e['id'] == QUERY)
        self.assertEqual(query['after'], [QUERY, SERVICE, ASIDE, PUT])

    def test_a07_only_xml_predicate_and_transaction_propagation_change(self) -> None:
        files = {
            'Api.java': b'''@interface GetMapping {}
                @interface Transactional {String propagation();}
                interface Dao { int fetch(); }
                class Api {
                    @GetMapping int one(Dao d) {return d.fetch();}
                    @GetMapping int two() {return action();}
                    @Transactional(propagation="REQUIRED") int action(){return 0;}
                }''',
            'mapper.xml': b'<mapper namespace="Dao"><select id="fetch">select id from t where id=1</select></mapper>',
        }
        new = {k: v.replace(b'id=1', b'id=2').replace(b'REQUIRED', b'REQUIRES_NEW') for k, v in files.items()}
        report = compare_sources(files, new, {})
        self.assertEqual(report['callDiff'], dict(added=[], removed=[], unknown=[]))
        self.assertEqual(report['changedFiles'], ['Api.java', 'mapper.xml'])
        self.assertEqual(report['unmappedFiles'], [])
        self.assertEqual({e['id']: e['changes'] for e in report['entries']},
                         {'Api#one(Dao)': ['Dao#fetch()'], 'Api#two()': ['Api#action()']})
        self.assertTrue(all(e['status'] == 'changed' for e in report['entries']))

    def test_a08_missing_types_multiple_implementations_dynamic_sql_and_recursion(self) -> None:
        old = {'Api.java': b'''@interface GetMapping {}
                 @interface Sql {String value();}
                 interface Store { void save(); }
                 class A implements Store {public void save(){}}
                 class B implements Store {public void save(){}}
                 class Api {
                     @GetMapping void store(Store s){ s.save(); }
                     @GetMapping void db(){ dynamic(); }
                     @Sql("update ${table} set count=1") void dynamic(){}
                     @GetMapping void loop(int i){ if(i>0) loop(i-1); }
                 }''',
               'Missing.java': b'class Missing { @GetMapping void entry(){ External.doWork(); } }'}
        new = {k: v.replace(b'i-1', b'i-2') for k, v in old.items()}
        unknown = ['Api#store(Store)', 'Api#db()', 'Missing#entry()']
        report = compare_sources(old, new, {'readOnlyEntries': unknown})
        rows = {e['id']: e for e in report['entries']}
        for key in unknown:
            self.assertEqual(rows[key]['status'], 'unknown')
            self.assertEqual(rows[key]['rules']['R01'], 'UNKNOWN')
        self.assertEqual(rows['Api#loop(int)']['status'], 'changed')
        self.assertEqual(rows['Api#loop(int)']['after'], ['Api#loop(int)'])
        store = next(m for m in report['head']['methods'] if m['id'] == 'Store#save()')
        self.assertEqual(store['candidates'], ['A#save()', 'B#save()'])
        self.assertIn('Missing.java', report['head']['incompleteFiles'])


def method(mid: str, *targets: str, entry: bool = False, write: str = '') -> Row:
    return dict(id=mid, file='F.java', line=1, end=10, bodyHash='same', steps=[], entry=mid if entry else '',
                calls=[dict(target=t, line=i + 2) for i, t in enumerate(targets)],
                features=[dict(kind='WRITE', value=write, line=8)] if write else [])


def report(old: list[Row], new: list[Row], **options: list[str]) -> Row:
    side = snapshot({'F.java': b'line\n' * 10}, 'a')
    return compare(side, side, dict(methods=old), dict(methods=new), threading.Event(), options)


class JavaReviewGraphTests(unittest.TestCase):
    def test_a06_retained_shortcut_does_not_hide_added_parallel_branch(self) -> None:
        old = [method('Query', 'Dao', entry=True), method('Dao', write='cache')]
        new = [method('Query', 'Dao', 'Extra', entry=True), old[-1], method('Extra', 'Dao')]
        data = report(old, new, readOnlyEntries=['Query'])
        item = data['entries'][0]
        self.assertEqual(data['callDiff']['removed'], [])
        self.assertEqual(len(data['callDiff']['added']), 2)
        self.assertEqual(item['before'], ['Query', 'Dao'])
        self.assertEqual(item['after'], ['Query', 'Extra', 'Dao'])
        self.assertEqual(item['rules']['R01'], 'PASS')
        self.assertEqual(item['existingWrites'], ['cache'])

    def test_call_multiplicity_matching_including_same_line_and_shifts(self) -> None:
        old = [method('A', 'B', entry=True), method('B')]
        old[0]['calls'][0]['context'] = 'then'
        new = deepcopy(old)
        new[0]['calls'][0]['line'] = 7
        shifted = report(old, new)
        self.assertEqual(shifted['callDiff'], dict(added=[], removed=[], unknown=[]))
        self.assertEqual(shifted['entries'][0]['status'], 'unchanged')
        new[0]['calls'][:0] = [dict(target='B', context='else', line=5)] * 2
        data = report(old, new)
        self.assertEqual(data['callDiff']['added'], [dict(caller='A', target='B', line=5, side='head')] * 2)
        self.assertEqual(data['callDiff']['removed'], [])
        reverse = report(new, old)
        self.assertEqual(reverse['callDiff']['removed'], [dict(caller='A', target='B', line=5, side='base')] * 2)

    def test_ambiguous_resolution_retains_old_call_as_unknown_never_removed(self) -> None:
        old = [method('A', 'B', entry=True), method('B', write='t')]
        new = [dict(method('A', entry=True), unknowns=['unresolved overload']), old[-1]]
        data = report(old, new, readOnlyEntries=['A'])
        self.assertEqual(data['callDiff']['removed'], [])
        self.assertEqual(data['callDiff']['unknown'], [dict(caller='A', target='B', line=2, side='base')])
        self.assertEqual(data['entries'][0]['rules']['R01'], 'UNKNOWN')
        self.assertFalse(data['entries'][0]['featuresRemoved'])
        reverse = report(new, old, readOnlyEntries=['A'])
        self.assertFalse(reverse['callDiff']['added'])
        self.assertEqual(reverse['callDiff']['unknown'][0]['side'], 'head')
        self.assertEqual(reverse['entries'][0]['addedWrites'], [])

    def test_unreached_changes_distinct_from_unmapped_and_old_only_paths(self) -> None:
        base = snapshot({'F.java': b'old\n' * 10, 'app.yml': b'old'}, 'a')
        head = snapshot({'F.java': b'new\n' * 10, 'app.yml': b'new'}, 'b')
        old = [method('A', 'Retired', entry=True), method('Retired'), method('Dormant')]
        new = [method('A', entry=True), dict(method('Dormant'), bodyHash='new'), method('Detached')]
        data = compare(base, head, dict(methods=old), dict(methods=new), threading.Event())
        self.assertEqual(data['unreachedMethods'], ['Detached', 'Dormant'])
        self.assertEqual(data['unmappedFiles'], ['app.yml'])
        self.assertIn('Retired', data['entries'][0]['changes'])

    def test_direct_dao_new_existing_stale_and_unrelated_downstream_gap(self) -> None:
        old = [method('Query', 'Svc', entry=True), dict(method('Svc', 'Dao'), unknowns=['dynamic']), method('Dao')]
        new = [method('Query', 'Svc', 'Dao', entry=True), *old[1:]]
        policy = dict(serviceOnlyEntries=['Query'], daoMethods=['Dao'])
        direct = report(old, new, **policy)['entries'][0]
        self.assertEqual(direct['rules']['R02'], 'BLOCK')
        self.assertIn('Dao', direct['ruleReasons']['R02'])
        call = dict(caller='Query', target='Dao', side='head', line=3)
        self.assertEqual(direct['addedDaoCalls'], [call])
        same = report(new, new, **policy)['entries'][0]
        self.assertEqual(same['rules']['R02'], 'PASS')
        self.assertEqual(same['existingDaoCalls'], [call])
        self.assertEqual(same['addedDaoCalls'], [])
        for daos in ([], ['Stale'], ['Dao', 'Stale']):
            missing = report(old, old, serviceOnlyEntries=['Query'], daoMethods=daos)['entries'][0]
            self.assertEqual(missing['rules']['R02'], 'UNKNOWN')
        old[0]['unknowns'] = ['missing call']
        pending = report(old, new, **policy)['entries'][0]
        self.assertEqual(pending['rules']['R02'], 'UNKNOWN')
        self.assertEqual(pending['addedDaoCalls'], [])

    def test_unrelated_head_gap_preserves_independently_proven_write(self) -> None:
        old = [method('Query', entry=True)]
        new = [method('Query', 'Uncertain', 'Writer', entry=True),
               dict(method('Uncertain'), unknowns=['dynamic']), method('Writer', write='cache')]
        row = report(old, new, readOnlyEntries=['Query'])['entries'][0]
        self.assertTrue(row['coverageUnknown'])
        self.assertEqual(row['rules']['R01'], 'BLOCK')
        self.assertEqual(row['after'], ['Query', 'Writer'])

    def test_cycle_longer_than_recursion_limit_and_budget_exhaustion(self) -> None:
        old = [method(str(i), str(i + 1), entry=i == 0) for i in range(1200)] + [method('1200', '1')]
        new = [*old[:-1], method('1200', '1', write='cache')]
        item = report(old, new, readOnlyEntries=['0'])['entries'][0]
        self.assertEqual(item['rules']['R01'], 'BLOCK')
        self.assertEqual(item['after'], [str(i) for i in range(1201)])
        with patch('src.backend.java_review.compare.MAX_VISITS', 12):
            data = report(old, new, readOnlyEntries=['0'])
        self.assertFalse(data['unreachedMethods'])
        partial = data['entries'][0]
        self.assertEqual(partial['rules']['R01'], 'UNKNOWN')
        self.assertTrue(partial['coverageUnknown'])
        self.assertEqual(partial['truncatedAt'], {'base': '6', 'head': '6'})
        self.assertTrue(data['diagnostics'])
