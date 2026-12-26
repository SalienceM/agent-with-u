import { affected, methodLabel, type Entry, type Graph, type Index, type Method, type Review, type Side } from './javaReview';

export interface Calibration {
  scope: 'all' | 'http' | 'job' | 'role' | 'mixed';
  primary: string[]; modules: { name: string; members: string[] }[];
  roles: { name: string; entry: string }[]; boundaries: { entry: string; note: string }[];
  exclusions: { id: string; reason: string }[]; pending: string[]; intent: string;
}
export interface Glossary {
  revision: number; data: Calibration | null; source: 'none' | 'baseline' | 'manual'; drift: string[];
  tests?: { state?: string };
}
export const trigger = (label: string) => /^(GET|HEAD|POST|PUT|PATCH|OPTIONS|DELETE|HTTP)\b/i.test(label)
  ? 'http' : /^(CRON|SCHEDUL|JOB|FIXED)/i.test(label) ? 'job' : 'other';

// 同一路由的参数变化只做并列提示，不能据此合并两侧身份或迁移审批和批注。
export function signaturePair(focus: Entry, entries: Entry[], graph: Graph) {
  if (trigger(focus.label) !== 'http' || !focus.changes.includes(focus.id)) return;
  const stem = focus.id.split('(')[0];
  const matches = entries.filter(e => e.label === focus.label && e.id.split('(')[0] === stem);
  if (matches.length !== 2 || !matches.every(e => e.changes.includes(e.id))) return;
  const only = (side: Side, other: Side) => matches.find(e =>
    graph[side].methods.get(e.id)?.entry === focus.label && !graph[other].methods.has(e.id));
  const base = only('base', 'head'), head = only('head', 'base');
  return base && head ? { base, head } : undefined;
}

export function defaults(review: Review): Calibration {
  const kinds = new Set(review.entries.map(e => trigger(e.label)));
  const scope = kinds.size > 1 ? 'mixed' : kinds.has('job') ? 'job' : kinds.has('http') ? 'http' : 'all';
  return { scope, primary: [], modules: [], roles: [], boundaries: [], exclusions: [], pending: [], intent: '' };
}

// 两遍迭代 DFS，避免长链或相互递归耗尽 JS 栈。每个分量只收纳同一侧的真实符号。
export function components(index: Index) {
  const order: string[] = [], visited = new Set<string>(), groups = new Map<string, string[]>();
  for (const root of index.methods.keys()) {
    if (visited.has(root)) continue;
    const stack = [{ id: root, edge: 0 }];
    visited.add(root);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const next = index.methods.get(frame.id)?.calls[frame.edge++];
      if (!next) { order.push(frame.id); stack.pop(); continue; }
      if (!visited.has(next.target)) { visited.add(next.target); stack.push({ id: next.target, edge: 0 }); }
    }
  }
  for (const root of order.reverse()) {
    if (groups.has(root)) continue;
    const group = [root];
    groups.set(root, group);
    for (let i = 0; i < group.length; ++i) for (const caller of index.callers.get(group[i]) || []) {
      if (!groups.has(caller.id)) { groups.set(caller.id, group); group.push(caller.id); }
    }
  }
  return groups;
}

export function businessIndex(index: Index, data?: Calibration | null) {
  const names = new Map<string, string[]>();
  for (const mod of data?.modules || []) for (const id of mod.members) {
    if (!names.has(id)) names.set(id, []);
    names.get(id)!.push(mod.name);
  }
  return { index, names, groups: components(index) };
}
const resource = (method: Method) => method.features.filter(f => ['WRITE', 'READ', 'QUEUE', 'EXTERNAL'].includes(f.kind));

// 只沿一条可追溯的控制流抵达目标调用，不把词法顺序直接当作执行顺序。
export function branchSteps(index: Index, method: Method, target: string) {
  const edges = new Map<number, NonNullable<Method['flow']>>();
  for (const edge of method.flow || []) {
    if (!edges.has(edge.from)) edges.set(edge.from, []);
    edges.get(edge.from)!.push(edge);
  }
  const parent = new Map<number, NonNullable<Method['flow']>[number]>();
  const queue = [-1];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    if (method.steps[at]?.target === target) {
      const result: { line: number; label: string; alternative?: string }[] = [];
      for (let cur = at; cur >= 0;) {
        const edge = parent.get(cur)!;
        const step = method.steps[edge.from];
        cur = edge.from;
        if (!step) break;
        if (step.kind === 'BOUNDARY' || step.kind === 'LAMBDA') return [];
        if (step.kind === 'COND' && ['是', '否'].includes(edge.kind)) {
          const other = edges.get(cur)?.find(v => v.kind === (edge.kind === '是' ? '否' : '是'));
          const opposite = other && method.steps[other.to];
          result.push({ line: step.line, label: step.label + (edge.kind === '是' ? ' 成立' : ' 不成立'),
            alternative: opposite?.kind === 'RETURN' ? '另一分支直接返回 · L' + opposite.line : undefined });
        }
        const linked = step.target && index.methods.get(step.target);
        if (linked) for (const f of resource(linked)) result.push({ line: step.line, label:
          (f.kind === 'READ' ? '读 ' : f.kind === 'WRITE' ? '写 ' : '调用 ') + f.value });
      }
      return result.reverse();
    }
    for (const edge of edges.get(at) || []) if (edge.to >= 0 && !parent.has(edge.to)) {
      parent.set(edge.to, edge); queue.push(edge.to);
    }
  }
  return [];
}

