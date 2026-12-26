"""Java 特征清单的不可变修订和按同一口径计算的双版投影。"""
from __future__ import annotations

import asyncio
from collections import deque
import json
import re
import sqlite3
import time
from typing import Any, Iterable

from ..engine_workbench import WorkspaceIdentity, WorkbenchError
from .compare import MAX_VISITS, Row, digest, encode
from .store import ReviewStore

# 可变清单不参与 R01/R02 的计算。只有匹配方式和展示条件可以修改，不能提交代码。
_BUILTINS = {
    'WRITE': '数据库写', 'READ': '数据库读', 'COND': '条件分支', 'LOCK': '同步锁',
    'PARALLEL': '并行流', 'CONCURRENT': '并发任务', 'QUEUE': '队列', 'CONVERT': '转换',
    'EXTERNAL': '外部调用', 'INNER': '内部类', 'LOW_COMMENT': '低注释',
}
_KINDS = {*_BUILTINS, 'LOOP', 'CALL'}
_ID = re.compile(r'[A-Za-z0-9_-]{1,80}')


def _entry(key: str, title: str, kind: str, **options: Any) -> Row:
    return dict(id=key, name=title, kind=kind, enabled=True, language='java', **options)


DEFAULTS = [*(_entry(k.lower(), v, k) for k, v in _BUILTINS.items()),
            _entry('depth', '最大循环深度', 'LOOP', minimum=1, maximum=0),
            _entry('depth_low', '循环 1–3 层', 'LOOP', minimum=1, maximum=3),
            _entry('depth_four', '四层循环', 'LOOP', minimum=4, maximum=4),
            _entry('depth_high', '循环 ≥ 5 层', 'LOOP', minimum=5, maximum=0)]
INITIAL = digest(['java-feature/2', DEFAULTS])


def _check(value: bool, reason: str = 'catalog_invalid') -> None:
    if not value:
        raise WorkbenchError(reason)


def _definitions(raw: Any) -> list[Row]:
    _check(isinstance(raw, list) and 1 <= len(raw) <= 64 and len(encode(raw)) <= 36_000)
    result: list[Row] = []
    ids: set[str] = set()
    for item in raw:
        _check(isinstance(item, dict))
        key, title, kind = item.get('id'), item.get('name'), item.get('kind')
        _check(isinstance(key, str) and bool(_ID.fullmatch(key)) and key not in ids)
        ids.add(key)
        _check(isinstance(title, str) and 0 < len(title.strip()) <= 60 and title.isprintable())
        _check(isinstance(kind, str) and kind in _KINDS and item.get('language') == 'java')
        _check(type(item.get('enabled')) is bool)
        valid = _entry(key, title.strip(), kind)
        valid['enabled'] = item['enabled']
        if kind == 'CALL':
            target = item.get('target')
            _check(isinstance(target, str) and target.isprintable() and 1 <= len(target) <= 1024
                   and '#' in target and '(' in target and target.endswith(')'))
            valid['target'] = target
        elif kind == 'LOOP':
            low, high = item.get('minimum'), item.get('maximum')
            _check(type(low) is int and type(high) is int and 1 <= low <= 1000
                   and (high == 0 or low <= high <= 1000))
            valid.update(minimum=low, maximum=high)
        _check(set(item) == set(valid))
        result.append(valid)
    return result


def _has_table(db: sqlite3.Connection) -> bool:
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_features'").fetchone())


def _latest(db: sqlite3.Connection) -> str:
    if _has_table(db):
        last = db.execute('SELECT revision FROM review_features ORDER BY seq DESC LIMIT 1').fetchone()
        if last:
            return last[0]
    return INITIAL


def catalog_pin(store: ReviewStore) -> str:
    """首次 reserve 后即可读取，读取不会初始化任何表或生成新版本。"""
    with store._db() as db:
        return _latest(db)


def _read(db: sqlite3.Connection, revision: str) -> list[Row]:
    if revision == INITIAL:
        return [dict(v) for v in DEFAULTS]
    _check(isinstance(revision, str) and _has_table(db), 'catalog_missing')
    item = db.execute('SELECT document FROM review_features WHERE revision=?', (revision,)).fetchone()
    _check(bool(item), 'catalog_missing')
    record = json.loads(item[0])
    _check(digest(record) == revision, 'invalid_evidence')
    return _definitions(record['definitions'])


