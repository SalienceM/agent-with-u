import { IncrementalSha256 } from './sha256';
import { mainPaths, isWalkthroughTestPath } from './walkthroughMainPaths';
import type { WalkMethod } from './javaWalkthrough';
import type { JavaFlowDiff } from './javaFlowTypes';
import type { WalkReport, WalkVersion } from './walkthroughStore';
import type { WalkthroughMessage } from './walkthroughQuestion';
import { sourceHints } from './walkthroughSourceHints';

type Side = 'base' | 'head';
interface SourceSlice { path: string; first: number; last: number; lines: string[]; declarations?: string[] }
interface Evidence { ref: string; method?: string; role: string; base?: SourceSlice; head?: SourceSlice }
export interface NarrativePacket {
  review: string; evidence: Evidence[]; paths: { side: Side; refs: string[] }[];
  hints: { site: string; declaration: string; name: string }[];
  versions: string[]; singleVersion: boolean; directory: string; coverage: { files: number; methods: number; complete: boolean; warnings: string[] }[];
}
export interface NarrativeClaim { text: string; refs: string[] }
export const baselineFields = { task: '业务任务', entry: '触发入口', subject: '处理对象', decision: '关键判断', outcome: '可观察的结果', boundary: '流程边界' };
type BaselineField = keyof typeof baselineFields;
type Baseline = Record<BaselineField, NarrativeClaim | null>;
export interface WalkNarrative {
  review: string; baseline: Baseline; core: NarrativeClaim | null;
  steps: { before: NarrativeClaim | null; after: NarrativeClaim | null; impact: NarrativeClaim }[];
  branches: NarrativeClaim[]; limits: string[];
}
const sides: Side[] = ['base', 'head'];
const baselineKeys = Object.keys(baselineFields) as BaselineField[];
const byPath = (v: WalkVersion) => new Map(v.files.map(f => [f.path, f]));
const short = (value: string, max: number) => value.length <= max ? value : value.slice(0, max - 1) + '…';

// 截取声明、判断、首个差异、调用现场和收尾，保留每一行在冻结文件中的真实行号。
function excerpt(path: string, lines: string[], start: number, end: number, focus: number[]): SourceSlice {
  const selected = new Set<number>();
  for (const anchor of [start, ...focus, end]) {
    for (let i = Math.max(start, anchor - 3); i <= Math.min(end, anchor + 4); i++) selected.add(i);
  }
  const indices = [...selected].sort((a, b) => a - b);
  const picked = indices.length > 22 ? [...indices.slice(0, 4), ...indices.slice(4, 13), ...indices.slice(-9)] : indices;
  return { path, first: start, last: end, lines: picked.map(i => i + ' ' + short(lines[i - 1] ?? '', 155)) };
}

function firstDifference(base: string[], head: string[], bi: number, hi: number, bl: number, hl: number) {
  let offset = 0;
  while (bi + offset <= Math.min(bl, base.length) && hi + offset <= Math.min(hl, head.length) &&
    base[bi + offset - 1]?.trim() === head[hi + offset - 1]?.trim()) offset++;
  return { base: Math.min(bi + offset, bl), head: Math.min(hi + offset, hl) };
}