// 只为当前入口挑选一条可验证的骨架。优先真实变化证据，未变化时沿最短路定位资源或终点。
function witness(index: Index, id: string, evidence: string[]) {
  if (!index.methods.has(id)) return [];
  if (evidence.length > 1 && evidence[0] === id && evidence.every((target, i) => !i ||
      index.methods.get(evidence[i - 1])?.calls.some(c => c.target === target))) return evidence;
  const parent = new Map([[id, '']]), queue = [id];
  let end = '', shared = '', leaf = '';
  for (let i = 0; i < queue.length; ++i) {
    const method = index.methods.get(queue[i])!;
    if (resource(method).length) { end = method.id; break; }
    // 入口本身变动时可继续查看已知的下游。优先多个调用方共用的处理点，避免首个异常构造成为业务终点。
    if (method.id !== id && !method.id.includes('#<init>(')) {
      if (!shared && method.calls.length && new Set(index.callers.get(method.id)?.map(c => c.id)).size > 1) shared = method.id;
      if (!leaf && !method.calls.length) leaf = method.id;
    }
    for (const { target } of method.calls) if (!parent.has(target) && index.methods.has(target)) {
      parent.set(target, method.id); queue.push(target);
    }
  }
  const path = [];
  for (let key = end || shared || leaf || id; key; key = parent.get(key) || '') path.push(key);
  return path.reverse();
}

export function spine(view: ReturnType<typeof businessIndex>, entry: Pick<Entry, 'id' | 'before' | 'after'>, side: Side, manual = false) {
  const { index, names, groups } = view;
  const root = index.methods.get(entry.id);
  if (!root || !root.entry && !manual) return [];
  const path = witness(index, entry.id, side === 'head' ? entry.after : entry.before);
  const steps: { ids: string[]; label: string; recursive: boolean; condition?: string; effects: string[];
    details: { id: string; line: number; label: string; alternative?: string }[] }[] = [];
  const seen = new Set<string[]>();
  for (let i = 0; i < path.length; i++) {
    const id = path[i], m = index.methods.get(id)!;
    const group = groups.get(id)!;
    const recursive = group.length > 1 || m.calls.some(c => c.target === id);
    const manualName = names.get(id)?.join(' / ');
    const details = path[i + 1] ? branchSteps(index, m, path[i + 1]).map(p => ({ ...p, id })) : [];
    const shared = new Set(index.callers.get(id)?.map(c => c.id)).size > 1;
    const fallback = m.features.some(f => f.kind === 'PARALLEL') ? '并行处理'
      : m.features.some(f => f.kind === 'LOCK') ? '加锁处理'
      : details.length ? '条件分支' : shared && path[i + 1] ? '共享处理' : methodLabel(id);
    const label = manualName || (!i ? m.entry || methodLabel(id) : fallback);
    const prev = steps[steps.length - 1];
    const calls = i ? index.methods.get(path[i - 1])!.calls.filter(c => c.target === id) : [];
    const effects = resource(m).map(f => f.kind + ':' + f.value);
    if (prev && (recursive && groups.get(path[i - 1]) === group || manualName && prev.label === manualName)) {
      if (!seen.has(group)) prev.ids.push(...group);
      prev.recursive ||= recursive;
      prev.effects.push(...effects);
      prev.details.push(...details);
    } else steps.push({ ids: [id, ...group.filter(x => x !== id)], label, recursive,
      condition: calls.length === 1 ? calls[0].context : calls.length > 1 ? calls.length + ' 处调用' : '', effects, details });
    seen.add(group);
  }
  return steps;
}

export function outOfScope(entries: Entry[], data?: Calibration | null) {
  if (!data?.primary.length) return [];
  const expected = new Set(data.primary);
  return entries.filter(e => affected(e) && !expected.has(e.id));
}

// 共享表仅代表存储衔接候选。分别列读写入口，不创建 Java 边，也不按读写者做笛卡尔积。
export function sharedResources(entries: Entry[], side: Side) {
  const channels = new Map<string, { write: Entry[]; read: Entry[] }>();
  for (const e of entries) for (const key of ['write', 'read'] as const) {
    const resources = key === 'write' ? side === 'base' ? e.writesBefore : e.writesAfter
      : side === 'base' ? e.readsBefore : e.readsAfter;
    for (const id of new Set(resources)) {
      if (!channels.has(id)) channels.set(id, { write: [], read: [] });
      channels.get(id)![key].push(e);
    }
  }
  return [...channels].filter(([, p]) => p.write.length && p.read.length
    && (p.write.length > 1 || p.read.length > 1 || p.read[0].id !== p.write[0].id));
}

export function causeSummary(entries: Entry[]) {
  const uses = new Map<string, Entry[]>();
  for (const e of entries) for (const id of new Set(e.changes)) {
    if (!uses.has(id)) uses.set(id, []);
    uses.get(id)!.push(e);
  }
  return [...uses].sort((a, b) => b[1].length - a[1].length);
}

/** 每个业务模块只列一次，同一入口经过多个模块时仍可分别反查。 */
export function impactedModules(entries: Entry[], data?: Calibration | null) {
  if (!data?.modules.length) return [];
  const uses = new Map(causeSummary(entries));
  return data.modules.flatMap(module => {
    const methods = module.members.filter(id => uses.has(id));
    const roots = [...new Set(methods.flatMap(id => uses.get(id)!))];
    return methods.length ? [{ name: module.name, methods, roots }] : [];
  });
}
