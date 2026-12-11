import type { FlowDelta, FlowSite, JavaFlowDiff } from './javaFlowTypes';
import type { WalkMethod } from './javaWalkthrough';
import type { WalkReport } from './walkthroughStore';

type Side = 'base' | 'head';
export interface WalkthroughMainPath {
  side: Side;
  methods: string[];
  sites: FlowDelta[];
  changedSiteIds: string[];
  startsAtGraphRoot: boolean;
}

export const isWalkthroughTestPath = (path: string): boolean =>
  /(?:^|[/\\])(?:tests?|testFixtures|integrationTest|androidTest)[/\\]|(?:Tests?|ITCase)\.java$/.test(path);

interface Edge {
  from: string; to: string; delta: FlowDelta; site: FlowSite; changed: boolean;
}
interface Candidate { path: WalkthroughMainPath; priority: number; crossesOwner: boolean }
const accessor = /#(?:get|set)[A-Z_][^#(]*\(|#(?:toString|hashCode|equals)\(/;
const maxSteps = 7;

function changePriority(edge: Edge): number {
  if (edge.delta.changes.includes('condition') || edge.delta.changes.includes('order')) return 0;
  if (edge.delta.changes.includes('expression') && !accessor.test(edge.to)) return 1;
  if (accessor.test(edge.to)) return 4;
  return edge.site.kind !== 'call' ? 2 : 3;
}

function pathsInVersion(report: WalkReport, flow: JavaFlowDiff, side: Side): Candidate[] {
  const methods = new Map(report[side].analysis.methods.map(m => [m.id, m]));
  const reliable = new Map(flow.sites.filter(d => d.status !== 'unchanged' && d[side]).map(d => [d.id, d]));
  const incoming = new Set<string>(), outgoing = new Map<string, Map<string, Edge>>();
  for (const raw of (report.flow ?? flow).sites) {
    const delta = reliable.get(raw.id) ?? raw, site = delta[side];
    if (!site?.targetMethodId || site.certainty !== 'direct' || site.kind === 'return') continue;
    const from = methods.get(site.methodId), to = methods.get(site.targetMethodId);
    if (!from || !to || from.id === to.id || isWalkthroughTestPath(from.path) || isWalkthroughTestPath(to.path)) continue;
    const edge: Edge = { from: from.id, to: to.id, site, delta, changed: reliable.has(delta.id) };
    if (!outgoing.has(from.id)) outgoing.set(from.id, new Map());
    const adjacent = outgoing.get(from.id)!, seen = adjacent.get(to.id);
    // 重复调用同一目标只占一段，优先保留有变化且能核查条件的现场。
    if (!seen || (edge.changed && (!seen.changed || changePriority(edge) < changePriority(seen)))) adjacent.set(to.id, edge);
    incoming.add(to.id);
  }

  // 多源广度优先遍历，在整份冻结图上选取一条从已知起点到每个方法的最短调用链。
  const roots = [...outgoing.keys()].filter(id => !incoming.has(id)).sort();
  const queue = roots.map(id => ({ id, root: id }));
  const previous = new Map(roots.map(id => [id, new Map<string, Edge | undefined>([[id, undefined]])]));
  for (let i = 0; i < queue.length; i++) {
    const { id, root } = queue[i];
    for (const edge of outgoing.get(id)?.values() ?? []) {
      const sources = previous.get(edge.to) ?? new Map<string, Edge | undefined>();
      if (sources.has(root) || sources.size >= 3) continue;
      sources.set(root, edge); previous.set(edge.to, sources); queue.push({ id: edge.to, root });
    }
  }

  // 分叉时只延伸唯一一个明确变化的方向，或唯一一个常规调用。并列调用不能拼成先后步骤。
  const next = new Map<string, Edge>();
  for (const [id, neighbors] of outgoing) {
    const calls = [...neighbors.values()].filter(edge => !accessor.test(edge.to));
    const changed = calls.filter(edge => edge.changed);
    if (changed.length === 1) next.set(id, changed[0]);
    else if (calls.length === 1) next.set(id, calls[0]);
  }

  const candidates: Candidate[] = [];
  for (const neighbors of outgoing.values()) for (const anchor of neighbors.values()) {
    // 两版配对的变化使用目标版，只有已确认移除的边才从基准版生成另一路线。
    if (!anchor.changed || (side === 'base' && anchor.delta.head)) continue;
    for (const root of previous.get(anchor.from)?.keys() ?? [anchor.from]) {
      const edges = [anchor], ids = new Set([anchor.from, anchor.to]);
      let entry = anchor.from;
      for (let edge = previous.get(entry)?.get(root); edge && edges.length < maxSteps; edge = previous.get(entry)?.get(root)) {
        if (ids.has(edge.from)) break;
        edges.unshift(edge); ids.add(edge.from); entry = edge.from;
      }
      const startsAtGraphRoot = !incoming.has(entry);
      for (let edge = next.get(anchor.to); edge && edges.length < maxSteps; edge = next.get(edge.to)) {
        if (ids.has(edge.to)) break;
        edges.push(edge); ids.add(edge.to);
      }
      const path: WalkthroughMainPath = { side, methods: [entry, ...edges.map(e => e.to)], sites: edges.map(e => e.delta),
        changedSiteIds: edges.filter(e => e.changed).map(e => e.delta.id), startsAtGraphRoot };
      candidates.push({ path, priority: changePriority(anchor), crossesOwner: edges.some(edge =>
        methods.get(edge.from)!.owner !== methods.get(edge.to)!.owner) });
    }
  }
  return candidates;
}