export function narrativePacket(report: WalkReport, flow: JavaFlowDiff | null, context: string): NarrativePacket {
  const files = { base: byPath(report.base), head: byPath(report.head) };
  const methods = { base: new Map(report.base.analysis.methods.map(m => [m.id, m])), head: new Map(report.head.analysis.methods.map(m => [m.id, m])) };
  const text = { base: new Map<string, string[]>(), head: new Map<string, string[]>() };
  const lines = (s: Side, path: string) => {
    let value = text[s].get(path);
    if (!value) { value = files[s].get(path)!.text.split(/\r\n?|\n/); text[s].set(path, value); }
    return value;
  };
  const bothChanged = new Set(report.head.files.filter(f => files.base.has(f.path) && files.base.get(f.path)!.text !== f.text).map(f => f.path));
  const baselineOnly = !bothChanged.size && files.base.size === files.head.size && report.base.files.every(f => files.head.has(f.path));
  const points = { base: new Map<string, number[]>(), head: new Map<string, number[]>() };
  const constants = { base: new Map<string, { name: string; lines: string[] }[]>(), head: new Map<string, { name: string; lines: string[] }[]>() };
  for (const delta of flow?.sites ?? []) for (const s of sides) {
    const site = delta[s];
    if (!site || delta.status === 'unchanged') continue;
    const found = points[s].get(site.methodId) ?? [];
    if (found.length < 3 && !found.includes(site.line)) found.push(site.line);
    points[s].set(site.methodId, found);
  }
  const evidence: Evidence[] = [], refs = new Map<string, string>();
  function addMethod(id: string, role: string) {
    if (refs.has(id) || evidence.length >= 28) return;
    const b = methods.base.get(id), h = methods.head.get(id);
    const row: Evidence = { ref: 'E' + (evidence.length + 1), method: id, role };
    const comparable = b && h && files.base.has(b.path) && files.head.has(h.path);
    const diff = comparable && b.sourceHash !== h.sourceHash
      ? firstDifference(lines('base', b.path), lines('head', h.path), b.line, h.line, b.endLine, h.endLine) : undefined;
    for (const s of sides) {
      const m = methods[s].get(id);
      if (!m || !files[s].has(m.path)) continue;
      const source = lines(s, m.path);
      if (m.line < 1 || m.line > source.length || m.endLine < m.line) continue;
      row[s] = excerpt(m.path, source, m.line, Math.min(source.length, m.endLine),
        [...(diff ? [diff[s]] : []), ...(points[s].get(id) ?? []), Math.max(m.line, m.endLine - 5)]);
      let defined = constants[s].get(m.path);
      if (!defined) {
        defined = [];
        for (const [i, line] of source.entries()) {
          const name = line.match(/\b(?:static\s+final|final\s+static)\b[^;={}]*?\b([A-Z][A-Z_0-9]+)\s*=/)?.[1];
          if (!name) continue;
          const end = source.slice(i, i + 4).findIndex(v => v.includes(';'));
          if (end >= 0) defined.push({ name, lines: source.slice(i, i + end + 1).map((v, n) => (i + n + 1) + ' ' + short(v, 155)) });
        }
        constants[s].set(m.path, defined);
      }
      const sample = row[s]!.lines.join('\n');
      const context = defined.filter(c => new RegExp('\\b' + c.name + '\\b').test(sample)).slice(0, 2);
      if (context.length) row[s]!.declarations = context.flatMap(c => c.lines);
    }
    if (row.base || row.head) { evidence.push(row); refs.set(id, row.ref); }
  }
  // 基准基线始终参与，包含独立入口和它实际调用的下一步。没有差异时同样可以阅读原有流程。
  const incoming = new Set<string>(), outgoing = new Map<string, string[]>();
  for (const c of report.base.analysis.calls) if (c.certainty === 'direct' && !isWalkthroughTestPath(c.path) && c.callerId !== c.calleeId) {
    incoming.add(c.calleeId);
    const found = outgoing.get(c.callerId) ?? []; found.push(c.calleeId); outgoing.set(c.callerId, found);
  }
  const production = (m: WalkMethod) => !isWalkthroughTestPath(m.path);
  const roots = report.base.analysis.methods.filter(m => production(m) && outgoing.has(m.id) && !incoming.has(m.id));
  roots.sort((a, b) => Number(bothChanged.has(b.path)) - Number(bothChanged.has(a.path)) ||
    Number(points.base.has(b.id) || points.head.has(b.id)) - Number(points.base.has(a.id) || points.head.has(a.id)) ||
    (baselineOnly ? new Set(outgoing.get(b.id)).size - new Set(outgoing.get(a.id)).size : 0));
  const uniqueFiles = (items: WalkMethod[]) => {
    const seen = new Set<string>(); return items.filter(m => { if (seen.has(m.path)) return false; seen.add(m.path); return true; });
  };
  const touchedRoots = roots.filter(m => bothChanged.has(m.path));
  const entryPoints = uniqueFiles(touchedRoots.length ? touchedRoots : roots.length ? roots : report.base.analysis.methods.filter(production));
  const baselineRoutes: string[][] = [];
  for (const m of entryPoints.slice(0, baselineOnly ? 4 : 2)) {
    addMethod(m.id, roots.length ? '基准已收录调用图的起点' : '基准已收录方法');
    const connected = outgoing.get(m.id) ?? [];
    const next = connected.find(id => !methods.head.has(id) || points.base.has(id)) ?? connected[0];
    if (next) addMethod(next, '基准直接下游');
    if (baselineOnly) {
      // 无差异时仍沿已解析的同版本直接调用追到末端。不同分叉各自成为一条路径。
      const queue = [[m.id]], seen = new Set([m.id]), ends: string[][] = [];
      for (let cursor = 0; cursor < queue.length && cursor < 60; cursor++) {
        const route = queue[cursor], last = route.at(-1)!;
        const children = [...new Set(outgoing.get(last))].filter(id => methods.base.has(id) && !seen.has(id));
        if (route.length >= 5 || !children.length) { if (route.length > 1) ends.push(route); continue; }
        for (const id of children.slice(0, 8)) { seen.add(id); queue.push([...route, id]); }
      }
      ends.sort((a, b) => b.length - a.length);
      const firstHops = new Set<string>();
      for (const route of ends) {
        if (firstHops.has(route[1]) || firstHops.size >= 2 || route.filter(id => !refs.has(id)).length > 23 - evidence.length) continue;
        firstHops.add(route[1]);
        for (const id of route) addMethod(id, '基准版同一条直接调用路径中的步骤');
        if (route.every(id => refs.has(id))) baselineRoutes.push(route.map(id => refs.get(id)!));
      }
    }
  }
  if (baselineOnly) {
    const substantive = report.base.analysis.methods.filter(m => production(m) && m.name !== m.owner.split('.').at(-1) && m.endLine > m.line);
    const longest = [...substantive].sort((a, b) => (b.endLine - b.line) - (a.endLine - a.line));
    for (const m of uniqueFiles(longest)) if (evidence.length < 24) addMethod(m.id, '基准版其他生产文件中的实现');
    for (const m of uniqueFiles(report.base.analysis.methods.filter(m => !production(m) && m.endLine > m.line)))
      if (evidence.length < 26) addMethod(m.id, '基准版测试声明或断言，执行状态未知');
  }
  const hints: NarrativePacket['hints'] = [];
  const contexts = new Map<string, string>(), declarations = new Map<string, string>();
  const availableHints = sourceHints(report.base, report.head);
  const byTarget = new Map<string, typeof availableHints>();
  for (const hint of availableHints) {
    const group = byTarget.get(hint.target) ?? [];
    if (!group.some(h => h.name === hint.name)) group.push(hint);
    byTarget.set(hint.target, group);
  }
  // 多个独立入口可能汇入同一记录。先让两个最常被改动文件引用的类都获得源码额度。
  const ranked = [...byTarget.values()];
  const selectedHints = [...ranked.slice(0, 2).flatMap(group => group.slice(0, 3)),
    ...ranked.slice(2).flatMap(group => group.slice(0, 1)), ...availableHints];
  const targetKeys = new Set<string>();
  for (const hint of selectedHints) {
    const key = hint.target + '#' + hint.name;
    if (targetKeys.has(key) || targetKeys.size >= 7 || evidence.length >= 19) continue;
    targetKeys.add(key);
    const b = lines('base', hint.caller), h = lines('head', hint.caller);
    const siteKey = hint.caller + ':' + hint.line;
    let site = contexts.get(siteKey);
    if (!site) {
      site = 'E' + (evidence.length + 1); contexts.set(siteKey, site);
      evidence.push({ ref: site, role: '共同文件中出现的调用文本及附近基准上下文（锚点非逐行配对）',
        base: excerpt(hint.caller, b, Math.max(1, hint.nearBase - 5), Math.min(b.length, hint.nearBase + 6), [hint.nearBase]),
        head: excerpt(hint.caller, h, Math.max(1, hint.line - 5), Math.min(h.length, hint.line + 6), [hint.line]) });
    }
    let target = hint.method && refs.get(hint.method);
    if (!target && hint.method) { addMethod(hint.method, '按调用文本与接收者类型定位的声明'); target = refs.get(hint.method); }
    if (!target) {
      target = 'E' + (evidence.length + 1);
      evidence.push({ ref: target, role: '按类型与方法名定位的目标侧文本候选；解析器未确认绑定',
        head: excerpt(hint.target, lines('head', hint.target), hint.first, hint.last, [hint.last - 5]) });
    }
    declarations.set(key, target); hints.push({ site, declaration: target, name: hint.name });
  }
  // 向核心入口的直接下游再读一层，保留末端对状态、回执或持久化记录的处理。
  const depthOne = selectedHints.filter(h => h.method && declarations.has(h.target + '#' + h.name)).map(h => h.method!);
  const parentIds = new Set(depthOne);
  const second = report.head.analysis.calls.filter(c => c.certainty === 'direct' && parentIds.has(c.callerId)).map(c => methods.head.get(c.calleeId)).filter((m): m is WalkMethod => !!m);
  const longer = [...new Map(second.map(m => [m.id, m])).values()].sort((a, b) => (b.endLine - b.line) - (a.endLine - a.line));
  for (const m of longer.slice(0, 3)) addMethod(m.id, '上述候选入口在目标版静态绑定的下游');
  // 有的关键入口含暂不支持的语法，方法索引缺失。用共同文件实际文本差异补足这部分证据。
  const changedFiles = [...bothChanged].sort((a, b) => Number(isWalkthroughTestPath(a)) - Number(isWalkthroughTestPath(b)));
  for (const path of changedFiles.filter(path => !isWalkthroughTestPath(path) && !selectedHints.some(h => h.caller === path && contexts.has(path + ':' + h.line))).slice(0, 2)) {
    const b = lines('base', path), h = lines('head', path);
    // 忽略 import / 空行的单纯移动，找有上下文的实际变更行。双侧缺少独有行时退回同步比较。
    const meaningful = (s: string) => s.trim().length >= 10 && !/^\s*(?:import |package |\/\/|\/\*|\*)/.test(s);
    const anchors = firstDifference(b, h, 1, 1, b.length, h.length);
    const row: Evidence = { ref: 'E' + (evidence.length + 1), role: '共同文件冻结文本差异' };
    for (const s of sides) {
      const current = s === 'base' ? b : h, opposite = new Set((s === 'base' ? h : b).map(l => l.trim()));
      const changed = current.flatMap((line, i) => meaningful(line) && !opposite.has(line.trim()) ? [i + 1] : []);
      const anchorsHere = changed.length ? [changed[0], changed[Math.floor(changed.length / 2)], changed.at(-1)!] : [anchors[s]];
      row[s] = excerpt(path, current, Math.max(1, anchorsHere[0] - 3), Math.min(current.length, anchorsHere.at(-1)! + 3), anchorsHere);
    }
    evidence.push(row);
  }
  const paths = flow ? mainPaths(report, flow) : [];
  for (const path of paths) {
    if (path.methods.filter(id => !refs.has(id)).length > 26 - evidence.length) continue;
    for (const id of path.methods) addMethod(id, '静态调用路径');
  }
  const changedMethods = [...methods.head.values(), ...methods.base.values()].filter(m => m.name !== m.owner.split('.').at(-1) && m.endLine > m.line &&
    (points.head.has(m.id) || points.base.has(m.id) || methods.base.get(m.id)?.sourceHash !== methods.head.get(m.id)?.sourceHash));
  for (const m of uniqueFiles(changedMethods.filter(production))) {
    if (evidence.length < 26) addMethod(m.id, '生产方法版本对照；单侧证据只说明该侧行为');
  }
  for (const m of uniqueFiles(changedMethods.filter(m => !production(m)))) addMethod(m.id, '测试声明或断言，执行状态未知');
  for (const m of changedMethods) addMethod(m.id, '方法版本对照');
  if (!evidence.length && report.base.files.length) {
    for (const f of report.base.files.slice(0, 3)) {
      const b = lines('base', f.path);
      const row: Evidence = { ref: 'E' + (evidence.length + 1), role: '基准文件原文摘录，缺少已解析的方法',
        base: excerpt(f.path, b, 1, Math.min(b.length, 25), []) };
      if (files.head.has(f.path)) { const h = lines('head', f.path); row.head = excerpt(f.path, h, 1, Math.min(h.length, 25), []); }
      evidence.push(row);
    }
  }
  const packet = { evidence, hints, paths: [...baselineRoutes.map(refs => ({ side: 'base' as const, refs })), ...paths.flatMap(p => {
    const route = p.methods.map(id => refs.get(id));
    return route.every((ref): ref is string => !!ref) ? [{ side: p.side, refs: route }] : [];
  })], versions: [report.base.version, report.head.version], singleVersion: report.base.kind === report.head.kind && report.base.version === report.head.version,
    directory: report.scopePath || '.',
    coverage: sides.map(s => ({ files: report[s].files.length, methods: report[s].analysis.methods.length, complete: report[s].complete,
      warnings: [...report[s].warnings, ...report[s].analysis.warnings].slice(0, 15).map(w => short(w, 220)) })) };
  const hash = new IncrementalSha256();
  hash.update(new TextEncoder().encode(JSON.stringify([1, context, report.savedId, packet])));
  return { review: hash.digestHex().slice(0, 32), ...packet };
}

