import { type CallDiff, type Entry, type Graph, type Side, sides } from './javaReview';

export type EdgeKind = 'added' | 'removed' | 'changed' | 'unknown' | 'same';
export type Arc = { caller: string; target: string; kind: EdgeKind; before: number; after: number };
export type MapSlice = { layers: string[][]; arcs: Arc[]; folded: Set<string>; back: Arc[] };

export function indexChanges(diff?: CallDiff) {
  const edges = new Map<string, Set<EdgeKind>>();
  if (diff) for (const kind of ['added', 'removed', 'unknown'] as const) {
    for (const call of diff[kind]) {
      const key = JSON.stringify([call.caller, call.target]);
      const flags = edges.get(key) || new Set<EdgeKind>();
      flags.add(kind);
      edges.set(key, flags);
    }
  }
  return edges;
}

// 两个快照分别从同一入口展开。并集只用于布局，不能沿基线边接着走待审边。
export function reviewMap(graph: Graph, roots: Entry[], mode: Side | 'both', changes: ReturnType<typeof indexChanges>,
  depth = 3, width = 4): MapSlice {
  const levels = new Map<string, number>();
  const folded = new Set<string>();
  const paths = new Map<string, Arc>();
  const active = mode === 'both' ? ['head', 'base'] as const : [mode];
  const rootIds = new Set(roots.map(e => e.id));
  for (const side of active) {
    const index = graph[side], seen = new Set<string>();
    let queue = [...rootIds].filter(id => index.methods.has(id));
    for (let i = 0; i <= depth && queue.length; i++) {
      const next = new Set<string>();
      for (const caller of queue) {
        seen.add(caller);
        levels.set(caller, Math.max(i, levels.get(caller) ?? 0));
      }
      for (const caller of queue) {
        for (const { target } of index.methods.get(caller)!.calls) {
          if (!index.methods.has(target)) { folded.add(caller); continue; }
          if (!seen.has(target) && !next.has(target)) {
            if (i === depth || next.size >= width) { folded.add(caller); continue; }
            next.add(target);
          }
          const key = JSON.stringify([caller, target]);
          const arc = paths.get(key) ?? { caller, target, kind: 'same', before: 0, after: 0 };
          if (side === 'base') arc.before++; else arc.after++;
          paths.set(key, arc);
        }
      }
      queue = [...next];
    }
  }
  const layers: string[][] = [];
  levels.forEach((rank, id) => (layers[rank] ||= []).push(id));
  const arcs: Arc[] = [], back: Arc[] = [];
  for (const [key, arc] of paths) {
    const { caller, target } = arc;
    if (mode === 'both') {
      const flags = changes.get(key);
      // 一个原有调用也可能只从某一侧的入口可达。按实际调用方比较，不能把它画成新增调用。
      const [a, b] = sides.map(s => graph[s].methods.get(caller));
      const n = a?.calls.filter(c => c.target === target).length || 0;
      const m = b?.calls.filter(c => c.target === target).length || 0;
      if (flags?.has('unknown')) arc.kind = 'unknown';
      else if (n && m) arc.kind = n === m ? 'same' : 'changed';
      else if (flags?.has('added')) arc.kind = 'added';
      else if (flags?.has('removed')) arc.kind = 'removed';
      else if (a?.unknowns?.length || b?.unknowns?.length || roots.some(e => e.coverageUnknown || e.status === 'unknown')) arc.kind = 'unknown';
      else arc.kind = n ? 'removed' : 'added';
    }
    if (levels.get(target)! <= levels.get(caller)!) back.push(arc);
    else arcs.push(arc);
  }
  return { layers: layers.filter(Boolean), arcs, back, folded };
}