/** 只在同一版本内沿直接绑定的方法标识行走。业务分组不能补边，单侧背景也不能证明增删。 */
export function mainPaths(report: WalkReport, flow: JavaFlowDiff): WalkthroughMainPath[] {
  const candidates = [...pathsInVersion(report, flow, 'head'), ...pathsInVersion(report, flow, 'base')];
  candidates.sort((a, b) => Number(b.path.sites.length > 1) - Number(a.path.sites.length > 1)
    || a.priority - b.priority || Number(a.path.side === 'base') - Number(b.path.side === 'base')
    || b.path.changedSiteIds.length - a.path.changedSiteIds.length || Number(b.crossesOwner) - Number(a.crossesOwner)
    || Number(b.path.startsAtGraphRoot) - Number(a.path.startsAtGraphRoot));
  const selected: WalkthroughMainPath[] = [], covered = new Set<string>(), entries = new Set<string>();
  // 先让不同入口都有机会出现，再补充同一入口通往其他变化的独立分支。
  for (const distinctEntries of [true, false]) {
    for (const { path } of candidates) {
      if (selected.length === 3) return selected;
      if ((distinctEntries && entries.has(path.methods[0])) || path.changedSiteIds.every(id => covered.has(id))) continue;
      selected.push(path); entries.add(path.methods[0]);
      path.changedSiteIds.forEach(id => covered.add(id));
    }
  }
  // 同一改动也可能由两个独立入口触达；已有其他变化可读时，优先给它们留位置。
  for (const { path } of candidates) {
    if (selected.length === 3) break;
    if (!path.startsAtGraphRoot || entries.has(path.methods[0])) continue;
    selected.push(path); entries.add(path.methods[0]);
  }
  return selected;
}

const actionName = /^(?:handle|process|execute|run|dispatch|consume|publish|submit|schedule|apply|import|export|receive|start|on)(?:[A-Z_]|$)/;
const entryAnnotation = /@(?:[\w$]+\.)*(?:RequestMapping|GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|MessageMapping|KafkaListener|RabbitListener|JmsListener|EventListener|Scheduled|GET|POST|PUT|PATCH|DELETE)\b/;
const workVerbs = new Set(['open', 'reopen', 'resume', 'retry', 'start', 'execute', 'apply', 'dispatch', 'publish', 'send',
  'save', 'write', 'insert', 'update', 'create', 'delete', 'persist', 'process', 'run', 'consume', 'commit', 'seal', 'invalidate']);

// 仅用于一个方法有多种真实调用方向时选阅读顺序。依据目标命名、catch 与有后续语句的条件性提前返回。
function branchPriority(edge: Edge, target: WalkMethod, source: string[] | undefined, lastCall: number): number {
  const { site } = edge, name = target.name;
  const before = (source?.[site.line - 1] ?? '').slice(Math.max(0, site.column - 110), site.column - 1);
  if (/^(?:reject|deny|abort|fail|throw)(?:[A-Z_]|$)|^(?:handle|record|report|on)(?:Error|Exception|Failure)/.test(name)
    || /\bcatch\b/.test(site.guard) || /\bthrow\s*$/.test(before)) return 5;
  if (site.guard && site.line < lastCall && /\breturn\s*$/.test(before)) return 4;
  if (/^(?:log|audit|trace|record)(?:[A-Z_]|$)/.test(name)) return 3;
  if (/^(?:get|find|count|list|lookup|is|has|can|check|locked)(?:[A-Z_]|$)/.test(name)) return 2;
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_]+/).some(word => workVerbs.has(word)) ? 0 : 1;
}

