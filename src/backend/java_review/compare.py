"""逐侧计算可达性。折叠与证据链长度不改变影响范围。"""
from __future__ import annotations

from collections import Counter, defaultdict, deque
from hashlib import sha256
import json
import threading
from typing import Any, Iterable

from ..engine_workbench import WorkbenchError
from .incremental import reuse_entries
from .mapping import line_gaps, moves

Row = dict[str, Any]
ENGINE = 'java-review/4'
MAX_VISITS = 4_000_000


def encode(data: Any) -> bytes:
    return json.dumps(data, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
                      allow_nan=False).encode('utf-8')


def digest(data: Any) -> str:
    return sha256(encode(data)).hexdigest()


def _require(ok: bool) -> None:
    if not ok:
        raise WorkbenchError('invalid_evidence')


def _signature(method: Row) -> tuple:
    # 行号、格式及文件位置只用于定位。保留重复调用、先后次序与控制环境。
    return (method['bodyHash'], method.get('entry'), method.get('entries'),
            [(c['target'], c.get('kind'), c.get('context')) for c in method['calls']],
            [(f['kind'], f['value'], f.get('sqlHash'), f.get('context')) for f in method['features']])


class Side:
    def __init__(self, snapshot: Row, facts: Row) -> None:
        self.snapshot = snapshot
        self.facts = facts
        self.nodes: dict[str, Row] = {}
        self.forward: dict[str, list[str]] = {}
        self.reverse: dict[str, set[str]] = defaultdict(set)
        self.changed_edges: dict[str, set[str]] = defaultdict(set)
        self.entries: dict[str, str] = {}
        self.files: dict[str, str] = {}
        self.visits = 0
        lines: dict[str, int] = {}
        for path, data in snapshot['files'].items():
            self.files[path] = sha256(data).hexdigest()
            if 'manifest' in snapshot:
                _require(snapshot['manifest'].get(path, {}).get('sha256') == self.files[path])
        if 'sourceHashes' in facts:
            _require(facts['sourceHashes'] == self.files)

        def locate(path: str, item: Row) -> None:
            _require(path in self.files)
            if path not in lines:
                raw = snapshot['files'][path]
                lines[path] = raw.replace(b'\r\n', b'\n').replace(b'\r', b'\n').count(b'\n') + int(
                    bool(raw) and not raw.endswith((b'\r', b'\n')))
            start = item.get('line')
            end = item.get('end', start)
            _require(type(start) is int and type(end) is int and 1 <= start <= end <= lines[path])

        for m in facts['methods']:
            mid = m['id']
            _require(bool(mid) and mid not in self.nodes and bool(m['bodyHash']))
            locate(m['file'], m)
            for item in [*m['calls'], *m['steps'], *m['features']]:
                locate(item.get('file') or m['file'], item)
                if item.get('file', m['file']) == m['file']:
                    _require(m['line'] <= item['line'] <= item.get('end', item['line']) <= m['end'])
            self.nodes[mid] = m
            if m.get('entry'):
                self.entries[mid] = ' · '.join(dict.fromkeys(m.get('entries') or [m['entry']]))
        for mid, method in self.nodes.items():
            self.forward[mid] = [call['target'] for call in method['calls']]
            for target in self.forward[mid]:
                _require(target in self.nodes)
                self.reverse[target].add(mid)
        self.missing = set(facts.get('incompleteFiles', ()))
        self.global_gap = bool(snapshot.get('gaps') or facts.get('incomplete') or '' in self.missing)
        self.incomplete = self.global_gap or bool(self.missing)
        self.fact_id = digest([snapshot['id'], self.files, facts])

    def gap(self, mid: str) -> bool:
        """局部解析退化不应波及其他可独立核对的调用者。"""
        if mid not in self.nodes:
            return self.incomplete
        method = self.nodes[mid]
        return self.global_gap or method['file'] in self.missing or bool(method.get('unknowns'))

    def reachable(self, cancelled: threading.Event) -> set[str]:
        # 即便某条入口的证据展开被截断，未关联清单也仅使用原始全图计算。
        visited = set(self.entries)
        queue = deque(visited)
        while queue:
            if cancelled.is_set():
                raise WorkbenchError('cancelled')
            for target in self.forward[queue.popleft()]:
                if target not in visited:
                    visited.add(target)
                    queue.append(target)
        return visited

    def export(self) -> Row:
        return {key: self.snapshot[key] for key in ('id', 'ref', 'commit')} | {
            'factId': self.fact_id, 'methods': list(self.nodes.values()),
            'factMeta': {k: v for k, v in self.facts.items()
                         if k not in ('sourceHashes', 'methods', 'diagnostics', 'incompleteFiles')},
            'featureSchema': self.facts.get('featureSchema', 0),
            'diagnostics': self.facts.get('diagnostics', []), 'incomplete': self.incomplete,
            'jdk': self.facts.get('jdk', ''), 'profile': self.snapshot.get('profile', {}),
            'targetCommit': self.snapshot.get('targetCommit'), 'incompleteFiles': sorted(self.missing),
            'inputGaps': self.snapshot.get('gaps', []),
            'checkoutRef': self.snapshot.get('checkoutRef', ''),
            'workspace': {k: self.snapshot[k] for k in ('includeUntracked', 'untracked', 'staged', 'unstaged', 'deleted')
                          if k in self.snapshot}}

    def affected(self, seeds: set[str]) -> set[str]:
        visited = seeds.intersection(self.nodes)
        queue = deque(visited)
        while queue:
            for caller in self.reverse.get(queue.popleft(), ()):
                if caller not in visited:
                    visited.add(caller)
                    queue.append(caller)
        return visited.intersection(self.entries)

    def project(self, entry: str, changes: set[str], cancelled: threading.Event) -> Row:
        # 同一方法最多扩展两次。未经过变更的短路径不能遮住稍后汇入的变更旁路。
        State = tuple[str, bool]
        parent: dict[State, State | None] = {}
        queue: deque[State] = deque()
        if entry in self.entries:
            start = (entry, entry in changes and entry not in self.changed_edges)
            queue.append(start)
            parent[start] = None
        hits: dict[str, set[str]] = defaultdict(set)
        flags: set[str] = set()
        unknown = self.global_gap or entry not in self.entries and self.incomplete
        changed: dict[str, State] = {}
        depth = 0
        resource: State | None = None
        witnesses: dict[str, State] = {}
        truncated = ''
        while queue:
            state = queue.popleft()
            mid, via_change = state
            if cancelled.is_set():
                raise WorkbenchError('cancelled')
            # 对所有入口共享访问预算，截断时保留已知证据和具体边界。
            method = self.nodes[mid]
            self.visits += 1 + len(self.forward[mid]) + len(method['features'])
            if self.visits > MAX_VISITS:
                truncated = mid
                break
            if mid in changes:
                changed.setdefault(mid, state)
            unknown = unknown or self.gap(mid)
            for f in method['features']:
                kind, value = f['kind'], str(f['value'])
                if kind == 'LOOP':
                    depth = max(depth, int(value))
                else:
                    flags.add(kind)
                if kind in ('READ', 'WRITE'):
                    if via_change and not resource:
                        resource = state
                    hits[kind].add(value)
                    if kind == 'WRITE':
                        witnesses.setdefault(value, state)
            for target in self.forward[mid]:
                focused = (via_change or target in self.changed_edges.get(mid, ())
                           or target in changes and target not in self.changed_edges)
                child = (target, focused)
                if child not in parent:
                    parent[child] = state
                    queue.append(child)
        if depth:
            flags.add(f'LOOP:{depth}')

        def chain(node: State | None) -> list[str]:
            path = []
            while node is not None:
                path.append(node[0])
                node = parent[node]
            return path[::-1]

        return {'reads': sorted(hits['READ']), 'writes': sorted(hits['WRITE']),
                'features': sorted(flags), 'changes': list(changed),
                'chain': chain(resource or next(iter(changed.values()), None)),
                'writePaths': witnesses, 'path': chain, 'unknown': unknown or bool(truncated),
                'truncated': truncated}


