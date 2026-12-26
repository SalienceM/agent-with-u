"""Java 走查特征清单、双版投影与方法级控制流。测试不接触用户会话。"""
from __future__ import annotations

from copy import deepcopy
import os
from pathlib import Path
import runpy
import shutil
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.engine_workbench import WorkbenchError
from src.backend.java_review.analyzer import analyze
from src.backend.java_review.compare import compare, Row
from src.backend.java_review.features import DEFAULTS, INITIAL, _catalog, _entry, _project, catalog_pin
from src.backend.java_review.store import ReviewStore
from tests.test_java_review_analyzer import PROOF, sources
from tests.test_java_review_compare import ASIDE, EXPORT, PUT, QUERY, SERVICE, compare_sources, fixture

CATALOG = {d['id']: d for d in DEFAULTS}
FILL = _entry('fill', '缓存回填', 'CALL', target=PUT)


def project(report: Row, feature: str | Row, method: str = '', **options: object) -> Row:
    definition = CATALOG[feature] if isinstance(feature, str) else feature
    return _project(report, dict(definition=definition, method=method, **options),
                    [dict(name='查询服务', members=[SERVICE, ASIDE])])


@unittest.skipUnless(shutil.which('javac'), '需要 JDK 17+')
class FeatureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        left, right = fixture('base'), fixture('head')
        stop = threading.Event()
        cls.report = compare(left, right, analyze(left['files'], stop), analyze(right['files'], stop), stop,
                             dict(readOnlyEntries=[QUERY]))

    def test_same_definition_targets_users_and_origin(self) -> None:
        original = deepcopy(self.report)
        rows = project(self.report, FILL, QUERY)
        self.assertEqual(rows['hits'], dict(base=0, head=2))
        self.assertEqual(rows['sources'], dict(base=0, head=1))
        self.assertEqual({r['id'] for r in rows['entries']}, {QUERY, EXPORT})
        self.assertEqual(rows['counts']['added'], 2)
        self.assertEqual(rows['modules'][0]['head']['local'], 1)
        call = rows['focus']['head']['evidence'][0]
        self.assertEqual((call['path'], call['line']), ([QUERY, SERVICE, ASIDE], 11))
        self.assertIn('row != null', call['context'])
        write = project(self.report, 'write', PUT)
        self.assertEqual(write['focus']['status'], 'kept')
        self.assertEqual(write['focus']['head']['local'], 1)
        self.assertEqual(write['focus']['head']['evidence'][0]['line'], 9)
        self.assertEqual(write['counts']['added'], 2)
        self.assertEqual(write['modules'][0]['head']['downstream'], 1)
        read = project(self.report, 'read', QUERY)
        self.assertEqual(read['hits'], dict(base=2, head=2))
        self.assertEqual(read['counts']['changed'], 2)
        self.assertEqual(read['focus']['head']['values'], ['flight', 'flight_cache'])
        self.assertEqual(self.report, original)

    def test_cache_hit_returns_without_writing(self) -> None:
        method = next(m for m in self.report['head']['methods'] if m['id'] == ASIDE)
        steps = method['steps']
        edges = {(e['from'], e['kind']): e['to'] for e in method['flow']}

        def step(line: int) -> int:
            return next(i for i, s in enumerate(steps) if s['line'] == line)

        self.assertEqual(edges[step(6), '是'], step(7))
        self.assertEqual(edges[step(7), '返回'], -2)
        self.assertEqual(edges[step(6), '否'], step(9))
        self.assertEqual(edges[step(9), '继续'], step(10))
        self.assertEqual(edges[step(10), '是'], step(11))
        self.assertEqual(edges[step(10), '否'], step(13))
        self.assertEqual(edges[step(11), '继续'], step(13))
        self.assertEqual(steps[step(11)]['target'], PUT)

    def test_unavailable_unknown_and_invalid_requests(self) -> None:
        for invalid in [dict(FILL, language='python'), dict(FILL, extra='invalid'),
                        dict(FILL, enabled=False), dict(CATALOG['depth'], minimum=True)]:
            with self.assertRaises(WorkbenchError):
                project(self.report, invalid)
        self.assertFalse(project(self.report, dict(FILL, target='Missing#call()'))['supported'])
        old = deepcopy(self.report)
        for m in old['head']['methods']:
            m['unknowns'].append('unknown')
        self.assertEqual(project(old, 'write', ASIDE)['counts']['unknown'], 1)
        old['base'].pop('featureSchema')
        self.assertFalse(project(old, 'write')['supported'])
        with patch('src.backend.java_review.features.MAX_VISITS', 1):
            with self.assertRaisesRegex(WorkbenchError, 'feature_limit'):
                project(self.report, 'read')

    def test_batch_removal_and_loop_bins(self) -> None:
        make_batch = runpy.run_path(str(PROOF / 'trace_features.py'))['make_batch']
        files = []
        for head in (False, True):
            with tempfile.TemporaryDirectory() as tmp:
                make_batch(Path(tmp), head)
                files.append(sources(Path(tmp)))
        report = compare_sources(files[0], files[1], {})
        self.assertEqual(len(report['entries']), 128)
        locks = project(report, 'lock', filter='removed')
        self.assertEqual(locks['total'], 32)
        self.assertEqual(locks['sources']['base'] - locks['sources']['head'], 2)
        original = set()
        for entry in locks['entries']:
            hit = project(report, 'lock', entry['id'])['focus']['base']['evidence'][0]
            self.assertEqual(hit['line'], 6)
            original.add(hit['method'])
        self.assertEqual(len(original), 2)
        self.assertEqual(project(report, 'parallel')['counts']['added'], 32)
        self.assertEqual(project(report, 'depth_low')['counts']['removed'], 32)
        self.assertEqual(project(report, 'depth_high')['counts']['added'], 32)
        self.assertEqual(project(report, 'depth_four')['counts']['kept'], 16)
        self.assertEqual(project(report, 'depth')['counts']['changed'], 32)

    def test_changed_argument_same_site(self) -> None:
        old = b'@interface GetMapping{} class A { @GetMapping void r(){target(1);} void target(int i){} }'
        report = compare_sources({'A.java': old}, {'A.java': old.replace(b'target(1)', b'target(2)')}, {})
        result = project(report, dict(FILL, target='A#target(int)'), 'A#r()')
        self.assertEqual(result['hits'], dict(base=1, head=1))
        self.assertEqual(result['focus']['status'], 'changed')

    def test_java_tags_cycles_xml_and_flow(self) -> None:
        body = b'''import java.util.Queue;
import java.util.concurrent.CompletableFuture;
@interface GetMapping {}
interface Dao { void write(); }
class Job {
    static class Inner {
        @GetMapping void start(Queue<String> queue, java.net.URL u, Dao db) throws Exception {
            if(queue.poll() == null) run(db, 1); else run(db, 2);
            CompletableFuture.runAsync(() -> { int n = Integer.parseInt("4"); });
            u.openStream();
            for(int i=0;i<1;i++) {}
            for(int i=0;i<1;i++) {}
            for(;;) for(;;) for(;;) for(;;) { break; }
        }
        void run(Dao db, int i) {
            if (i > 1) run(db, i-1);
            db.write();
            do {
                if(i-- > 10) continue;
                if(i < 0) break;
            } while(i > 0);
            try {
                switch (i) {case 0: break; default: return;}
            } catch(Exception e) { throw e; }
        }
        void longMethod() {
            String fake = "// /*";
''' + b'            fake += "//";\n' * 21 + b'''
        }
    }
}'''
        xml = b'<mapper namespace="Dao">\n<update id="write">update records set approved=1</update></mapper>'
        files = {'Job.java': body, 'mapper.xml': xml}
        report = compare_sources(files, dict(files, **{'Job.java': b'\n\n\n' + body}), {})
        self.assertFalse(report['head']['diagnostics'])
        methods = {m['name']: m for m in report['head']['methods']}
        start = methods['start']['id']
        for kind in ('inner', 'convert', 'queue', 'concurrent', 'external', 'depth_four'):
            self.assertEqual(project(report, kind, start)['focus']['status'], 'kept', kind)
        for kind in ('depth_low', 'depth_high'):
            self.assertEqual(project(report, kind, start)['focus']['head']['local'], 0)
        low = project(report, 'low_comment', methods['longMethod']['id'])['focus']
        self.assertEqual(low['head']['local'], 1)
        self.assertEqual(low['head']['evidence'][0]['line'] - low['base']['evidence'][0]['line'], 3)
        write = project(report, 'write', start)['focus']['head']
        self.assertEqual(write['downstream'], 1)
        self.assertEqual(write['evidence'][0]['file'], 'mapper.xml')
        self.assertEqual(write['evidence'][0]['line'], 2)
        conditions = project(report, 'cond', start)['focus']['head']
        self.assertGreater(conditions['local'], 0)
        self.assertGreater(conditions['downstream'], 0)
        run = methods['run']
        call = project(report, dict(FILL, target=run['id']), start)['focus']['head']
        self.assertEqual(call['local'], 2)
        self.assertEqual(call['downstream'], 1)
        self.assertEqual(len({e['context'] for e in call['evidence']}), 3)
        self.assertTrue({'可能捕获', '匹配', '跳出', '回到循环', '下一轮'} <= {e['kind'] for e in run['flow']})
        self.assertTrue(any(e['to'] == -3 for e in run['flow']))


