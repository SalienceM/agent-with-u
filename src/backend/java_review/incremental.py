"""局部重算的保守复用条件。任何方法绑定可能变化时，重提取该侧所有源码。"""
from __future__ import annotations

from hashlib import sha256
import re
from typing import TYPE_CHECKING, Any

from .analyzer import _java

if TYPE_CHECKING:
    from .compare import Side

Row = dict[str, Any]


def cached_facts(previous: Row, snapshot: Row) -> Row | None:
    from .compare import digest
    if (not previous.get('factMeta') or previous.get('id') != snapshot['id']
            or previous.get('profile') != snapshot.get('profile')):
        return None
    # 只读取执行节点 JDK 安装中的版本标识，缺失时重走解析。
    try:
        release = (_java().parent.parent / 'release').read_text('utf-8')
    except (ValueError, OSError):
        return None
    match = re.search(r'^JAVA_VERSION="([^"]+)"', release, re.M)
    if not match or match[1] != previous.get('jdk'):
        return None
    hashes = {k: sha256(v).hexdigest() for k, v in snapshot['files'].items()}
    facts = {**previous['factMeta'], 'sourceHashes': hashes, 'methods': previous['methods'],
             'diagnostics': previous['diagnostics'], 'incompleteFiles': previous['incompleteFiles']}
    if digest([snapshot['id'], hashes, facts]) != previous.get('factId'):
        return None
    return facts


def reuse_entries(previous: Row, sides: tuple[Side, Side], policy: Row, stats: Row,
                  engine: str, visit_limit: int) -> dict[str, Row]:
    if not previous:
        return {}

    def full(reason: str) -> dict[str, Row]:
        stats['reason'] = reason
        return {}

    if previous.get('engine') != engine or previous.get('policy') != policy:
        return full('比较器或规则口径变化，已全量重算。')
    if any(e.get('truncatedAt') for e in previous['entries']):
        return full('原报告有截断，已全量重算。')
    if any(2 * len(s.entries) * sum(1 + len(m['features']) + len(m['calls']) for m in s.nodes.values())
           > visit_limit for s in sides):
        return full('无法排除全量遍历截断，已按完整预算重算。')
    dirty = {stats['method']}
    for key, current in zip(('base', 'head'), sides):
        prior = previous[key]
        if prior.get('jdk') != current.facts.get('jdk', '') or prior.get('profile') != current.snapshot.get('profile', {}):
            return full('依赖、配置或工具链变化，已全量重算。')
        if current.incomplete or prior.get('incomplete'):
            return full('存在解析缺口，已全量核对入口。')
        old = {m['id']: m for m in prior['methods']}
        if key == 'head' and any((mid in old) != (mid in current.nodes) for mid in policy.get('daoMethods', [])):
            return full('规则所引用的 DAO 范围发生变化，已全量核对入口。')
        dirty.update(old.keys() ^ current.nodes.keys())
        # 行号、语境、绑定和定位也是证据。旧边消失时，调用方自身必然进入 dirty。
        dirty.update(mid for mid in old.keys() & current.nodes.keys() if old[mid] != current.nodes[mid])
    affected = sides[0].affected(dirty) | sides[1].affected(dirty)
    stats['reason'] = '两侧反查了所选方法和全部其他变化，未受影响的入口沿用原证据。'
    return {e['id']: e for e in previous['entries'] if e['id'] not in affected}