def _call(caller: str, call: Row, side: str) -> Row:
    return {'caller': caller, 'target': call['target'], 'line': call['line'], 'side': side}


def _surplus(calls: list[Row], opposite: list[Row]) -> Iterable[Row]:
    # 先配对同一控制环境中的同型调用，再按静态目标抵销剩余次数。
    # 只有行号平移、条件修改时不虚构移除和新增，条件变化由方法签名另行判定。
    def key(c: Row) -> tuple:
        return c['target'], c.get('kind'), c.get('context')

    matches = Counter(map(key, opposite))
    remaining = []
    for call in calls:
        identity = key(call)
        if matches[identity]:
            matches[identity] -= 1
        else:
            remaining.append(call)
    unmatched: Counter[str] = Counter()
    for (target, _, _), count in matches.items():
        unmatched[target] += count
    for call in remaining:
        if unmatched[call['target']]:
            unmatched[call['target']] -= 1
        else:
            yield call


def _call_diff(before: Side, after: Side, cancelled: threading.Event) -> dict[str, list[Row]]:
    output: dict[str, list[Row]] = {'added': [], 'removed': [], 'unknown': []}
    for side, other, name, change in [(before, after, 'base', 'removed'), (after, before, 'head', 'added')]:
        for mid in sorted(side.nodes):
            if cancelled.is_set():
                raise WorkbenchError('cancelled')
            calls = side.nodes[mid]['calls']
            if not calls:
                continue
            for call in _surplus(calls, other.nodes.get(mid, {}).get('calls', [])):
                target = call['target']
                missing = (target not in other.nodes and side.nodes[target]['file'] in other.missing)
                category = 'unknown' if missing or other.gap(mid) else change
                output[category].append(_call(mid, call, name))
                if category != 'unknown':
                    side.changed_edges[mid].add(target)
    return output