class CatalogTests(unittest.TestCase):
    def test_cas_audit_and_pinned_read(self) -> None:
        report = dict(reviewId='report', catalogRevision=INITIAL, base=dict(methods=[]), head=dict(methods=[dict(id=PUT)]))
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, AGENT_WITH_U_DATA_ROOT=root):
            store = ReviewStore('a' * 64, 'owner', 'session')
            store.reserve('start', 'fingerprint')
            self.assertEqual(catalog_pin(store), INITIAL)

            def submit(**args: object) -> Row:
                return _catalog(store, 'owner', report, args)

            args = dict(op='publish', requestId='publish', expected=INITIAL, definitions=[FILL])
            first = submit(**args)
            revision = first['selected']
            self.assertEqual(catalog_pin(store), revision)
            self.assertEqual(submit(**args), first)
            self.assertEqual(first['history'][0]['author'], 'owner')
            self.assertEqual(submit(op='state')['definitions'], DEFAULTS)
            self.assertEqual(submit(op='state', revision=revision)['definitions'], [FILL])
            with self.assertRaisesRegex(WorkbenchError, 'request_conflict'):
                submit(**dict(args, definitions=DEFAULTS))
            with self.assertRaisesRegex(WorkbenchError, 'catalog_conflict'):
                submit(**dict(args, requestId='other'))
            with self.assertRaisesRegex(WorkbenchError, 'catalog_invalid'):
                submit(**dict(args, requestId='other', expected=revision, definitions=[dict(FILL, target='fake#name()')]))
            with self.assertRaisesRegex(WorkbenchError, 'invalid_request'):
                _catalog(store, 'other-owner', report, args)
            changed = submit(op='publish', requestId='disable', expected=revision, definitions=[dict(FILL, enabled=False)])
            reset = submit(op='restore', requestId='reset', expected=changed['selected'], revision=INITIAL)
            self.assertEqual(reset['definitions'], DEFAULTS)
            self.assertNotEqual(reset['active'], INITIAL)
            self.assertEqual(len(reset['history']), 4)
            self.assertEqual(reset['history'][0]['origin'], INITIAL)
            self.assertEqual(reset['fixed'], INITIAL)
            self.assertEqual(submit(op='state', revision=revision)['definitions'], [FILL])
