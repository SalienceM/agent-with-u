"""给俺寻思的单次走查资料。只从当前工作区的冻结报告构造，不接收模型提供的路径。"""
from __future__ import annotations

import json
from pathlib import Path
import re

from ..aside_files import SKIP_DIRS, sensitive
from ..aside_inspection import QueryBudget, budget_error
from .compare import Row
from .freeze import _excluded
from .store import ReviewStore, line_counts


_SECRET = re.compile(
    r"""(?i)\b(?:bearer|basic)\s+\S+|(?:password|passwd|api[_-]?key|token|secret|authorization|密码|口令|密钥)"""
    r"""["']?\s*[:=：]|(?:sk-|ghp_)[\w-]{8,}|://[^\s/]+:[^\s/]+@|data:[^,]*;base64,|[a-z0-9+/]{256}""")


def _allowed(name: str) -> bool:
    path = Path(name)
    return (not sensitive(path) and not _excluded(name, '100644')
            and not any(part.lower() in SKIP_DIRS for part in path.parts))


def _size(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False))


def _candidate(edits: list[tuple[str, int, str]], limit: int) -> tuple[str, bool]:
    lines: list[str] = []
    partial = False
    for sign, number, text in edits:
        if len(text) > 4096 or _SECRET.search(text):
            partial = True
            continue
        line = f'{sign}L{number} {text}'
        if len(line) > limit:
            if limit >= 32:
                lines.append(line[:limit - 1] + '…')
            partial = True
            break
        lines.append(line)
        limit -= len(line) + 1
    return '\n'.join(lines), partial


def _fit(text: str, limit: int) -> str:
    """按 JSON 转义后的大小裁剪，尽量停在完整行末。"""
    if _size(text) <= limit:
        return text
    lo, hi = 0, min(len(text), limit)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _size(text[:mid]) + 1 <= limit:
            lo = mid
        else:
            hi = mid - 1
    end = text.rfind('\n', 0, lo)
    if end > 0:
        return text[:end]
    return text[:lo] + '…' if lo >= 32 else ''


def review_evidence(store: ReviewStore, rid: str, budget: QueryBudget) -> tuple[Row, Row]:
    reason = budget.finish_reason()
    if reason:
        raise budget_error(reason)
    budget.operation()
    # 给后续的定向查询留出空间。目录优先，其余空间先满足小文件，再由大文件均分。
    capacity = min(56_000, budget.context_chars - budget.used_chars)
    if capacity < 1024:
        raise budget_error('context_chars')
    rows: list[Row] = []
    candidates: list[tuple[Row, str, bool]] = []
    remaining = capacity * 2 // 3
    omitted: list[str] = []
    total = 0

    def collect(path: str, kind: str, before: str | None, after: str | None) -> None:
        nonlocal total, remaining
        total += 1
        name = path if kind != 'excluded' else f'（受保护文件 {total}）'
        if remaining < 64:
            if len(omitted) < 32:
                omitted.append(name)
            return
        row: Row = {'path': name, 'kind': kind, 'coverage': 'missing'}
        edits: list[tuple[str, int, str]] = []
        if kind == 'excluded':
            row['reason'] = '路径受保护'
        elif before is None or after is None or '\ufffd' in before or '\ufffd' in after:
            row['reason'] = '无法核验两侧文本'
        elif 'PRIVATE KEY-----' in before or 'PRIVATE KEY-----' in after:
            row['reason'] = '内容受保护'
        else:
            large = any(len(text.encode('utf-8')) > budget.file_bytes or text.count('\n') > 20_000
                        for text in (before, after))
            counts = line_counts(before, after, edits=None if large else edits)
            if counts is not None:
                row['added'], row['removed'] = counts
            if large:
                row['reason'] = '文件过大'
            elif not edits:
                row['reason'] = '空文件，无增删行'
        text, partial = '', False
        if edits:
            text, partial = _candidate(edits, capacity)
            if not text:
                row['reason'] = '差异行已隐藏'
            else:
                row['reason'] = '上下文不足'
        cost = _size(row) + 2
        if cost > remaining:
            if len(omitted) < 32:
                omitted.append(name)
            return
        remaining -= cost
        rows.append(row)
        if text:
            candidates.append((row, text, partial))
            # 临存过多时先缩短最大的差异，不因路径排序限制排在后面的单个大文件。
            while sum(len(item[1]) for item in candidates) > 4 * capacity:
                index = max(range(len(candidates)), key=lambda i: len(candidates[i][1]))
                prior, body, _ = candidates[index]
                candidates[index] = (prior, body[:len(body) // 2], True)

    summary = store.frozen_changes(rid, budget.check_discovery, _allowed, collect)
    budget.check_discovery()
    packet: Row = {'reviewId': rid, 'base': summary['base'], 'head': summary['head'],
                   'createdAt': summary['createdAt'], 'total': total, 'omittedFromList': total - len(rows),
                   'files': rows}
    available = capacity - _size(packet) - 100
    provided = 0
    for i, (row, text, partial) in enumerate(sorted(candidates, key=lambda item: _size(item[1]))):
        budget.check_discovery()
        portion = _fit(text, available // (len(candidates) - i))
        if not portion:
            continue
        old_size = _size(row)
        row.pop('reason')
        row.update(diff=portion, coverage='partial' if partial or portion != text else 'full')
        available -= _size(row) - old_size
        provided += 1
    excerpts = [row['path'] for row in rows if row['coverage'] == 'partial']
    missing = [row['path'] for row in rows if row['coverage'] == 'missing'] + omitted
    packet.update(provided=provided, partial=len(excerpts))
    serialized = json.dumps(packet, ensure_ascii=False)
    if len(serialized) > capacity:
        raise budget_error('context_chars')
    # 冻结库的内部校验使用走查自身的两侧快照上限，提取给模型的资料占用同一问答的读取和上下文额度。
    budget.bytes(len(serialized.encode('utf-8')))
    budget.context(packet)
    coverage = {'total': total, 'provided': provided, 'partial': len(excerpts),
                'partialPaths': excerpts[:32], 'missingPaths': missing[:32]}
    return packet, coverage