def _rules(entry: str, old: Row, new: Row, before: Side, after: Side, policy: Row) -> Row:
    # R01 比较可达写资源，R02 只比较入口的直接目标。下游缺口不能否定可定位的直连。
    results = {'R01': 'NOT_CONFIGURED', 'R02': 'NOT_CONFIGURED', 'R03': 'UNKNOWN'}
    # 已确认的违规优先展示。单个目标获得例外后，其他未解析部分仍需独立复核。
    residual = {'R01': False, 'R02': False}
    reasons = {'R01': '未指定此入口为只读', 'R02': '未指定此入口必须经过服务层',
               'R03': '没有与本次构建关联的测试证据'}
    added_writes = [] if old['unknown'] else _diff(new['writes'], old['writes'])
    existing_writes = sorted(set(new['writes']).intersection(old['writes']))
    if entry in policy.get('readOnlyEntries', []):
        if entry not in after.entries:
            results['R01'], reasons['R01'] = 'UNKNOWN', '待审侧未确认该入口'
        elif old['unknown']:
            results['R01'], reasons['R01'] = 'UNKNOWN', '基线证据不完整，无法排除已有写入'
        elif added_writes:
            results['R01'], reasons['R01'] = 'BLOCK', '新增可达写入 · ' + '、'.join(added_writes[:4])
            residual['R01'] = bool(new['unknown'])
            if residual['R01']:
                reasons['R01'] += '，另有未解析的可达路径'
        elif new['unknown']:
            results['R01'], reasons['R01'] = 'UNKNOWN', '待审侧仍有未解析路径，无法排除新增写入'
        else:
            results['R01'] = 'PASS'
            reasons['R01'] = '仅有存量写入' if existing_writes else '未发现新增可达写入'

    added_calls: list[Row] = []
    existing_calls: list[Row] = []
    if entry in policy.get('serviceOnlyEntries', []):
        daos = set(policy.get('daoMethods', []))
        previous = set(before.forward.get(entry, ()))
        for call in after.nodes.get(entry, {}).get('calls', []):
            if call['target'] in daos:
                if call['target'] in previous:
                    existing_calls.append(_call(entry, call, 'head'))
                elif not before.gap(entry):
                    added_calls.append(_call(entry, call, 'head'))
        if entry not in after.entries:
            results['R02'], reasons['R02'] = 'UNKNOWN', '待审侧未确认该入口'
        elif added_calls:
            results['R02'], reasons['R02'] = 'BLOCK', '新增入口直连 DAO · ' + added_calls[0]['target']
            residual['R02'] = after.gap(entry) or not daos.issubset(after.nodes)
            if residual['R02']:
                reasons['R02'] += '，另有未解析的直接调用或 DAO 目标'
        elif not daos or not daos.issubset(after.nodes):
            results['R02'], reasons['R02'] = 'UNKNOWN', 'DAO 范围未指定，或指定的方法在待审侧无法定位'
        elif before.gap(entry) or after.gap(entry):
            results['R02'], reasons['R02'] = 'UNKNOWN', '入口的直接调用解析不完整'
        else:
            results['R02'] = 'PASS'
            reasons['R02'] = '仅有存量 DAO 直连' if existing_calls else '未发现新增入口直连 DAO'
    return {'rules': results, 'ruleReasons': reasons, 'residualUnknown': residual, 'addedWrites': added_writes,
            'existingWrites': existing_writes, 'addedDaoCalls': added_calls, 'existingDaoCalls': existing_calls}


def _diff(left: Iterable[str], right: Iterable[str]) -> list[str]:
    return sorted(set(left) - set(right))


