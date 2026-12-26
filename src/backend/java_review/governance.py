"""走查治理。每份报告固定基线，一切校准、证据与决定都留在本会话的本地追加日志。"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import threading
import time
from typing import Any

from ..engine_workbench import WorkbenchError, WorkspaceIdentity
from ..loop_control import ID_PATTERN
from ..workspace_search import SearchBudget
from .compare import Row, digest, encode
from .freeze import _Git, freeze
from .store import ReviewStore


# 发布和例外属于本地工作区的显式授权，不从项目文件、AI 响应或 RPC 声明取得。
def _branch() -> str:
    name = os.getenv('AWU_JAVA_REVIEW_MAIN_BRANCH', '').strip()
    return name if re.fullmatch(r'[A-Za-z0-9][\w./-]{0,180}', name) and '..' not in name else ''


def _publisher(owner: str) -> bool:
    allow = os.getenv('AWU_JAVA_REVIEW_PUBLISHERS', '').split(',')
    return bool(owner and _branch() and owner in {x.strip() for x in allow})


def _require(ok: bool, reason: str = 'governance_invalid') -> None:
    if not ok:
        raise WorkbenchError(reason)


def _text(value: Any, maximum: int, optional: bool = False) -> str:
    _require(isinstance(value, str) and len(value) <= maximum and (optional or bool(value.strip())))
    return value.strip()


def _list(value: Any, maximum: int, rows: bool = False) -> list[Any]:
    _require(isinstance(value, list) and len(value) <= maximum)
    if rows:
        _require(all(isinstance(x, dict) for x in value))
    return value


def _initialize(db: sqlite3.Connection) -> None:
    # 避免 executescript 的隐式 COMMIT 破坏事务中的代数校验。
    db.execute("""CREATE TABLE IF NOT EXISTS jr_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, rid TEXT NOT NULL, kind TEXT NOT NULL,
        request TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, author TEXT NOT NULL,
        stamp REAL NOT NULL, body BLOB NOT NULL)""")
    db.execute('CREATE INDEX IF NOT EXISTS jr_review ON jr_events(rid,kind,seq)')
    db.execute('CREATE TABLE IF NOT EXISTS jr_versions(id TEXT PRIMARY KEY, branch TEXT NOT NULL, body BLOB NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS jr_active(branch TEXT PRIMARY KEY, version TEXT NOT NULL, generation INTEGER NOT NULL)')


def _present(db: sqlite3.Connection) -> bool:
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jr_active'").fetchone())


def _active(db: sqlite3.Connection) -> Row:
    branch = _branch()
    row = db.execute('SELECT version,generation FROM jr_active WHERE branch=?', (branch,)).fetchone() if _present(db) else None
    return dict(version=row[0] if row else '', generation=row[1] if row else 0, branch=branch)


def pin_governance(store: ReviewStore) -> Row:
    """在读取源码之前调用。新数据库由首次分析 reserve 创建，历史查看不创建表。"""
    with store._db() as db:
        return _active(db)


def _rules(report: Row) -> str:
    return digest([report.get('engine'), report.get('policy', {}), report.get('catalogRevision')])


def bind_governance(review: Row, pin: Row) -> None:
    """把活动指针冻结到当前比较。后续候选、说明和决策均不覆写该页面。"""
    review['baseline'] = dict(pin)
    # 完整 SHA 和检出位置 HEAD 即使内容相同，也不能复用对方的主干发布资格。
    # 基线由冻结提交和源码摘要唯一标识。HEAD 解析为同一 SHA 时，局部复跑保留校准与行评。
    review['reviewId'] = digest(['bound-review/3', review['reviewId'], pin, _rules(review),
                                 review['head']['ref'], review['head'].get('checkoutRef', '')])


def _version(db: sqlite3.Connection, version: str) -> Row:
    row = db.execute('SELECT body FROM jr_versions WHERE id=?', (version,)).fetchone()
    _require(bool(row), 'invalid_evidence')
    value = json.loads(row[0])
    _require(digest(value) == version, 'invalid_evidence')
    return value


def effective_policy(store: ReviewStore, pin: Row, policy: Row) -> Row:
    """规则只允许从固定版本继承或增加约束。忽略仓库内自行修改的配置。"""
    if not pin['version']:
        return policy
    with store._db() as db:
        baseline = _version(db, pin['version'])
    _require(baseline['parent']['branch'] == pin['branch'], 'invalid_evidence')
    result = {k: sorted(set(baseline['policy'].get(k, [])) | set(policy.get(k, [])))
              for k in ('readOnlyEntries', 'serviceOnlyEntries', 'daoMethods')}
    _require(all(len(v) <= 1000 for v in result.values()), 'graph_limit')
    return result


def review_modules(store: ReviewStore, report: Row) -> list[Row]:
    """特征投影与主线共用本报告的标注；历史报告绝不追随今天的活动基线。"""
    with store._db() as db:
        db.execute('BEGIN')
        if not _present(db):
            return []
        draft = _event(db, report['reviewId'], 'save')
        if draft:
            return draft['data']['modules']
        pin = report.get('baseline', {}).get('version')
        if pin:
            return _project(_version(db, pin), report)[0]['modules']
        return []


def _methods(review: Row, side: str) -> dict[str, Row]:
    return {m['id']: m for m in review[side]['methods']}


def _calibrate(review: Row, data: Any) -> Row:
    _require(isinstance(data, dict))
    known = set(_methods(review, 'base')) | set(_methods(review, 'head'))

    def anchor(value: Any) -> str:
        mid = _text(value, 1024)
        _require(mid in known)
        return mid

    def ids(items: Any, limit: int) -> list[str]:
        return list(dict.fromkeys(anchor(mid) for mid in _list(items, limit)))

    scope = data.get('scope')
    _require(scope in ('all', 'http', 'job', 'role', 'mixed'))
    modules = [dict(name=_text(m.get('name'), 100), members=ids(m.get('members'), 500))
               for m in _list(data.get('modules'), 100, True)]
    _require(len(set(m['name'] for m in modules)) == len(modules) and all(m['members'] for m in modules))
    return dict(scope=scope, primary=ids(data.get('primary'), 200), modules=modules,
                roles=[dict(name=_text(r.get('name'), 100), entry=anchor(r.get('entry')))
                       for r in _list(data.get('roles'), 200, True)],
                boundaries=[dict(entry=anchor(r.get('entry')), note=_text(r.get('note'), 1000))
                            for r in _list(data.get('boundaries'), 200, True)],
                exclusions=[dict(id=anchor(r.get('id')), reason=_text(r.get('reason'), 1000))
                            for r in _list(data.get('exclusions'), 200, True)],
                pending=[_text(v, 50) for v in _list(data.get('pending'), 10)],
                intent=_text(data.get('intent', ''), 4000, True))


def _ids(data: Row) -> set[str]:
    return (set(data['primary']) | {i for m in data['modules'] for i in m['members']} |
            {r['entry'] for k in ('roles', 'boundaries') for r in data[k]} |
            {r['id'] for r in data['exclusions']})


def _anchor(method: Row) -> Row:
    return dict(body=method['bodyHash'], file=method['file'], entry=method.get('entry'),
                entries=method.get('entries', []), incomplete=bool(method.get('unknowns')),
                shape=digest([[c['target'] for c in method['calls']],
                              [[f['kind'], f['value'], f.get('sqlHash')] for f in method['features']]]))


def _basis(snapshot: Row) -> Row:
    profile = snapshot.get('profile', {})
    return dict(commit=snapshot['commit'], source=snapshot['id'], fact=snapshot['factId'],
                tool=digest([profile.get('targetJava'), profile.get('toolDigest'), snapshot.get('jdk')]),
                config=digest([profile.get('configDigest'), profile.get('dependencyDigest')]),
                incomplete=bool(snapshot.get('incomplete')))


def _project(baseline: Row, report: Row) -> tuple[Row, list[str]]:
    # B → L 与 B → H 分开报告。签名、角色或来源失配时停止自动沿用，不能按名字猜测迁移。
    valid = set(baseline['anchors'])
    drift: list[str] = []
    for side, label in [('base', '比较起点'), ('head', '待审版本')]:
        methods = _methods(report, side)
        current = _basis(report[side])
        for key, desc in [('commit', '提交'), ('tool', '提取环境'), ('config', '依赖或配置')]:
            if baseline['basis'][key] != current[key]:
                drift.append(f'基线至{label} · {desc}已变化')
        if baseline['basis']['commit'] == current['commit'] and baseline['basis']['source'] != current['source']:
            drift.append(f'基线至{label} · 同一提交的快照内容或提取配置已变化')
        if current['incomplete'] and not baseline['basis']['incomplete']:
            drift.append(f'{label} · 解析范围缩小')
        by_body: dict[str, list[str]] = {}
        for m in methods.values():
            by_body.setdefault(m['bodyHash'], []).append(m['id'])
        for mid, anchor in baseline['anchors'].items():
            if mid not in methods:
                valid.discard(mid)
                matches = by_body.get(anchor['body'], [])
                choices = '，同体候选 ' + '、'.join(matches[:3]) if matches else ''
                drift.append(f'{label} · 锚点消失 {mid}{choices}')
            else:
                now = _anchor(methods[mid])
                if any(now[k] != anchor[k] for k in ('entry', 'entries', 'file')) or now['incomplete'] and not anchor['incomplete']:
                    valid.discard(mid)
                    drift.append(f'{label} · 入口、文件或绑定变化，等待重新定位 {mid}')
                elif now != anchor:
                    drift.append(f'{label} · 保留原标注，方法行为需复核 {mid}')
    if baseline['policyDigest'] != _rules(report):
        drift.append('与基线的规则或特征清单不同')
    data = baseline['data']
    kept = [{**m, 'members': [mid for mid in m['members'] if mid in valid]} for m in data['modules']]
    draft = dict(data, primary=[mid for mid in data['primary'] if mid in valid],
                 modules=[m for m in kept if m['members']],
                 roles=[r for r in data['roles'] if r['entry'] in valid],
                 boundaries=[r for r in data['boundaries'] if r['entry'] in valid],
                 exclusions=[r for r in data['exclusions'] if r['id'] in valid],
                 intent='')  # 单次变更意图不能自动继承为下一次意图。
    if len(valid) != len(baseline['anchors']):
        # 与五问向导的实际问题一致，复核后可逐步清除。
        draft['pending'] = ['核心入口', '业务模块', '读写边界', '遗漏与意图']
    return draft, drift


def _test_evidence(report: Row, evidence: Any) -> Row:
    """仅接收人工导入的结构化清单。聚合分支不能合成为一次真实链路。"""
    _require(isinstance(evidence, dict) and len(encode(evidence)) <= 49152)
    head = report['head']
    meta = {k: _text(evidence.get(k, ''), 128, True) for k in ('reviewId', 'headCommit', 'headId', 'buildId')}
    wanted = dict(reviewId=report['reviewId'], headCommit=head['commit'], headId=head['id'])
    state = 'matched' if all(meta.values()) else 'unverified'
    if any(meta[k] and meta[k] != v for k, v in wanted.items()):
        state = 'stale'
    result: Row = {'state': state, 'origin': 'manual', 'binding': meta, 'digest': digest(evidence), 'cases': []}
    if state != 'matched':
        return result
    methods = _methods(report, 'head')
    runs: set[str] = set()
    cases = _list(evidence.get('cases'), 128, True)
    _require(bool(cases))
    for case in cases:
        name = _text(case.get('name'), 250)
        outcome = case.get('result')
        _require(outcome in ('passed', 'failed', 'skipped'))
        obj: Row = dict(name=name, result=outcome)
        for field in ('lines', 'branches', 'assertions', 'traces'):
            items = _list(case.get(field, []), 512, True)
            _require(not items or outcome != 'skipped')
            obj[field] = []
            for item in items:
                if field == 'assertions':
                    passed = item.get('passed')
                    _require(type(passed) is bool and (outcome != 'passed' or passed))
                    obj[field].append(dict(name=_text(item.get('name'), 500), passed=passed))
                elif field == 'traces':
                    run = _text(item.get('runId'), 160)
                    path = [_text(mid, 1024) for mid in _list(item.get('path'), 256)]
                    _require(run not in runs and len(path) > 1 and all(mid in methods for mid in path))
                    _require(bool(methods[path[0]].get('entry')))
                    for caller, target in zip(path, path[1:]):
                        _require(any(c['target'] == target for c in methods[caller]['calls']))
                    runs.add(run)
                    obj[field].append(dict(runId=run, path=path))
                else:
                    mid = _text(item.get('method'), 1024)
                    line = item.get('line')
                    _require(mid in methods and type(line) is int and methods[mid]['line'] <= line <= methods[mid]['end'])
                    hit = dict(method=mid, line=line)
                    if field == 'branches':
                        _require(item.get('taken') in ('true', 'false') and any(
                            s['kind'] in ('COND', 'LOOP') and s['line'] == line for s in methods[mid]['steps']))
                        hit['taken'] = item['taken']
                    obj[field].append(hit)
        result['cases'].append(obj)
    return result


def _latest(db: sqlite3.Connection) -> tuple[int, str]:
    # 同一源码的再次显式分析也不能悄悄恢复一次更早的批准。
    for seq, raw in db.execute('SELECT rowid,receipt FROM jobs ORDER BY rowid DESC'):
        receipt = json.loads(raw)
        if receipt.get('state') == 'succeeded':
            return seq, receipt['reviewId']
    return (0, '')


def _event(db: sqlite3.Connection, rid: str, kind: str) -> Row:
    row = db.execute('SELECT seq,author,stamp,body FROM jr_events WHERE rid=? AND kind=? ORDER BY seq DESC LIMIT 1',
                     (rid, kind)).fetchone()
    return dict(seq=row[0], author=row[1], stamp=row[2], **json.loads(row[3])) if row else {}


def _blockers(report: Row) -> list[Row]:
    result = []
    entries = {e['id'] for e in report['entries']}
    # 旧版固定报告只保存了主判定。还原直接调用边界，避免用下游解析缺口误判 R02。
    legacy = [e for e in report['entries'] if 'residualUnknown' not in e and e['rules']['R02'] == 'BLOCK']
    uncertain: set[str] = set()
    if legacy:
        head = report['head']
        methods = _methods(report, 'head')
        missing = set(head.get('incompleteFiles', []))
        unknown = (head.get('inputGaps') or head.get('factMeta', {}).get('incomplete') or '' in missing
                   or head.get('incomplete') and not missing
                   or not set(report.get('policy', {}).get('daoMethods', [])).issubset(methods))
        for item in legacy:
            method = methods.get(item['id'])
            if unknown or not method or method['file'] in missing or method.get('unknowns'):
                uncertain.add(item['id'])
    for rule, key in [('R01', 'readOnlyEntries'), ('R02', 'serviceOnlyEntries')]:
        result.extend(dict(entry=entry, rule=rule, resource='', status='UNKNOWN')
                      for entry in sorted(set(report.get('policy', {}).get(key, [])) - entries))
    for e in report['entries']:
        for rule, targets in [('R01', e.get('addedWrites', [])),
                              ('R02', [c['target'] for c in e.get('addedDaoCalls', [])])]:
            status = e['rules'][rule]
            if status in ('BLOCK', 'UNKNOWN'):
                result.extend(dict(entry=e['id'], rule=rule, resource=t, status=status)
                              for t in sorted(set(targets)) or [''])
            if status == 'BLOCK':
                fallback = e.get('coverageUnknown', True) if rule == 'R01' else e['id'] in uncertain
                if e.get('residualUnknown', {}).get(rule, fallback):
                    result.append(dict(entry=e['id'], rule=rule, resource='', status='UNKNOWN'))
    return result


def _audit(db: sqlite3.Connection, report: Row, offset: int) -> tuple[list[Row], list[Row]]:
    versions = []
    history = []
    if _present(db):
        rows = db.execute("""SELECT seq,kind,author,stamp,body FROM jr_events
                            WHERE rid=? ORDER BY seq DESC LIMIT 31 OFFSET ?""", (report['reviewId'], offset))
        for seq, kind, author, stamp, body in rows:
            event = json.loads(body)
            summary = {k: event[k] for k in ('kind', 'reason', 'overlayId', 'target', 'generation', 'expires',
                                              'evidenceDigest', 'approvalDigest', 'policyDigest') if k in event}
            if kind == 'tests':
                summary['testStatus'] = event['tests']['state']
            history.append(dict(seq=seq, op=kind, author=author, stamp=stamp, **summary))
        rows = db.execute("""SELECT id,body FROM jr_versions WHERE branch=?
                            ORDER BY rowid DESC LIMIT 31 OFFSET ?""", (_branch(), offset))
        for key, body in rows:
            v = json.loads(body)
            versions.append(dict(version=key, author=v['author'], stamp=v['stamp'], report=v['reviewId'],
                                 commit=v['basis']['commit'], parent=v['parent'], scope=v['data']['scope']))
    return history, versions


def _status(db: sqlite3.Connection, report: Row, owner: str, offset: int = 0) -> Row:
    from .features import _latest as catalog_version

    rid = report['reviewId']
    active = _active(db)
    pin = report.get('baseline') or dict(version='', generation=0, branch='')
    baseline = _version(db, pin['version']) if pin['version'] else None
    data, drift = _project(baseline, report) if baseline else (None, [])
    fixed_data = baseline['data'] if baseline else None
    draft: Row = {}
    evidence: Row = {}
    decision: Row = {}
    revision = 0
    if _present(db):
        revision = db.execute('SELECT COALESCE(MAX(seq),0) FROM jr_events WHERE rid=?', (rid,)).fetchone()[0]
        draft = _event(db, rid, 'save')
        evidence = _event(db, rid, 'tests')
        decision = _event(db, rid, 'decision')
    if draft:
        data = draft['data']
    missing = sorted(_ids(data) - set(_methods(report, 'head'))) if data else []
    seq, latest = _latest(db)
    tests = evidence.get('tests', {})
    policy = _rules(report)
    scope = dict(reviewId=rid, source=report['head']['id'], head=report['head']['commit'],
                 baseFacts=report['base']['factId'], headFacts=report['head']['factId'],
                 policyDigest=policy, baseline=pin, overlayId=draft.get('overlayId', ''),
                 testsDigest=tests.get('digest', ''), testsRevision=evidence.get('seq', 0), revision=seq)
    proof = digest(scope)
    now = time.time()
    live: dict[str, Row] = {}
    if _present(db):
        for raw, author in db.execute("SELECT body,author FROM jr_events WHERE rid=? AND kind='exception' ORDER BY seq DESC", (rid,)):
            waiver = json.loads(raw)
            if waiver['evidenceDigest'] == proof and waiver['expires'] > now and _publisher(author):
                live.setdefault(digest(waiver['target']), dict(author=author, **waiver))
    blocked = _blockers(report)
    effective = [b for b in blocked if digest(b) not in live]
    approval = digest([proof, sorted((k, v['expires']) for k, v in live.items())])
    catalog_current = report.get('catalogRevision') == catalog_version(db)
    current = rid == latest and pin == active and catalog_current and bool(report.get('baseline'))
    stale = bool(decision and (decision.get('approvalDigest') != approval or not current
                               or decision.get('kind') == 'approve' and effective))
    history, versions = _audit(db, report, offset)
    matched = tests.get('state') == 'matched'
    cases = tests.get('cases', []) if matched else []
    # 候选来自静态入口变化，绝不充作运行或断言记录。
    suggested = [dict(entry=e['id'], label=e['label'], target=e.get('after', []),
                      checks=e.get('reasons', [])[:4]) for e in report['entries']
                 if e['status'] in ('changed', 'added')][:64]
    counts = {k: sum(len(c[k]) for c in cases) for k in ('lines', 'branches', 'traces', 'assertions')}
    counts['executed'] = sum(c['result'] in ('passed', 'failed') for c in cases)
    counts['failed'] = sum(c['result'] == 'failed' for c in cases)
    return dict(active=active, pinned=pin, revision=revision, data=data, fixedData=fixed_data,
                latest=rid == latest, catalogCurrent=catalog_current, overlayId=scope['overlayId'],
                source='manual' if draft else 'baseline' if baseline else 'none',
                drift=drift, driftCount=len(drift), missing=missing, evidenceDigest=proof, scope=scope,
                approvalDigest=approval, publisher=_publisher(owner), current=current,
                policyDigest=policy, blocking=effective[:128], blockingCount=len(effective),
                exceptions=list(live.values())[:128], decision=decision, decisionStale=stale,
                tests=tests, testCounts=counts, suggestions=suggested, history=history[:30], versions=versions[:30],
                more=len(history) > 30 or len(versions) > 30,
                publishable=bool(_publisher(owner) and draft and current and not missing and not data['pending']
                                 and not effective and report['head']['ref'] == 'HEAD'
                                 and report['head'].get('checkoutRef') == 'refs/heads/' + active['branch']))


def _check_live(identity: WorkspaceIdentity, report: Row, managed: Row | None, publishing: bool) -> None:
    """检查当下版本。不可提交未检出且无权威跟踪来源的 PR，也不从同名工作区猜测主干。"""
    stop = threading.Event()
    head = report['head']
    git = _Git(identity.workingDir, SearchBudget(stop), managed)
    if publishing:
        ref = git.read('rev-parse', '--symbolic-full-name', 'HEAD').strip().decode('utf8')
        _require(head['ref'] == 'HEAD' and head.get('checkoutRef') == ref == 'refs/heads/' + _branch(),
                 'governance_blocked')
    _require(git.resolve('HEAD') == head['commit'], 'governance_stale')
    if head['ref'] == 'WORKTREE':
        _, current = freeze(identity, 'HEAD', 'WORKTREE', stop, managed=managed,
                            include_untracked=bool(head.get('workspace', {}).get('includeUntracked')))
        _require(current['id'] == head['id'], 'governance_stale')
    elif publishing:
        # 按实际主干再次冻结并核对提取环境，不能用未合入的候选代替合入后的分析。
        _, current = freeze(identity, 'HEAD', 'HEAD', stop, managed=managed)
        _require(current['id'] == head['id'], 'governance_stale')
        ref = git.read('rev-parse', '--symbolic-full-name', 'HEAD').strip().decode('utf8')
        _require(ref == 'refs/heads/' + _branch() and git.resolve('HEAD') == head['commit'], 'governance_stale')


def _activate(db: sqlite3.Connection, state: Row, report: Row, payload: Row, owner: str, now: float) -> Row:
    _require(state['publisher'], 'governance_denied')
    active = state['active']
    _require(payload.get('expected') == active and active['branch']
             and type(payload['expected'].get('generation')) is int, 'governance_stale')
    reason = _text(payload.get('reason'), 1000)
    if payload['op'] == 'publish':
        _require(state['publishable'], 'governance_blocked')
        _require(not state['drift'] or payload.get('confirmedDrift') is True, 'governance_blocked')
        methods = _methods(report, 'head')
        anchors = {mid: _anchor(methods[mid]) for mid in _ids(state['data'])}
        value = dict(author=owner, stamp=now, reviewId=report['reviewId'], parent=active,
                     basis=_basis(report['head']), data=state['data'], anchors=anchors,
                     policyDigest=state['policyDigest'], policy=report.get('policy', {}),
                     catalogRevision=report.get('catalogRevision'), evidenceDigest=state['evidenceDigest'])
        target = digest(value)
        db.execute('INSERT INTO jr_versions VALUES(?,?,?)', (target, active['branch'], encode(value)))
    else:
        target = _text(payload.get('version'), 64)
        _require(target != active['version'])
        version = _version(db, target)
        _require(version['parent']['branch'] == active['branch'])
    db.execute('INSERT OR IGNORE INTO jr_active VALUES(?,?,0)', (active['branch'], ''))
    updated = db.execute("""UPDATE jr_active SET version=?,generation=generation+1
                         WHERE branch=? AND version=? AND generation=?""",
                         (target, active['branch'], active['version'], active['generation']))
    _require(updated.rowcount == 1, 'governance_stale')
    return dict(target=target, generation=active['generation'] + 1, reason=reason, previous=active)


def _write(db: sqlite3.Connection, state: Row, report: Row, payload: Row, owner: str) -> None:
    op = payload['op']
    now = time.time()
    _require(type(payload.get('revision')) is int and payload['revision'] == state['revision'], 'governance_stale')
    event: Row = dict(policyDigest=state['policyDigest'], evidenceDigest=state['evidenceDigest'],
                      approvalDigest=state['approvalDigest'], binding=state['scope'])
    if op == 'save':
        data = _calibrate(report, payload.get('data'))
        event.update(data=data, overlayId=digest([report['reviewId'], data, owner, state['revision']]))
    elif op == 'tests':
        event.update(tests=_test_evidence(report, payload.get('data')))
    else:
        _require(payload.get('evidenceDigest') == state['evidenceDigest'], 'governance_stale')
        if op == 'decision':
            kind = payload.get('kind')
            _require(kind in ('approve', 'changes', 'comment'))
            if kind == 'approve':
                _require(payload.get('approvalDigest') == state['approvalDigest'] and state['current'], 'governance_stale')
                _require(not state['blockingCount'], 'governance_blocked')
            event.update(kind=kind, reason=_text(payload.get('reason'), 2000))
        elif op == 'exception':
            _require(state['publisher'], 'governance_denied')
            _require(state['current'], 'governance_stale')
            target = payload.get('target')
            _require(isinstance(target, dict) and target in state['blocking']
                     and target['status'] == 'BLOCK' and bool(target['resource']))
            expires = payload.get('expires')
            _require(type(expires) is int and now < expires < 253402300800)
            event.update(target=target, expires=expires, reason=_text(payload.get('reason'), 1000))
        elif op in ('publish', 'rollback'):
            event.update(_activate(db, state, report, payload, owner, now))
        else:
            raise WorkbenchError('invalid_request')
    db.execute('INSERT INTO jr_events(rid,kind,request,fingerprint,author,stamp,body) VALUES(?,?,?,?,?,?,?)',
               (report['reviewId'], op, payload['requestId'], digest(payload), owner, now, encode(event)))


def _repeat(db: sqlite3.Connection, payload: Row) -> bool:
    if not _present(db):
        return False
    previous = db.execute('SELECT fingerprint FROM jr_events WHERE request=?', (payload['requestId'],)).fetchone()
    if previous:
        _require(previous[0] == digest(payload), 'request_conflict')
    return bool(previous)


def _apply(store: ReviewStore, report: Row, payload: Row) -> Row:
    with store._db() as db:
        db.execute('BEGIN IMMEDIATE')
        _initialize(db)
        status = _status(db, report, store.owner)
        if _repeat(db, payload):
            return status
        _write(db, status, report, payload, store.owner)
        return _status(db, report, store.owner)


def _read(store: ReviewStore, report: Row, payload: Row) -> Row | None:
    with store._db() as db:
        db.execute('BEGIN')
        if payload.get('op') != 'get' and not _repeat(db, payload):
            return None
        offset = payload.get('offset', 0)
        _require(type(offset) is int and 0 <= offset <= 2 ** 31)
        result = _status(db, report, store.owner, offset)
        if 'seq' in payload:
            seq = payload['seq']
            _require(type(seq) is int and 0 < seq < 2**63 and _present(db))
            row = db.execute('SELECT body FROM jr_events WHERE rid=? AND seq=?', (report['reviewId'], seq)).fetchone()
            _require(bool(row), 'review_not_found')
            result['inspection'] = json.loads(row[0])
        return result


async def governance_action(bridge: Any, store: ReviewStore, identity: WorkspaceIdentity, payload: Row) -> Row:
    """沿用宿主的身份、工作区、窗口租约和会话生命周期守卫。"""
    op = payload.get('op')
    _require(op in ('get', 'save', 'decision', 'tests', 'publish', 'rollback', 'exception'), 'invalid_request')
    if op != 'get':
        request = payload.get('requestId')
        _require(isinstance(request, str) and bool(ID_PATTERN.fullmatch(request)), 'invalid_request')
    bridge._require_session_access(identity.sessionId)
    _require(store.owner == identity.ownerId == bridge._session_owner_id(identity.sessionId), 'governance_denied')
    report = await asyncio.to_thread(store.report, payload['reviewId'])
    prior = await asyncio.to_thread(_read, store, report, payload)
    if prior is not None:
        # 历史查看不读盘。仅在人工核对版本时回查当前 HEAD 或工作区，写入前仍会独立复核。
        if op == 'get' and payload.get('verifyHead') is True:
            authority = bridge._task_git_authority(identity.sessionId)
            try:
                await asyncio.to_thread(_check_live, identity, report, authority, False)
                prior['liveHead'] = 'matched'
            except WorkbenchError as exc:
                prior['liveHead'] = 'stale' if exc.reason == 'governance_stale' else 'unverified'
                prior.update(current=False, publishable=False, decisionStale=bool(prior['decision']))
        return prior
    bridge._window_guard(identity.sessionId)
    if op in ('publish', 'rollback', 'exception'):
        _require(_publisher(store.owner), 'governance_denied')
    if op in ('publish', 'exception') or op == 'decision' and payload.get('kind') == 'approve':
        authority = bridge._task_git_authority(identity.sessionId)
        await asyncio.to_thread(_check_live, identity, report, authority, op == 'publish')
    bridge._java_guard(identity, store.path.stem)
    bridge._require_session_access(identity.sessionId)
    bridge._require_session_conversation(identity.sessionId)
    bridge._window_guard(identity.sessionId)
    bridge._require_update_work_allowed()
    return await asyncio.to_thread(_apply, store, report, payload)