function declaredEntry(method: WalkMethod, lines: string[] | undefined): boolean {
  const line = lines?.[method.line - 1];
  if (!line || !lines) return false;
  const name = method.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const at = line.search(new RegExp('(?:^|[^\\w$])' + name + '\\s*\\('));
  if (at < 0) return false;
  // 只看声明前的注解或 main 修饰符，忽略上一方法、注释及注解字符串内的同名词。
  const preceding = [...lines.slice(Math.max(0, method.line - 14), method.line - 1), line.slice(0, at + 1)].join('\n')
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g, ' ').split(/[;{}]/).at(-1) ?? '';
  return entryAnnotation.test(preceding) ||
    (/^main\((?:java\.lang\.)?String(?:\[\]|\.\.\.)\)$/.test(method.signature) && /\bstatic\s+void\s*$/.test(preceding));
}

function matchingMethods(methods: Map<string, WalkMethod>, lines: Map<string, string[]>, focus: string) {
  const terms = focus.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = new Set<string>();
  // 同一行若包含多个方法，旧索引只有行号。该行不能用来认定其中某一方法包含业务词。
  const boundaries = new Map<string, number>();
  for (const method of methods.values()) {
    for (const line of new Set([method.line, method.endLine])) {
      const key = method.path + ':' + line;
      boundaries.set(key, (boundaries.get(key) ?? 0) + 1);
    }
  }
  for (const method of methods.values()) {
    const source = lines.get(method.path) ?? [];
    const start = method.line - 1 + Number((boundaries.get(method.path + ':' + method.line) ?? 0) > 1);
    const end = method.endLine - Number((boundaries.get(method.path + ':' + method.endLine) ?? 0) > 1);
    // 紧贴声明的注释是基准证据；不把上一方法正文或注释纳入此方法的主题。
    const before = source.slice(Math.max(0, method.line - 20), method.line - 1).join('\n').trimEnd();
    const doc = before.slice(Math.max(0, before.lastIndexOf('/*'))).match(/^\/\*(?:(?!\*\/)[\s\S])*\*\/\s*(?:@[\w.]+(?:\([^\n]*\))?\s*)*$/)?.[0]
      ?? before.match(/(?:^|\n)(?:\s*\/\/[^\n]*\n?)+$/)?.[0] ?? '';
    const haystack = [method.id, method.owner + '.' + method.signature, method.path, doc, ...source.slice(start, end)].join('\n').toLowerCase();
    if (terms.every(term => haystack.includes(term))) matched.add(method.id);
  }
  return matched;
}