def _entry(mid: str, before: Side, after: Side, seeds: set[str], impacted: set[str],
           policy: Row, cancelled: threading.Event) -> Row:
    a, b = (side.project(mid, seeds, cancelled) for side in (before, after))
    status = 'changed' if mid in impacted else 'unchanged'
    if mid not in before.entries:
        status = 'unknown' if before.incomplete else 'added'
    elif mid not in after.entries:
        status = 'unknown' if after.incomplete else 'removed'
    elif (a['unknown'] or b['unknown']) and status == 'unchanged':
        status = 'unknown'
    reasons: list[str] = []
    for field, label in [('writes', '写入'), ('reads', '读取'), ('features', '特征')]:
        for left, right, direction in [(b, a, '新增'), (a, b, '移除')]:
            delta = _diff(left[field], right[field])
            if field == 'features':
                delta = [x for x in delta if x not in ('READ', 'WRITE')]
            if delta:
                prefix = '待核实' if right['unknown'] else direction
                reasons.append(f"{prefix}{label} · {', '.join(delta[:4])}")
    changes = list(dict.fromkeys(b['changes'] + a['changes']))
    if not reasons and changes:
        reasons.append('调用或逻辑变化 · ' + changes[0].partition('(')[0])
    truncated = {key: row['truncated'] for key, row in [('base', a), ('head', b)] if row['truncated']}
    if truncated:
        reasons.append('路径展开达到上限，证据不完整')
    if a['unknown'] or b['unknown']:
        reasons.append('有未解析的依赖或缺失证据')
    result = _rules(mid, a, b, before, after, policy)

    def witness(side: Row, other: Row) -> list[str]:
        # 先显示这次增加或消失的写入，保留最短路径，反向比较时两侧互换。
        existing = set(other['writes'])
        for target, node in side['writePaths'].items():
            if target not in existing:
                return side['path'](node)
        return side['chain']

    return {'id': mid, 'label': after.entries.get(mid) or before.entries[mid], 'status': status,
            'before': witness(a, b), 'after': witness(b, a),
            'reasons': reasons, 'changes': changes,
            'coverageUnknown': bool(a['unknown'] or b['unknown']),
            'truncatedAt': truncated,
            'featuresAdded': [] if a['unknown'] else _diff(b['features'], a['features']),
            'featuresRemoved': [] if b['unknown'] else _diff(a['features'], b['features']),
            **result,
            **{field + suffix: obj[field] for field in ('reads', 'writes', 'features')
               for suffix, obj in [('Before', a), ('After', b)]}}


def compare(base: Row, head: Row, left: Row, right: Row, cancelled: threading.Event,
            policy: Row | None = None, *, previous: Row | None = None, stats: Row | None = None) -> Row:
    if cancelled.is_set():
        raise WorkbenchError('cancelled')
    if any(left.get(k) != right.get(k) for k in ('analyzer', 'jdk', 'schema')):
        raise WorkbenchError('incompatible_analyzer')
    for key in ('targetJava', 'toolDigest'):
        if base.get('profile', {}).get(key) != head.get('profile', {}).get(key):
            raise WorkbenchError('incompatible_analyzer')
    before, after = Side(base, left), Side(head, right)
    if not before.nodes and not after.nodes:
        raise WorkbenchError('no_methods')
    rules = policy or {}
    call_diff = _call_diff(before, after, cancelled)
    seeds = set(before.nodes) ^ set(after.nodes)
    common = before.nodes.keys() & after.nodes.keys()
    seeds.update(mid for mid in common if _signature(before.nodes[mid]) != _signature(after.nodes[mid]))
    impacted = before.affected(seeds) | after.affected(seeds)
    unreached = seeds - before.reachable(cancelled) - after.reachable(cancelled)
    reuse = reuse_entries(previous, (before, after), rules, stats, ENGINE, MAX_VISITS) if previous and stats else {}
    entries = [reuse.get(mid) or _entry(mid, before, after, seeds, impacted, rules, cancelled)
               for mid in sorted(before.entries.keys() | after.entries.keys())]
    if stats:
        count = sum(e['id'] in reuse for e in entries)
        stats.update(reused=count, recalculated=len(entries) - count)
    names = before.files.keys() | after.files.keys()
    files = sorted(p for p in names if before.files.get(p) != after.files.get(p))
    mapped: set[str] = set()
    for side in (before, after):
        for key in seeds.intersection(side.nodes):
            method = side.nodes[key]
            mapped.add(method['file'])
            mapped.update(f['file'] for f in method['features'] if f.get('file'))
    diagnostics = []
    for title, side in [('基线', before), ('待审', after)]:
        if side.snapshot.get('gaps'):
            diagnostics.append(f"{title}有 {len(side.snapshot['gaps'])} 个输入缺口")
        if side.missing:
            diagnostics.append(f"{title}存在解析缺口，请核实依赖与配置")
    if not entries:
        diagnostics.append('未识别到受支持的入口，可从文件查看变更')
    if any(item['truncatedAt'] for item in entries):
        diagnostics.append('部分入口达到路径展开上限，相关证据标为未知')
    review_id = digest([ENGINE, before.fact_id, after.fact_id, rules])
    return {'reviewId': review_id, 'engine': ENGINE, 'base': before.export(), 'head': after.export(),
            'entries': entries, 'policy': rules, 'changedFiles': files,
            'lineGaps': line_gaps(before, after, files, cancelled), 'moves': moves(before, after),
            'callDiff': call_diff, 'unreachedMethods': sorted(unreached),
            'unmappedFiles': _diff(files, mapped), 'diagnostics': diagnostics}
