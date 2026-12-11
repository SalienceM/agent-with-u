import { analyzeJava } from './javaWalkthrough';
import type { WalkVersion } from './walkthroughStore';
import type { FlowChange, FlowDelta, IndexedFlowSite, IndexedJavaFlow, JavaFlowDiff } from './javaFlowTypes';

export type { FlowChange, FlowDelta, FlowKind, FlowSite, JavaFlowDiff } from './javaFlowTypes';

const key = (...parts: (string | number)[]) => JSON.stringify(parts);
function buckets<T>(items: T[], group: (value: T) => string) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = group(item), rows = result.get(id);
    if (rows) rows.push(item); else result.set(id, [item]);
  }
  return result;
}

/** 只折叠两侧顺序完全可证的 private helper 提取。任一不明调用、条件、实参变化或额外使用方都会保留原路径。 */
function foldHelpers(side: IndexedJavaFlow, other: IndexedJavaFlow, otherMethodIds: Set<string>): IndexedFlowSite[] {
  const methods = new Map(side.straight.map(m => [m.id, m]));
  const before = new Map(other.straight.map(m => [m.id, m]));
  const uses = new Map<string, number>();
  for (const site of side.sites) if (site.targetMethodId) uses.set(site.targetMethodId, (uses.get(site.targetMethodId) ?? 0) + 1);
  const replacements = new Map<IndexedFlowSite, IndexedFlowSite>(), omit = new Set<IndexedFlowSite>();
  for (const host of side.straight) {
    const previous = before.get(host.id);
    if (!previous) continue;
    const flat: IndexedFlowSite[] = [], hops: IndexedFlowSite[] = [];
    for (const index of host.sites) {
      const call = side.sites[index], sub = methods.get(call.targetId);
      if (sub?.helper && !otherMethodIds.has(sub.id) && uses.get(sub.id) === 1 && sub.id !== host.id &&
          sub.id.slice(0, sub.id.indexOf('#')) === host.id.slice(0, host.id.indexOf('#')) &&
          // 通过其他实例调用 private 方法依赖该实例，不能作为 this 的内部步骤折叠。
          /^(?:this\s*\.\s*)?[\p{ID_Start}$_][\p{ID_Continue}$]*\s*\(\s*\)$/u.test(call.expression)) {
        hops.push(call);
        for (const child of sub.sites) flat.push(side.sites[child]);
      } else flat.push(call);
    }
    if (!hops.length || previous.sites.length !== flat.length) continue;
    if (!flat.every((site, i) => {
      const old = other.sites[previous.sites[i]];
      return old.targetId === site.targetId && old.expressionKey === site.expressionKey;
    })) continue;
    for (const hop of hops) omit.add(hop);
    flat.forEach((s, i) => replacements.set(s, { ...s, flowMethodId: host.id, order: i + 1, block: 1 }));
  }
  if (!omit.size) return side.sites;
  return side.sites.filter(s => !omit.has(s)).map(s => replacements.get(s) ?? s);
}

type Pair = { base?: IndexedFlowSite; head?: IndexedFlowSite; changes: FlowChange[] };
const host = (s: IndexedFlowSite) => s.flowMethodId ?? s.methodId;
const identity = (s: IndexedFlowSite) => key(host(s), s.targetId);

function compareSites(base: IndexedFlowSite[], head: IndexedFlowSite[]): FlowDelta[] {
  const remaining = new Set(base), paired = new Map<IndexedFlowSite, Pair>();
  function match(group: (s: IndexedFlowSite) => string, unique: boolean) {
    const old = buckets(base.filter(s => remaining.has(s)), group);
    for (const [id, rows] of buckets(head.filter(s => !paired.has(s)), group)) {
      const prior = old.get(id);
      if (!prior || (unique && (rows.length !== 1 || prior.length !== 1))) continue;
      for (let i = 0; i < Math.min(rows.length, prior.length); i++) {
        const b = prior[i], h = rows[i];
        const changes: FlowChange[] = [];
        if (b.guardKey !== h.guardKey) changes.push('condition');
        if (b.expressionKey !== h.expressionKey) changes.push('expression');
        paired.set(h, { base: b, head: h, changes }); remaining.delete(b);
      }
    }
  }
  match(s => key(identity(s), s.guardKey, s.expressionKey, s.certainty), false);
  match(s => key(identity(s), s.expressionKey), true);
  match(s => key(identity(s), s.guardKey), true);
  match(identity, true);

  // 仅在同一对直线语句块中比较保留动作的相对先后。插一条语句、换行或对调互斥分支不会变成重排。
  const oneSite = (s: IndexedFlowSite) => s.certainty === 'direct' || !s.targetMethodId;
  const sequence = [...paired.values()].filter(p => p.base!.guardKey === p.head!.guardKey &&
    oneSite(p.base!) && oneSite(p.head!));
  for (const rows of buckets(sequence, p => key(host(p.head!), p.base!.block, p.head!.block, p.head!.guardKey)).values()) {
    rows.sort((a, b) => a.head!.order - b.head!.order);
    let highest = -1, lowest = Infinity;
    const inversions = new Set<Pair>();
    for (const p of rows) {
      if (p.base!.order < highest) inversions.add(p);
      highest = Math.max(highest, p.base!.order);
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const p = rows[i];
      if (p.base!.order > lowest) inversions.add(p);
      lowest = Math.min(lowest, p.base!.order);
    }
    for (const p of inversions) p.changes.push('order');
  }
  const ordinals = new Map<string, number>();
  function delta(p: Pair): FlowDelta {
    const id = identity((p.head ?? p.base)!);
    const ordinal = (ordinals.get(id) ?? 0) + 1; ordinals.set(id, ordinal);
    const status = !p.head ? 'removed' : !p.base ? 'added' :
      p.changes.length || p.head.certainty !== p.base.certainty ? 'changed' : 'unchanged';
    return { id: key(id, ordinal), status, changes: p.changes, base: p.base, head: p.head };
  }
  return [
    ...head.map(h => delta(paired.get(h) ?? { head: h, changes: [] })),
    ...base.filter(b => remaining.has(b)).map(b => delta({ base: b, changes: [] })),
  ];
}

export function compareJavaFlow(base: WalkVersion, head: WalkVersion): JavaFlowDiff {
  // 历史记录可以只有旧方法索引。始终从记录保存的源码重建，不读取当前磁盘或运行时。
  const index = (v: WalkVersion) => v.analysis.flow?.schema === 1 ? v.analysis.flow : analyzeJava(v.files).flow!;
  const b = index(base), h = index(head);
  const warnings = (v: WalkVersion, flow: IndexedJavaFlow, label: string) => {
    const messages = [...v.warnings, ...v.analysis.warnings, ...flow.warnings];
    if (!v.complete && !v.warnings.length) messages.push('源码采集不完整。');
    return [...new Set(messages)].map(w => label + ' · ' + w);
  };
  return {
    sites: compareSites(foldHelpers(b, h, new Set(head.analysis.methods.map(m => m.id))),
      foldHelpers(h, b, new Set(base.analysis.methods.map(m => m.id)))),
    warnings: [...warnings(base, b, '基准'), ...warnings(head, h, '目标')],
  };
}