def _state(db: sqlite3.Connection, fixed: str, selected: str) -> Row:
    history = []
    if _has_table(db):
        history = [dict(number=n, revision=rid, author=owner, time=when, event=event, origin=origin)
                   for n, rid, owner, when, event, origin in db.execute(
                       'SELECT seq,revision,owner,created,event,origin FROM review_features ORDER BY seq DESC LIMIT 100')]
    history.append(dict(number=0, revision=INITIAL, author='', time=0, event='initial', origin=''))
    return dict(fixed=fixed, active=_latest(db), selected=selected, history=history, definitions=_read(db, selected))


def _catalog(store: ReviewStore, owner: str, report: Row, args: Row) -> Row:
    _check(store.owner == owner, 'invalid_request')
    fixed = report.get('catalogRevision') or INITIAL
    op = args.get('op')
    with store._db() as db:
        if op == 'state':
            return _state(db, fixed, args.get('revision') or fixed)
        _check(op in ('publish', 'restore'), 'invalid_request')
        request = args.get('requestId')
        _check(isinstance(request, str) and bool(_ID.fullmatch(request)), 'invalid_request')
        fingerprint = digest(args)
        db.execute('BEGIN IMMEDIATE')
        db.execute('''CREATE TABLE IF NOT EXISTS review_features(
            seq INTEGER PRIMARY KEY,revision TEXT UNIQUE,owner TEXT,created REAL,event TEXT,origin TEXT,
            request TEXT UNIQUE, fingerprint TEXT,document BLOB)''')
        found = db.execute('SELECT revision,fingerprint FROM review_features WHERE request=?', (request,)).fetchone()
        if found:
            _check(found[1] == fingerprint, 'request_conflict')
            return _state(db, fixed, found[0])
        parent = _latest(db)
        _check(args.get('expected') == parent, 'catalog_conflict')
        origin = parent
        if op == 'restore':
            origin = args.get('revision')
            definitions = _read(db, origin)
        else:
            definitions = _definitions(args.get('definitions'))
            # 签名必须可回查到原始快照。保留清单中已经存在但本次消失的签名以便审计。
            valid = {m['id'] for side in ('base','head') for m in report[side]['methods']}
            valid.update(d['target'] for d in _read(db, parent) if d['kind'] == 'CALL')
            _check(all(d['kind'] != 'CALL' or d['target'] in valid for d in definitions))
        now = time.time()
        record = dict(parent=parent, origin=origin, owner=owner, report=report['reviewId'], definitions=definitions,
                      event=op, created=now, request=request)
        revision = digest(record)
        db.execute('''INSERT INTO review_features(revision,owner,created,event,origin,request,fingerprint,document)
                      VALUES (?,?,?,?,?,?,?,?)''',
                   (revision, owner, now, op, origin, request, fingerprint, encode(record)))
        return _state(db, fixed, revision)


def _evidence(method: Row, definition: Row) -> Iterable[Row]:
    kind = definition['kind']
    if kind == 'CALL':
        for call in method['calls']:
            if call['target'] == definition['target']:
                yield {**call, 'value': call['target']}
    elif kind == 'LOOP':
        loops = [f for f in method['features'] if f['kind'] == 'LOOP']
        depth = max((int(f['value']) for f in loops), default=0)
        if definition['minimum'] <= depth and (not definition['maximum'] or depth <= definition['maximum']):
            yield from (f for f in loops if int(f['value']) == depth)
    else:
        yield from (f for f in method['features'] if f['kind'] == kind)


class _Projection:
    def __init__(self, snapshot: Row, definition: Row) -> None:
        self.methods = {m['id']: m for m in snapshot['methods']}
        self.missing = set(snapshot.get('incompleteFiles', []))
        self.incomplete = bool(snapshot.get('inputGaps') or '' in self.missing or
                               snapshot.get('incomplete') and not self.missing)
        self.origins: dict[str, tuple[Row, ...]] = {}
        self.known: dict[str, Row] = {}
        self.visits = 0
        for mid, method in self.methods.items():
            events = []
            for event in _evidence(method, definition):
                hit = dict(method=mid, file=event.get('file',method['file']), line=event['line'],
                           value=event['value'], context=event.get('context',''), anchor=event['anchor'])
                events.append(hit)
                self.known[hit['anchor']] = hit
            if events:
                self.origins[mid] = tuple(events)

    def summarize(self, roots: list[str], *, entry: bool = False, inspect: bool = False) -> Row:
        members = {r for r in roots if r in self.methods and (not entry or self.methods[r].get('entry'))}
        parents: dict[str, str] = {r: '' for r in sorted(members)}
        queue = deque(parents)
        local: list[str] = []
        downstream: list[str] = []
        unknown = self.incomplete or (len(members) != len(roots) and bool(self.missing))
        while queue:
            mid = queue.popleft()
            method = self.methods[mid]
            direct = self.origins.get(mid, ())
            self.visits += 1 + len(method['calls']) + len(direct)
            _check(self.visits <= MAX_VISITS, 'feature_limit')
            unknown = unknown or method['file'] in self.missing or bool(method.get('unknowns'))
            hits = local if mid in members else downstream
            hits.extend(item['anchor'] for item in direct)
            for call in method['calls']:
                target = call['target']
                if target not in parents:
                    parents[target] = mid
                    queue.append(target)
        row = dict(local=len(local), downstream=len(downstream), unknown=unknown, present=bool(members),
                   signature=digest([sorted(local), sorted(downstream)]),
                   values=sorted({self.known[k]['value'] for k in local + downstream})[:6])
        if inspect:
            row['evidence'] = []
            for scope, evidence in [('local', local), ('downstream', downstream)]:
                for key in evidence[:40]:
                    hit = self.known[key]
                    mid, path = hit['method'], []
                    while mid and len(path) < 24:
                        path.append(mid)
                        mid = parents[mid]
                    row['evidence'].append(dict(**hit, scope=scope, path=path[::-1], truncated=bool(mid)))
        return row