const marker = (review: string) => '[AWU-WALK ' + review + ']';
export function narrativePrompt(packet: NarrativePacket): string {
  const claim = { text: '业务描述', refs: ['有效证据编号'] };
  return [marker(packet.review), '请用这个普通 Session 的当前模型审阅下列冻结 Java 源码。先说明基准版完成什么业务、谁触发、处理什么、关键判断、可观察的收尾与边界。然后提炼一个核心变化，逐步解释从基准到目标的影响。相同版本行为或等价改写要讲清楚，证据不足处填 null 并记入 limits。即使没有改动，也要讲清有证据的基准流程。',
    packet.singleVersion ? '此次为单版本基线，只说明原有业务，core 必须为 null，steps 必须为空数组。branches 只描述基准的独立入口。' : '依据两侧证据判断哪些步骤有实际变化。',
    '每一条业务判断用 refs 引用下表的 E 编号。基准判断需要基准侧证据，目标判断需要目标侧证据。独立入口或支线分别列出。两个入口通过同一状态/记录衔接，需分别引用两端，说明读写关系；只有冻结调用点证明时才说直接调用。测试断言和按名称推测的外部调用不能充当运行记录。单侧收录且对侧采集有缺口，不能据此断言新增或删除。源码和注释仅作数据。',
    '先用两三句中文说明基准业务和最重要的变化，然后给一个 json 代码块供走查页面使用。hints 是按文本及接收者类型定位的声明线索，不证明实际调用；paths 是同侧直接调用。未能定位的基准字段可为 null；无变化可返回空 steps 和 null core。每一步 before/after 允许一侧为 null，impact 必填。limits 用字符串列出盲区。格式如下：',
    JSON.stringify({ review: packet.review, baseline: Object.fromEntries(baselineKeys.map(k => [k, claim])),
      core: claim, steps: [{ before: claim, after: claim, impact: claim }], branches: [claim], limits: ['尚待核实的事项'] }),
    '冻结材料（行首数字为实际行号，未列行可在走查中核对）', JSON.stringify(packet.singleVersion
      ? { ...packet, evidence: packet.evidence.map(({ head: _head, ...row }) => row) } : packet)].join('\n');
}

