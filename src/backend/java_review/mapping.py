"""源码行覆盖与跨版本移动提示。提示不改变符号身份、规则或意见锚点。"""
from __future__ import annotations

from collections import defaultdict
from difflib import SequenceMatcher
import threading
from typing import TYPE_CHECKING, Any

from ..engine_workbench import WorkbenchError

if TYPE_CHECKING:
    from .compare import Side

Row = dict[str, Any]


def moves(old: Side, new: Side) -> list[Row]:
    def buckets(side: Side, other: Side) -> dict[str, list[str]]:
        groups: dict[str, list[str]] = defaultdict(list)
        for mid in sorted(side.nodes.keys() - other.nodes.keys()):
            method = side.nodes[mid]
            if method.get('blockHash') and not method.get('abstract'):
                groups[method['blockHash']].append(mid)
        return groups

    left, right = buckets(old, new), buckets(new, old)
    output = []
    for mid in sorted(old.nodes):
        method = old.nodes[mid]
        if mid in new.nodes:
            if method['file'] != new.nodes[mid]['file']:
                output.append(dict(fromId=mid, targets=[mid], total=1, confidence='exact'))
            continue
        key = method.get('blockHash', '')
        if key not in left or key not in right:
            continue
        candidates = right[key]
        target = candidates[0]
        unique = (len(left[key]) == len(candidates) == 1 and not old.gap(mid) and not new.gap(target)
                  and mid.partition('(')[2] == target.partition('(')[2]
                  and old.forward[mid] == new.forward[target]
                  and bool(old.forward[mid] or old.reverse.get(mid, set()) & new.reverse.get(target, set())))
        output.append(dict(fromId=mid, targets=candidates[:16], total=len(candidates),
                           confidence='unique' if unique else 'candidate'))
    return output


def _coverage(side: Side) -> dict[str, list[tuple[int, int]]]:
    spans: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for method in side.nodes.values():
        spans[method['file']].append((method['line'], method['end']))
        for feature in method['features']:
            if feature.get('file'):
                spans[feature['file']].append((feature['line'], feature.get('end', feature['line'])))
    return {file: sorted(items) for file, items in spans.items()}


def line_gaps(old: Side, new: Side, files: list[str], stop: threading.Event) -> list[Row]:
    # 每侧分别减掉已知方法与 SQL 声明的区间，包含同文件中的字段、类注解及配置变化。
    coverage = [_coverage(old), _coverage(new)]
    output: list[Row] = []
    budget = 20_000_000
    for file in files:
        if stop.is_set():
            raise WorkbenchError('cancelled')
        a, b = (s.snapshot['files'].get(file, b'').splitlines(keepends=True) for s in (old, new))
        work = len(a) * len(b)
        exact = work <= min(2_000_000, budget)
        if exact:
            budget -= work
            changes = [(i, j, k, l) for op, i, j, k, l in SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
                       if op != 'equal']
        else:
            prefix, suffix = 0, 0
            while prefix < min(len(a), len(b)) and a[prefix] == b[prefix]:
                prefix += 1
            while suffix < min(len(a), len(b)) - prefix and a[-1-suffix] == b[-1-suffix]:
                suffix += 1
            changes = [(prefix, len(a)-suffix, prefix, len(b)-suffix)]
        for n, side in enumerate((old, new)):
            spans, pos = coverage[n].get(file, []), 0
            label = 'head' if n else 'base'
            for change in changes:
                i, end = change[2*n:2*n+2]
                start = i + 1
                if start > end:
                    continue
                if not exact or file in side.missing:
                    output.append(dict(side=label, file=file, line=start, end=end,
                                       reason='大文件待核实范围' if not exact else '解析缺口'))
                    continue
                while pos < len(spans) and spans[pos][1] < start:
                    pos += 1
                while pos < len(spans) and spans[pos][0] <= end:
                    low, high = spans[pos]
                    if low > start:
                        output.append(dict(side=label, file=file, line=start, end=low-1, reason='方法外'))
                    start = max(start, high+1)
                    if start > end:
                        break
                    pos += 1
                if start <= end:
                    output.append(dict(side=label, file=file, line=start, end=end, reason='方法外'))
        if len(output) > 40000:
            raise WorkbenchError('graph_limit')
    return output