def _change(a: Row, b: Row) -> str:
    old = a['local'] + a['downstream']
    new = b['local'] + b['downstream']
    if not old and new and not a['unknown']:
        return 'added'
    if old and not new and not b['unknown']:
        return 'removed'
    if a['unknown'] or b['unknown']:
        return 'unknown'
    if old and new:
        return 'kept' if a['signature'] == b['signature'] else 'changed'
    return 'absent'


def _project(report: Row, args: Row, modules: list[Row]) -> Row:
    definition = _definitions([args.get('definition')])[0]
    _check(definition['enabled'], 'catalog_inactive')
    if any(report[s].get('featureSchema') != 2 or any(
            not v.get('anchor') for m in report[s]['methods'] for v in [*m['features'], *m['calls']])
            for s in ('base', 'head')):
        return {'supported': False, 'reason': '旧分析缺少特征锚点，需重新分析两个版本'}
    sides = {s: _Projection(report[s], definition) for s in ('base','head')}
    if definition['kind'] == 'CALL' and not any(definition['target'] in q.methods for q in sides.values()):
        return {'supported': False, 'reason': '两个版本都没有对应的精确签名，请复核清单目标'}
    selected, status, offset = args.get('method',''), args.get('filter','all'), args.get('offset',0)
    _check(isinstance(selected,str) and (not selected or any(selected in p.methods for p in sides.values())))
    _check(type(offset) is int and 0 <= offset <= 1_000_000)
    _check(status in ('all','added','removed','kept','changed','unknown'))
    counts = dict(added=0, removed=0, kept=0, changed=0, unknown=0)
    hits = {'base': 0, 'head': 0}
    rows: list[Row] = []
    matches = 0

    def pair(roots: list[str], *, entry: bool = False, inspect: bool = False) -> Row:
        result = {s: p.summarize(roots, entry=entry, inspect=inspect) for s,p in sides.items()}
        result['status'] = _change(result['base'],result['head'])
        return result

    for entry in report['entries']:
        key = entry['id']
        row = pair([key],entry=True)
        kind = row['status']
        if kind == 'absent':
            continue
        counts[kind] += 1
        for side in sides:
            hits[side] += int(bool(row[side]['local'] or row[side]['downstream']))
        if status in (kind, 'all'):
            if offset <= matches < offset + 50:
                rows.append(dict(id=key, label=entry['label'], **row))
            matches += 1
    return dict(supported=True, entries=rows, counts=counts, hits=hits, total=matches, offset=offset,
                sources={s: len(p.known) for s, p in sides.items()},
                focus=pair([selected], inspect=True) if selected else None,
                modules=[dict(name=m['name'], **pair(m['members'])) for m in modules if m['members']])


async def feature_action(bridge: Any, store: ReviewStore, identity: WorkspaceIdentity, payload: Row) -> Row:
    _check(identity.ownerId == store.owner, 'invalid_request')
    report = await asyncio.to_thread(store.report, payload['reviewId'])
    if payload.get('op') == 'project':
        from .governance import review_modules
        modules = await asyncio.to_thread(review_modules, store, report)
        return await asyncio.to_thread(_project, report, payload, modules)
    if payload.get('op') in ('publish', 'restore'):
        bridge._java_guard(identity, store.path.stem)
        bridge._window_guard(identity.sessionId)
        bridge._require_session_conversation(identity.sessionId)
        bridge._require_update_work_allowed()
    return await asyncio.to_thread(_catalog, store, identity.ownerId, report, payload)
