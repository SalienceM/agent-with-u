"""走查工作台验证使用临时 Session 与本地受控仓库。"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.aside_inspection import QueryBudget
from src.backend.bridge_ws import BridgeWS, _REQUEST_OWNER_ID
from src.backend.engine_workbench import WorkbenchError
from src.backend.java_review.compare import Row, compare
from src.backend.java_review.inspection import review_evidence
from src.backend.java_review.store import ReviewStore
from src.backend.session_store import SessionStore
from src.types import Session

PROOF = Path(__file__).resolve().parents[1] / 'openspec/changes/add-java-review-workbench/proof/fixtures'
QUERY = 'demo.FlightApi#get(java.lang.String)'


def method(name: str, *targets: str, entry: bool = False) -> Row:
    return dict(id=name, name=name, owner='Fixture', file='F.java', line=1, end=1, bodyHash='body',
                entry='GET /' + name if entry else '', features=[], steps=[],
                calls=[{'target': t, 'line': 1} for t in targets])


def report(old: list[Row], new: list[Row], **options: list[str]) -> Row:
    snap = dict(id='id', ref='HEAD', commit='a'*40, files={'F.java': b'class F {}'})
    return compare(snap, snap, {'methods': old}, {'methods': new}, threading.Event(), options)


class JavaReviewComparisonTests(unittest.TestCase):
    def test_longer_branch_shared_target_cycle_and_deleted_entry(self) -> None:
        old = [method('Entry', 'Dao', entry=True), method('Other', 'Dao', entry=True),
               method('Retired', 'Dao', entry=True), method('Dao')]
        new = [method('Entry', 'Dao', 'Extra', entry=True), method('Extra', 'Entry', 'Dao'),
               method('Other', 'Dao', entry=True), method('Dao')]
        review = report(old, new)
        entries = {e['id']: e for e in review['entries']}
        self.assertEqual(entries['Entry']['changes'], ['Entry', 'Extra'])
        self.assertEqual(entries['Other']['status'], 'unchanged')
        self.assertEqual(entries['Retired']['status'], 'removed')
        self.assertEqual(entries['Retired']['before'], ['Retired'])
        self.assertEqual(review['head']['methods'][0]['calls'], new[0]['calls'])

    def test_predicate_only_changes_and_direct_dao_rule(self) -> None:
        old = [method('Read', 'Service', entry=True), method('Service', 'Dao'), method('Dao')]
        old[-1]['features'] = [dict(kind='READ', value='flights', line=1, sqlHash='before')]
        new = deepcopy(old)
        new[-1]['features'][0]['sqlHash'] = 'after'
        item = report(old, new)['entries'][0]
        self.assertEqual(item['status'], 'changed')
        self.assertEqual(item['changes'], ['Dao'])
        self.assertEqual(item['after'], ['Read', 'Service', 'Dao'])
        new[0] = method('Read', 'Dao', entry=True)
        item = report(old, new, serviceOnlyEntries=['Read'], daoMethods=['Dao'])['entries'][0]
        self.assertEqual(item['rules']['R02'], 'BLOCK')

    def test_unknown_and_missing_reference_never_pass(self) -> None:
        root = method('Read', entry=True)
        root['unknowns'] = ['missing binding']
        item = report([root], [root], readOnlyEntries=['Read'])['entries'][0]
        self.assertEqual(item['status'], 'unknown')
        self.assertEqual(item['rules']['R01'], 'UNKNOWN')
        self.assertEqual(item['rules']['R03'], 'UNKNOWN')
        bad = method('Read', 'Missing', entry=True)
        with self.assertRaisesRegex(WorkbenchError, 'invalid_evidence'):
            report([root], [bad])
        bad = deepcopy(root)
        bad['steps'] = [dict(line=23)]
        with self.assertRaisesRegex(WorkbenchError, 'invalid_evidence'):
            report([root], [bad])

    def test_affected_by_control_change_even_when_calls_do_not_move(self) -> None:
        old = [method('Load', 'Worker', entry=True), method('Worker')]
        old[-1]['features'] = [dict(kind='LOOP', value='2', line=1), dict(kind='LOCK', value='this', line=1)]
        new = deepcopy(old)
        new[-1]['features'] = [dict(kind='LOOP', value='5', line=1), dict(kind='PARALLEL', value='stream', line=1)]
        entry = report(old, new)['entries'][0]
        self.assertEqual(entry['featuresRemoved'], ['LOCK', 'LOOP:2'])
        self.assertEqual(entry['featuresAdded'], ['LOOP:5', 'PARALLEL'])
        self.assertEqual(entry['status'], 'changed')

    def test_unrelated_diagnostic_does_not_hide_provable_violation(self) -> None:
        old = [method('Read', entry=True)]
        new = deepcopy(old)
        new[0]['features'] = [dict(kind='WRITE', value='audit', line=1)]
        snap = dict(id='id', ref='HEAD', commit='a'*40, files={'F.java': b'class F {}'})
        policy = dict(readOnlyEntries=['Read'], serviceOnlyEntries=['Read'], daoMethods=['Gone'])
        for missing, expected in [([], 'BLOCK'), (['Unrelated.java'], 'BLOCK'), (['F.java'], 'UNKNOWN')]:
            before = dict(methods=old, incompleteFiles=missing, diagnostics=['generated source'])
            row = compare(snap, snap, before, dict(methods=new), threading.Event(), policy)['entries'][0]
            self.assertEqual(row['rules']['R01'], expected)
            self.assertEqual(row['rules']['R02'], 'UNKNOWN')
            self.assertEqual(row['addedWrites'], ['audit'] if expected == 'BLOCK' else [])

    def test_drift_and_missing_blob_are_rejected(self) -> None:
        snap = dict(id='id', ref='HEAD', commit='a'*40, files={'F.java': b'class F {}'})
        facts = dict(methods=[method('Read', entry=True)], analyzer='a')
        with self.assertRaisesRegex(WorkbenchError, 'incompatible_analyzer'):
            compare(snap, snap, facts, dict(facts, analyzer='b'), threading.Event())
        with self.assertRaisesRegex(WorkbenchError, 'invalid_evidence'):
            compare(snap, dict(snap, manifest={}), facts, facts, threading.Event())

    def test_removed_only_when_complete_and_entry_aliases_are_preserved(self) -> None:
        root = method('Read', entry=True)
        root['entries'] = ['GET /a', 'GET /b']
        snap = dict(id='id', ref='HEAD', commit='a'*40, files={'F.java': b'class F {}'})
        row = compare(snap, snap, dict(methods=[root]), dict(methods=[], incompleteFiles=['F.java']),
                      threading.Event())['entries'][0]
        self.assertEqual(row['status'], 'unknown')
        self.assertIn('GET /a', row['label'])
        self.assertIn('GET /b', row['label'])


class JavaReviewBridgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.repo = root / 'repo'
        self.repo.mkdir()
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(root / 'data')})
        env.start()
        self.addCleanup(env.stop)
        self.session = Session(id='review-test', title='Review', messages=[], created_at=1, updated_at=1,
                               owner_id='fixture', working_dir=str(self.repo), backend_id='disabled')
        self.store = SessionStore()
        self.addCleanup(self.store.close)
        self.store.save(self.session, async_=False)

    async def asyncSetUp(self) -> None:
        self.token = _REQUEST_OWNER_ID.set(self.session.owner_id)
        self.reopen()

    async def asyncTearDown(self) -> None:
        for job in list(getattr(self.bridge, '_java_reviews', {}).values()):
            job.stop.set()
            await job.task
        _REQUEST_OWNER_ID.reset(self.token)

    def reopen(self) -> None:
        self.bridge = BridgeWS.__new__(BridgeWS)
        self.bridge._session_store = self.store
        self.bridge._active_sessions = {self.session.id: self.session}
        self.bridge._loop_environment_executor = lambda: 'fixture'
        self.bridge._ensure_kit_scheduler = lambda: None
        self.identity = json.dumps(self.bridge._workbench_identity(self.session.id).to_dict())

    async def rpc(self, action: str, **params: object) -> Row:
        data = json.dumps({'action': action, **params})
        return json.loads(await self.bridge._dispatch('javaReview', [self.session.id, self.identity, data]))

    async def test_destroy_blocks_new_queued_and_late_review_requests(self) -> None:
        self.bridge._chat_turn_tasks = {}
        self.bridge._seq_dispatch_reservations = {}
        self.bridge._loop_running = set()
        self.bridge._loop_tasks = {}
        reading, release_read = threading.Event(), threading.Event()
        removing, release_remove = threading.Event(), threading.Event()

        def delayed_receipt(*_: object) -> None:
            reading.set()
            release_read.wait(10)

        def hold_removal(target: Path) -> None:
            self.assertEqual(target, self.repo)
            removing.set()
            release_remove.wait(10)
            raise OSError('模拟目录仍被占用，保留临时会话')

        # 先让一次读回执阻塞、另一次等待准入，再停在宿主二次空闲检查之后。全程不执行目录删除。
        with patch('src.backend.java_review.bridge.ReviewStore.receipt', side_effect=delayed_receipt) as receipt, \
                patch('src.backend.java_review.bridge.ReviewStore.reserve') as reserve, \
                patch.object(self.bridge, '_remove_session_workspace', side_effect=hold_removal):
            first = asyncio.create_task(self.rpc('start', requestId='reading', base='HEAD', head='HEAD'))
            self.assertTrue(await asyncio.to_thread(reading.wait, 3))
            queued = asyncio.create_task(self.rpc('start', requestId='queued', base='HEAD', head='HEAD'))
            await asyncio.sleep(0)
            destroy = asyncio.create_task(self.bridge._rpc_destroySession(self.session.id, 'DESTROY'))
            try:
                self.assertTrue(await asyncio.to_thread(removing.wait, 3))
                for action, params in [('list', {}), ('assistant', {'op': 'start'}),
                                       ('start', dict(requestId='late', base='HEAD', head='HEAD'))]:
                    self.assertEqual((await self.rpc(action, **params))['reasonCode'], 'stale_workspace')
                release_read.set()
                for result in await asyncio.gather(first, queued):
                    self.assertEqual(result['reasonCode'], 'stale_workspace')
                receipt.assert_called_once()
                reserve.assert_not_called()
                self.assertFalse(self.bridge._java_reviews)
            finally:
                release_read.set()
                release_remove.set()
                await asyncio.gather(first, queued, return_exceptions=True)
                result = json.loads(await destroy)
        self.assertEqual(result['status'], 'error')
        self.assertTrue(self.repo.is_dir())
        self.assertEqual((await self.rpc('list'))['reviews'], [])

    def prepare(self) -> None:
        def git(*args: str) -> None:
            subprocess.run(['git', '-C', str(self.repo), '-c', 'user.name=fixture', '-c',
                            'user.email=test@example.invalid', '-c', 'core.autocrlf=false', *args],
                           check=True, capture_output=True, timeout=10,
                           env={**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull})
        git('init', '-q')
        shutil.copytree(PROOF / 'base', self.repo, dirs_exist_ok=True)
        git('add', '.')
        git('commit', '-qm', 'base')
        shutil.copytree(PROOF / 'head', self.repo, dirs_exist_ok=True)

    @unittest.skipUnless(shutil.which('git') and shutil.which('javac'), 'requires Git and JDK 17')
    async def test_explicit_analysis_replay_comments_and_authorization(self) -> None:
        await asyncio.to_thread(self.prepare)
        guide = self.repo / '说明.md'
        guide.write_text('冻结文件目录', encoding='utf-8')
        (self.repo / 'secrets.json').write_text('{}', encoding='utf-8')
        payload = dict(requestId='once', base='HEAD', head='WORKTREE', includeUntracked=True,
                       readOnlyEntries=[QUERY])
        self.assertEqual((await self.rpc('list'))['reviews'], [])
        with patch('src.backend.java_review.store.PAGE_BYTES', 900):
            start = await self.rpc('start', **payload)
            self.assertEqual(start['state'], 'queued')
            job = next(iter(self.bridge._java_reviews.values()))
            duplicate = await self.rpc('start', **payload)
            self.assertEqual(duplicate['requestId'], 'once')
            self.assertEqual((await self.rpc('start', **dict(payload, head='HEAD')))['reasonCode'], 'request_conflict')
            self.assertIn('Java', self.bridge._session_destroy_busy_reason(self.session.id))
            await asyncio.wait_for(job.task, 90)
        final = await self.rpc('status', requestId='once')
        self.assertEqual(final['state'], 'succeeded', final)
        rid = final['reviewId']
        report = await self.rpc('get', reviewId=rid)
        self.assertEqual(report['status'], 'ok', report)
        entries = report['review']['entries']
        self.assertTrue(report['review']['head']['workspace']['includeUntracked'])
        self.assertIn('demo/CacheAside.java', report['review']['head']['workspace']['untracked'])
        self.assertEqual(len(entries), 3)
        self.assertEqual([e['id'] for e in entries if e['rules']['R01'] == 'BLOCK'], [QUERY])
        self.assertEqual(sum(e['status'] == 'changed' for e in entries), 2)
        self.assertIsNotNone(report['nextOffset'])
        total = 0
        files = {'base': [], 'head': []}
        while True:
            self.assertEqual(report['review']['reviewId'], rid)
            for side in files:
                files[side].extend(report['review'][side]['files'])
            total += sum(len(report['review'][s]['methods']) for s in ('base', 'head'))
            if report['nextOffset'] is None:
                break
            report = await self.rpc('get', reviewId=rid, offset=report['nextOffset'])
        self.assertEqual(total, 19)
        self.assertIn('demo/CacheAside.java', files['head'])
        self.assertNotIn('demo/CacheAside.java', files['base'])
        self.assertIn(guide.name, files['head'])
        self.assertNotIn(guide.name, files['base'])
        self.assertNotIn('secrets.json', files['head'])
        with patch.dict(os.environ, {'AWU_JAVA_REVIEW_READ_ONLY': '1'}):
            self.assertTrue((await self.rpc('list'))['readOnly'])
            self.assertEqual((await self.rpc('get', reviewId=rid))['status'], 'ok')
            self.assertEqual((await self.rpc('start', **dict(payload, requestId='blocked')))['reasonCode'], 'review_read_only')
            self.assertEqual((await self.rpc('assistant', op='start', reviewId=rid))['reasonCode'], 'review_read_only')
        with patch.object(self.bridge, '_window_guard', side_effect=WorkbenchError('stale_workspace')):
            for action, op in [('features', 'state'), ('governance', 'get')]:
                self.assertEqual((await self.rpc(action, reviewId=rid, op=op))['status'], 'ok')
            for action, op in [('features', 'publish'), ('governance', 'save'), ('assistant', 'start')]:
                self.assertEqual((await self.rpc(action, reviewId=rid, op=op))['reasonCode'], 'stale_workspace')
        glossary = await self.rpc('governance', op='get', reviewId=rid)
        data = dict(scope='http', primary=[QUERY], roles=[], modules=[dict(name='查询', members=[QUERY])],
                    exclusions=[], pending=['读写边界'], boundaries=[], intent='核对读写')
        draft = await self.rpc('governance', op='save', requestId='calibration', reviewId=rid,
                               revision=glossary['revision'], data=data)
        self.assertEqual(draft.get('data'), data, draft)
        run = dict(requestId='local', head='WORKTREE',
                   includeUntracked=True, rerun=dict(reviewId=rid, method='demo.FlightService#find(java.lang.String)'))
        run['base'] = (await self.rpc('get', reviewId=rid))['review']['base']['commit']
        with patch('src.backend.java_review.bridge.analyze', side_effect=AssertionError('不应重复解析')):
            queued = await self.rpc('start', **run)
            self.assertEqual(queued['state'], 'queued')
            await next(iter(self.bridge._java_reviews.values())).task
            done = await self.rpc('status', requestId='local')
        self.assertEqual(done['state'], 'succeeded', done)
        self.assertEqual(done['reviewId'], rid)
        self.assertEqual((await self.rpc('governance', reviewId=done['reviewId'], op='get'))['data'], data)
        self.assertEqual(done['reuse']['sides'], ['base', 'head'])
        self.assertEqual((done['reuse']['recalculated'], done['reuse']['reused']), (2, 1))
        self.assertEqual((await self.rpc('get', reviewId=done['reviewId']))['review']['entries'], entries)
        loc = dict(reviewId=rid, side='head', file='demo/CacheAside.java')
        (self.repo / loc['file']).write_bytes(b'edited after review')
        content = await self.rpc('source', **loc)
        self.assertIn('CacheDao.put(row)', content['text'].splitlines()[10])
        workspace = self.bridge._workbench_identity(self.session.id)
        frozen = ReviewStore(self.bridge._java_scope(workspace), workspace.ownerId, workspace.sessionId)
        evidence, coverage = await asyncio.to_thread(review_evidence, frozen, rid, QueryBudget())
        changes = {item['path']: item for item in evidence['files']}
        self.assertIn('CacheDao.put(row)', changes[loc['file']]['diff'])
        self.assertIn('冻结文件目录', changes[guide.name]['diff'])
        self.assertNotIn('secrets.json', changes)
        self.assertNotIn('edited after review', str(evidence))
        self.assertEqual(coverage['provided'], len(changes))
        self.assertEqual((await self.rpc('source', **dict(loc, side='base')))['reasonCode'], 'file_missing')
        note = dict(**loc, text='核对写失败时的处理', requestId='note', line=11)
        for _ in range(2):
            notes = await self.rpc('comment', **note)
            self.assertEqual(len(notes['comments']), 1)
            self.assertEqual(notes['comments'][0]['blob'], content['blob'])
        self.assertEqual((await self.rpc('comment', **dict(note, text='other')))['reasonCode'], 'request_conflict')
        self.assertEqual((await self.rpc('comment', **dict(note, line=900)))['reasonCode'], 'invalid_request')
        previous = self.identity
        guide.rename(self.repo / 'later.md')
        self.reopen()
        with patch.dict(os.environ, {'AWU_JAVA_REVIEW_READ_ONLY': '1'}):
            offset = 0
            replay = {'base': [], 'head': []}
            while offset is not None:
                page = await self.rpc('get', reviewId=rid, offset=offset)
                self.assertEqual(page['status'], 'ok')
                for side in replay:
                    replay[side].extend(page['review'][side]['files'])
                offset = page['nextOffset']
            self.assertEqual(replay, files)
            original = await self.rpc('source', reviewId=rid, side='head', file=guide.name)
            self.assertEqual(original['text'], '冻结文件目录')
        self.assertEqual((await self.rpc('comments', reviewId=rid))['comments'], notes['comments'])
        self.assertEqual(await self.rpc('start', **payload), final)
        self.assertFalse(self.bridge._java_reviews)
        self.assertEqual((await self.rpc('list'))['reviews'][0]['affected'], 2)
        self.identity = previous
        self.assertEqual((await self.rpc('get', reviewId=rid))['reasonCode'], 'stale_workspace')
        token = _REQUEST_OWNER_ID.set('other')
        try:
            with self.assertRaises(PermissionError):
                await self.rpc('source', **loc)
        finally:
            _REQUEST_OWNER_ID.reset(token)

    async def test_cancel_discards_worker_output_and_keeps_request_receipt(self) -> None:
        entered = threading.Event()

        def blocking(*_: object, cancelled: threading.Event, **kwargs: object) -> None:
            entered.set()
            cancelled.wait(5)
            raise WorkbenchError('cancelled')

        with patch('src.backend.java_review.bridge.freeze', side_effect=blocking):
            await self.rpc('start', requestId='r', base='HEAD', head='HEAD')
            job = next(iter(self.bridge._java_reviews.values()))
            self.assertTrue(await asyncio.to_thread(entered.wait, 3))
            self.assertEqual((await self.rpc('cancel', requestId='other'))['reasonCode'], 'review_not_found')
            self.assertFalse(job.stop.is_set())
            await self.rpc('cancel', requestId='r')
            await job.task
        self.assertEqual((await self.rpc('status', requestId='r'))['state'], 'cancelled')
        self.assertEqual((await self.rpc('list'))['reviews'], [])