/** 独立读取基准版源码与直接调用；即使两版完全相同，或旧报告没有流程索引，也能给出阅读入口。 */
export function baselinePaths(report: WalkReport, focus = ''): WalkthroughMainPath[] {
  const { analysis, files } = report.base;
  const methods = new Map(analysis.methods.filter(m => !isWalkthroughTestPath(m.path)).map(m => [m.id, m]));
  const siteKey = (method: string, target: string, line: number, col: number) => JSON.stringify([method, target, line, col]);
  const located = new Map(analysis.flow?.sites.filter(s => s.targetMethodId).map(s =>
    [siteKey(s.methodId, s.targetId, s.line, s.column), s]));
  const outgoing = new Map<string, Map<string, Edge>>(), incoming = new Set<string>();
  for (const call of analysis.calls) {
    const from = methods.get(call.callerId), to = methods.get(call.calleeId);
    if (!from || !to || from.id === to.id || call.certainty !== 'direct') continue;
    if (!outgoing.has(from.id)) outgoing.set(from.id, new Map());
    const neighbors = outgoing.get(from.id)!;
    if (neighbors.has(to.id)) continue;
    const key = siteKey(from.id, to.id, call.line, call.column);
    const site: FlowSite = located.get(key) ?? { methodId: from.id, targetMethodId: to.id, targetId: to.id,
      kind: 'call', certainty: 'direct', label: to.name, path: call.path, line: call.line, column: call.column,
      expression: call.expression, guard: call.guard ?? '', order: neighbors.size + 1 };
    neighbors.set(to.id, { from: from.id, to: to.id, delta: { id: 'base:' + key, base: site, status: 'unchanged', changes: [] },
      site, changed: false });
    incoming.add(to.id);
  }
  const lines = new Map(files.map(f => [f.path, f.text.split(/\r\n?|\n/)]));
  const registries = new Set<string>();
  for (const id of outgoing.keys()) {
    const method = methods.get(id)!;
    if (declaredEntry(method, lines.get(method.path))) registries.add(id);
  }
  const entryKind = (id: string) => registries.has(id) ? 2 : Number(actionName.test(methods.get(id)!.name));
  const crosses = (edge: Edge) => methods.get(edge.from)!.owner !== methods.get(edge.to)!.owner;
  const usefulCross = (edges: Edge[]) => edges.some(e => crosses(e) && !accessor.test(e.to));
  const detours = new Map<Edge, number>();
  const byStart = new Map([...outgoing].map(([id, neighbors]) => {
    const edges = [...neighbors.values()], last = Math.max(...edges.map(e => e.site.line));
    const source = lines.get(methods.get(id)!.path);
    for (const edge of edges) detours.set(edge, branchPriority(edge, methods.get(edge.to)!, source, last));
    const minimum = Math.min(...edges.map(e => detours.get(e)!));
    for (const edge of edges) detours.set(edge, detours.get(edge)! - minimum);
    edges.sort((a, b) => detours.get(a)! - detours.get(b)! || Number(accessor.test(a.to)) - Number(accessor.test(b.to))
      || Number(crosses(b)) - Number(crosses(a)));
    return [id, edges];
  }));
  const matched = focus.trim() ? matchingMethods(methods, lines, focus) : undefined;
  const distance = new Map<string, number>(), towardsFocus = new Map<string, string>();
  if (matched) {
    if (!matched.size) return [];
    const upstream = new Map<string, string[]>();
    for (const [from, neighbors] of byStart) for (const { to } of neighbors) {
      if (!upstream.has(to)) upstream.set(to, []);
      upstream.get(to)!.push(from);
    }
    const queue = [...matched];
    for (const id of queue) distance.set(id, 0);
    for (let i = 0; i < queue.length; i++) for (const from of upstream.get(queue[i]) ?? []) {
      if (distance.has(from)) continue;
      distance.set(from, distance.get(queue[i])! + 1); towardsFocus.set(from, queue[i]); queue.push(from);
    }
  }
  const roots = [...byStart.keys()].filter(id => (registries.has(id) || !incoming.has(id)) && (!matched || distance.has(id)))
    .sort((a, b) => entryKind(b) - entryKind(a) || Number(usefulCross(byStart.get(b)!)) - Number(usefulCross(byStart.get(a)!))
      || a.localeCompare(b));

  // 每个入口保留一条连贯链。优先注册入口、跨类职责和真正的业务动作；长度只在这些证据相当时区分。
  interface Route { ids: string[]; edges: Edge[]; registered: boolean; cross: boolean; actions: number; matched: boolean; detour: number }
  const compare = (a: Route, b: Route) => Number(b.registered) - Number(a.registered) || a.detour - b.detour || Number(b.cross) - Number(a.cross)
    || Math.min(3, b.actions) - Math.min(3, a.actions) || b.edges.length - a.edges.length;
  const routes: Route[] = [];
  const starts = new Set<string>();
  for (let root of roots.slice(0, 256)) {
    while ((distance.get(root) ?? 0) > maxSteps) root = towardsFocus.get(root)!;
    if (starts.has(root)) continue;
    starts.add(root);
    const start: Route = { ids: [root], edges: [], registered: registries.has(root), cross: false, actions: Number(actionName.test(methods.get(root)!.name)),
      matched: !matched || matched.has(root), detour: 0 };
    let frontier = [start], best: Route | undefined;
    for (let depth = 0; depth < maxSteps && frontier.length; depth++) {
      const variants: Route[] = [];
      for (const route of frontier) {
        let neighbors = byStart.get(route.ids.at(-1)!) ?? [];
        if (!route.matched) neighbors = neighbors.filter(e => (distance.get(e.to) ?? Infinity) <= maxSteps - route.edges.length - 1)
          .sort((a, b) => distance.get(a.to)! - distance.get(b.to)!);
        for (const edge of neighbors.slice(0, 6)) {
          if (route.ids.includes(edge.to) || (route.matched && !matched?.has(edge.to) && accessor.test(edge.to) && !crosses(edge))) continue;
          variants.push({ ...route, ids: [...route.ids, edge.to], edges: [...route.edges, edge],
            cross: route.cross || crosses(edge), actions: route.actions + Number(actionName.test(methods.get(edge.to)!.name)),
            matched: route.matched || !!matched?.has(edge.to), detour: Math.max(route.detour, detours.get(edge)!) });
        }
      }
      variants.sort((a, b) => Number(b.matched) - Number(a.matched) ||
        (!a.matched && !b.matched ? distance.get(a.ids.at(-1)!)! - distance.get(b.ids.at(-1)!)! : 0) || compare(a, b));
      if (variants[0]?.matched && (!best || compare(variants[0], best) < 0)) best = variants[0];
      frontier = variants.slice(0, 3);
    }
    if (best) routes.push(best);
  }
  return routes.sort(compare).slice(0, 3).map(route => ({
    side: 'base', methods: route.ids, sites: route.edges.map(e => e.delta), changedSiteIds: [],
    startsAtGraphRoot: !incoming.has(route.ids[0]),
  }));
}