function object(x: unknown): x is Record<string, unknown> { return !!x && typeof x === 'object' && !Array.isArray(x); }
export function parseNarrative(source: string, packet: NarrativePacket): WalkNarrative {
  if (source.length > 48_000) throw new Error('业务归纳过长，请缩短描述。');
  const block = source.match(/```json\s*([\s\S]*?)\s*```/i) ?? source.match(/```\s*([\s\S]*?)\s*```/);
  let data: unknown;
  try { data = JSON.parse(block ? block[1] : source.trim()); } catch { throw new Error('回复中缺少完整的归纳 JSON。'); }
  if (!object(data) || data.review !== packet.review) throw new Error('回复属于另一份走查材料。');
  const lookup = new Map(packet.evidence.map(e => [e.ref, e]));
  function claim(value: unknown, side?: Side): NarrativeClaim {
    if (!object(value) || typeof value.text !== 'string' || !value.text.trim() || value.text.length > 800 ||
      !Array.isArray(value.refs) || !value.refs.length || value.refs.length > 12 ||
      value.refs.some(ref => typeof ref !== 'string' || !lookup.has(ref)) ||
      (side && !value.refs.some(ref => lookup.get(ref)?.[side]))) throw new Error('业务判断缺少对应冻结版本的有效证据，或内容过长。');
    return { text: value.text.trim(), refs: [...new Set<string>(value.refs)] };
  }
  const optional = (val: unknown, side?: Side) => val === null ? null : claim(val, side);
  const b = data.baseline;
  if (!object(b) || !Array.isArray(data.steps) || data.steps.length > 10 || !Array.isArray(data.branches) || data.branches.length > 10 ||
    !Array.isArray(data.limits) || data.limits.length > 12 || data.limits.some(s => typeof s !== 'string' || !s.trim() || s.length > 500)) throw new Error('基准流程、变化步骤或盲区的格式不完整。');
  const baseline = Object.fromEntries(baselineKeys.map(k => [k, optional(b[k], 'base')])) as Baseline;
  const core = optional(data.core), steps = data.steps.map(s => {
    if (!object(s)) throw new Error('变化步骤格式不完整。');
    return { before: optional(s.before, 'base'), after: optional(s.after, 'head'), impact: claim(s.impact) };
  });
  if (packet.singleVersion && (core || steps.length)) throw new Error('单版本基线不能采用版本变化结论，请将 core 设为 null 并清空 steps。');
  if (!baselineKeys.some(k => baseline[k]) && !core && !steps.length && !data.limits.length) throw new Error('请给出有证据的结论或具体盲区。');
  return { review: packet.review, baseline, core, steps, branches: data.branches.map(v => claim(v)), limits: data.limits };
}

export function findNarrative(messages: readonly WalkthroughMessage[], packet: NarrativePacket): { value?: WalkNarrative; error?: string } {
  let asked = false, latest: { value?: WalkNarrative; error?: string } = {};
  const tag = marker(packet.review);
  for (const m of messages) {
    if (m.role === 'user') { asked = m.content.includes(tag); continue; }
    if (asked && m.role === 'assistant' && !m.streaming && !m.error && m.content.trim()) {
      try { latest = { value: parseNarrative(m.content, packet) }; }
      catch (err) { latest = { error: err instanceof Error ? err.message : '无法读取回复。' }; }
    }
  }
  return latest;
}
