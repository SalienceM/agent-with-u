"""走查历史使用临时 Git 仓库、临时会话库和人工构造的静态证据。"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from src.backend.engine_workbench import WorkbenchError, WorkspaceIdentity
from src.backend.java_review.compare import Row, compare
from src.backend.java_review.features import catalog_pin, feature_action, DEFAULTS
from src.backend.java_review.freeze import freeze
from src.backend.java_review.governance import (
    _blockers, bind_governance, effective_policy, governance_action, pin_governance, review_modules,
)
from src.backend.java_review.store import ReviewStore

GET = 'Api#get()'
SAVE = 'Dao#save()'
DATA = dict(scope='http', primary=[GET], modules=[dict(name='查询', members=[GET, SAVE])],
            roles=[dict(name='运营', entry=GET)], boundaries=[dict(entry=GET, note='只读')],
            pending=[], exclusions=[], intent='只改查询')


def _method(mid: str, entry: bool = False) -> Row:
    return dict(id=mid, name=mid, owner='test', file='Api.java', line=1, end=1,
                entry='GET /api' if entry else '', bodyHash=mid, calls=[],
                steps=[dict(kind='COND', line=1, label='判断')] if entry else [],
                features=[] if entry else [dict(kind='WRITE', line=1, value='cache')])


@unittest.skipUnless(shutil.which('git'), 'requires Git')
class JavaReviewGovernanceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(self.root / 'data'),
                                     'AWU_JAVA_REVIEW_MAIN_BRANCH': 'main',
                                     'AWU_JAVA_REVIEW_PUBLISHERS': 'maintainer'})
        env.start()
        self.addCleanup(env.stop)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        (self.repo / 'Api.java').write_bytes(b'class Api {}')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.identity = WorkspaceIdentity('maintainer', 'test', 'review', str(self.repo), 'r1')
        self.bridge = Mock()
        self.bridge._session_owner_id.return_value = self.identity.ownerId
        self.bridge._task_git_authority.return_value = None
        self.store = ReviewStore('0' * 64, self.identity.ownerId, self.identity.sessionId)
        self.request = 0

    def git(self, *args: str) -> str:
        return subprocess.run(['git', '-C', str(self.repo), '-c', 'user.name=Fixture',
                               '-c', 'user.email=test@example.invalid', *args], check=True, capture_output=True,
                              env={**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull},
                              timeout=10).stdout.decode().strip()

    async def analyze(self, *, head: str = 'HEAD', write: bool = False, renamed: bool = False, gap: str = '',
                      policy: Row | None = None) -> Row:
        self.request += 1
        request = f'analysis-{self.request}'
        self.store.reserve(request, request)
        pin = pin_governance(self.store)
        current = effective_policy(self.store, pin, policy or {})
        stop = threading.Event()
        base, right = await asyncio.to_thread(freeze, self.identity, 'HEAD', head, stop)
        old = dict(methods=[_method(GET, True), _method(SAVE)])
        new = deepcopy(old)
        if write:
            new['methods'][0]['calls'].append(dict(target=SAVE, line=1))
        if gap:
            next(m for m in new['methods'] if m['id'] == gap)['unknowns'] = ['unresolved call']
        if renamed:
            new['methods'] = [dict(_method(GET, True), id='A#get()'), dict(_method(GET, True), id='B#get()'), _method(SAVE)]
        report = compare(base, right, old, new, stop, current)
        report['catalogRevision'] = catalog_pin(self.store)
        bind_governance(report, pin)
        self.store.publish(report, base, right, request, stop)
        return report

    async def call(self, report: Row, op: str = 'get', state: Row | None = None, **params: object) -> Row:
        self.request += 1
        payload = dict(op=op, reviewId=report['reviewId'])
        if state:
            payload.update(requestId=f'op-{self.request}', revision=state['revision'], evidenceDigest=state['evidenceDigest'],
                           approvalDigest=state['approvalDigest'])
        payload.update(params)
        return await governance_action(self.bridge, self.store, self.identity, payload)

    async def publish(self, report: Row, **kwargs: object) -> Row:
        state = await self.call(report, 'save', await self.call(report), data=dict(DATA, **kwargs))
        return await self.call(report, 'publish', state, expected=state['active'], confirmedDrift=True, reason='人工已复核')

    async def test_calibration_concurrent_revision_owner_bound_idempotent_audit(self) -> None:
        report = await self.analyze()
        state = await self.call(report)
        self.assertEqual(state['source'], 'none')
        outcomes = await asyncio.gather(*[self.call(report, 'save', state, data=DATA, requestId=req)
                                          for req in ('one', 'two')], return_exceptions=True)
        self.assertEqual(sum(isinstance(o, WorkbenchError) for o in outcomes), 1)
        accepted = 'two' if isinstance(outcomes[0], WorkbenchError) else 'one'
        saved = await self.call(report, 'save', state, data=DATA, requestId=accepted)
        self.assertEqual(saved['source'], 'manual')
        self.assertEqual(saved['revision'], 1)
        self.assertEqual(saved['active']['version'], '')
        self.assertEqual(review_modules(self.store, report), DATA['modules'])
        self.assertEqual((await self.call(report, seq=1))['inspection']['data'], DATA)
        with self.assertRaisesRegex(WorkbenchError, 'request_conflict'):
            await self.call(report, 'save', state, data=dict(DATA, primary=[]), requestId=accepted)
        with self.assertRaisesRegex(WorkbenchError, 'governance_invalid'):
            await self.call(report, 'save', saved, data=dict(DATA, primary=['missing']))
        with patch.dict(os.environ, AWU_JAVA_REVIEW_PUBLISHERS='other'):
            with self.assertRaisesRegex(WorkbenchError, 'governance_denied'):
                await self.call(report, 'publish', saved, expected=state['active'], reason='不允许')
        self.bridge._session_owner_id.return_value = 'other'
        with self.assertRaisesRegex(WorkbenchError, 'governance_denied'):
            await self.call(report)

    async def test_pinned_replay_aba_late_writer_and_governed_rules(self) -> None:
        first = await self.analyze(policy=dict(readOnlyEntries=[GET]))
        a = (await self.publish(first))['active']
        self.assertEqual(a['generation'], 1)
        second = await self.analyze()
        self.assertEqual(second['policy']['readOnlyEntries'], [GET])
        fixed = await self.call(second)
        self.assertEqual(fixed['source'], 'baseline')
        self.assertEqual(fixed['data']['intent'], '')
        self.assertEqual(fixed['pinned'], a)
        b = await self.publish(second, modules=[dict(name='读取', members=[GET])])
        self.assertEqual(b['active']['generation'], 2)
        self.assertNotEqual(a['version'], b['active']['version'])
        back = await self.call(second, 'rollback', b, expected=b['active'], version=a['version'], reason='恢复查询主线')
        self.assertEqual(back['active'], dict(a, generation=3))
        with self.assertRaisesRegex(WorkbenchError, 'governance_stale'):
            await self.call(second, 'publish', back, expected=a, reason='迟到')
        self.assertEqual((await self.call(second))['fixedData'], DATA)
        self.assertEqual((await self.call(first))['pinned']['version'], '')
        latest = await self.analyze(write=True)
        self.assertEqual((await self.call(latest))['blocking'][0]['rule'], 'R01')
        self.assertEqual(review_modules(self.store, latest), DATA['modules'])

    async def test_ambiguous_renamed_anchors_remain_pending(self) -> None:
        await self.publish(await self.analyze())
        state = await self.call(await self.analyze(renamed=True))
        self.assertEqual(state['fixedData']['primary'], [GET])
        self.assertEqual(state['data']['primary'], [])
        self.assertTrue(state['data']['pending'])
        self.assertTrue(any('A#get()' in row and 'B#get()' in row for row in state['drift']))
        self.assertFalse(state['publishable'])

    async def test_branch_boundary_and_explicit_post_merge_head(self) -> None:
        await asyncio.to_thread(self.git, 'checkout', '-qb', 'feature')
        await asyncio.to_thread(self.git, 'commit', '--allow-empty', '-qm', 'change')
        tip = await asyncio.to_thread(self.git, 'rev-parse', 'HEAD')
        pr = await self.analyze(head=tip)
        with self.assertRaisesRegex(WorkbenchError, 'governance_blocked'):
            await self.publish(pr)
        branch = await self.analyze()
        with self.assertRaisesRegex(WorkbenchError, 'governance_blocked'):
            await self.publish(branch)
        await asyncio.to_thread(self.git, 'checkout', '-q', 'main')
        await asyncio.to_thread(self.git, 'merge', '--ff-only', 'feature')
        with self.assertRaisesRegex(WorkbenchError, 'governance_blocked'):
            await self.publish(branch)
        after = await self.analyze()
        self.assertNotEqual(after['reviewId'], branch['reviewId'])
        self.assertNotEqual(after['reviewId'], pr['reviewId'])
        self.assertEqual((await self.publish(after))['active']['generation'], 1)

    async def test_scoped_waiver_expires_and_new_evidence_invalidates_approval(self) -> None:
        report = await self.analyze(write=True, policy=dict(readOnlyEntries=[GET]))
        state = await self.call(report)
        self.assertEqual(state['blockingCount'], 1)
        with self.assertRaisesRegex(WorkbenchError, 'governance_blocked'):
            await self.call(report, 'decision', state, reason='不允许', kind='approve')
        comment = await self.call(report, 'decision', state, reason='请补测', kind='changes')
        expires = int(time.time()) + 200
        target = state['blocking'][0]
        with self.assertRaisesRegex(WorkbenchError, 'governance_invalid'):
            await self.call(report, 'exception', comment, reason='范围不符', target=dict(target, resource='other'), expires=expires)
        valid = await self.call(report, 'exception', comment, reason='允许回填', target=target, expires=expires)
        self.assertEqual(valid['blockingCount'], 0)
        approved = await self.call(report, 'decision', valid, reason='仅限缓存', kind='approve')
        self.assertFalse(approved['decisionStale'])
        with patch('src.backend.java_review.governance.time.time', return_value=expires + 1):
            expired = await self.call(report)
            self.assertTrue(expired['decisionStale'])
            self.assertEqual(expired['blockingCount'], 1)
        edited = await self.call(report, 'save', approved, data=DATA)
        self.assertTrue(edited['decisionStale'])
        self.assertEqual(edited['blockingCount'], 1)

    async def test_waiving_known_targets_does_not_clear_independent_unknowns(self) -> None:
        for gap, missing in [(GET, False), (SAVE, True)]:
            with self.subTest(gap=gap, missing=missing):
                daos = [SAVE, 'Other#save()'] if missing else [SAVE]
                report = await self.analyze(write=True, gap=gap, policy=dict(
                    readOnlyEntries=[GET], serviceOnlyEntries=[GET], daoMethods=daos))
                state = await self.call(report)
                self.assertEqual(report['entries'][0]['residualUnknown'], dict(R01=True, R02=True))
                old = deepcopy(report)
                del old['entries'][0]['residualUnknown']
                self.assertEqual(_blockers(old), state['blocking'])
                self.assertEqual(state['blockingCount'], 4)
                for target in state['blocking']:
                    if target['status'] == 'BLOCK':
                        state = await self.call(report, 'exception', state, target=target,
                                                reason='仅放行当前目标', expires=int(time.time()) + 300)
                self.assertEqual(state['blocking'], [dict(entry=GET, rule=rule, resource='', status='UNKNOWN')
                                                     for rule in ('R01', 'R02')])
                with self.assertRaisesRegex(WorkbenchError, 'governance_invalid'):
                    await self.call(report, 'exception', state, reason='不可放行未知项', target=state['blocking'][0],
                                    expires=int(time.time()) + 300)
                with self.assertRaisesRegex(WorkbenchError, 'governance_blocked'):
                    await self.call(report, 'decision', state, kind='approve', reason='仍需补充证据')

    async def test_dao_internals_do_not_change_direct_call_rule_after_waiver(self) -> None:
        report = await self.analyze(write=True, gap=SAVE, policy=dict(serviceOnlyEntries=[GET], daoMethods=[SAVE]))
        state = await self.call(report)
        self.assertTrue(report['entries'][0]['coverageUnknown'])
        self.assertEqual(state['blockingCount'], 1)
        old = deepcopy(report)
        del old['entries'][0]['residualUnknown']
        self.assertEqual(_blockers(old), state['blocking'])
        waived = await self.call(report, 'exception', state, reason='仅限这处直连', target=state['blocking'][0],
                                 expires=int(time.time()) + 300)
        self.assertEqual(waived['blockingCount'], 0)

    async def test_new_head_worktree_and_new_analysis_disable_approval(self) -> None:
        report = await self.analyze(head='WORKTREE')
        state = await self.call(report)
        ok = await self.call(report, 'decision', state, reason='当前快照', kind='approve')
        (self.repo / 'Api.java').write_bytes(b'class Api {int changed;}')
        checked = await self.call(report, verifyHead=True)
        self.assertEqual(checked['liveHead'], 'stale')
        self.assertTrue(checked['decisionStale'])
        with self.assertRaisesRegex(WorkbenchError, 'governance_stale'):
            await self.call(report, 'decision', ok, reason='旧快照', kind='approve')
        await asyncio.to_thread(self.git, 'commit', '-qam', 'changed')
        await self.analyze()
        old = await self.call(report)
        self.assertFalse(old['current'])
        self.assertTrue(old['decisionStale'])
        self.assertEqual(old['decision']['reason'], '当前快照')

    async def test_catalog_update_and_rule_drift_protect_prior_approval(self) -> None:
        report = await self.analyze()
        state = await self.call(report)
        approved = await self.call(report, 'decision', state, reason='旧规则', kind='approve')
        await feature_action(self.bridge, self.store, self.identity,
                             dict(op='publish', reviewId=report['reviewId'], expected=report['catalogRevision'],
                                  requestId='publish-catalog', definitions=DEFAULTS))
        changed = await self.call(report)
        self.assertFalse(changed['catalogCurrent'])
        self.assertTrue(changed['decisionStale'])
        with self.assertRaisesRegex(WorkbenchError, 'governance_stale'):
            await self.call(report, 'decision', approved, reason='旧版本', kind='approve')
        next_report = await self.analyze(policy=dict(readOnlyEntries=['Missing']))
        self.assertEqual((await self.call(next_report))['blocking'][0]['status'], 'UNKNOWN')

    async def test_build_identity_aggregate_branches_distinct_traces_and_assertions(self) -> None:
        report = await self.analyze(write=True)
        initial = await self.call(report)
        self.assertEqual(initial['tests'], {})
        self.assertEqual(initial['suggestions'][0]['entry'], GET)
        case = dict(name='缓存', result='passed', lines=[dict(method=GET, line=1)],
                    branches=[dict(method=GET, line=1, taken='true')])
        data = dict(reviewId=report['reviewId'], headCommit=report['head']['commit'], headId=report['head']['id'],
                    buildId='build-1', cases=[case])
        stale = await self.call(report, 'tests', initial, data=dict(data, headCommit='old'))
        self.assertEqual(stale['tests']['state'], 'stale')
        self.assertEqual(stale['testCounts']['executed'], 0)
        missing = await self.call(report, 'tests', stale, data=dict(data, buildId=''))
        self.assertEqual(missing['tests']['state'], 'unverified')
        aggregate = await self.call(report, 'tests', missing, data=data)
        self.assertEqual(aggregate['testCounts']['branches'], 1)
        self.assertEqual(aggregate['testCounts']['traces'], 0)
        self.assertEqual(aggregate['testCounts']['assertions'], 0)
        case.update(traces=[dict(runId='one', path=[GET, GET])])
        with self.assertRaisesRegex(WorkbenchError, 'governance_invalid'):
            await self.call(report, 'tests', aggregate, data=data)
        case.update(traces=[dict(runId='one', path=[GET, SAVE])], assertions=[dict(name='写入正确', passed=True)])
        complete = await self.call(report, 'tests', aggregate, data=data)
        self.assertEqual(complete['tests']['state'], 'matched')
        self.assertEqual(complete['testCounts']['traces'], 1)
        self.assertEqual(complete['testCounts']['assertions'], 1)
        self.assertEqual((await self.call(report, seq=aggregate['revision']))['inspection']['tests']['cases'][0]['traces'], [])
        self.assertEqual(self.store.report(report['reviewId']), report)
