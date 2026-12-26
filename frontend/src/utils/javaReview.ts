import { readWorkbenchCapabilities, type WorkbenchCall, type WorkbenchTarget, type WorkspaceIdentity } from './sessionWorkbench';

export const sides = ['base', 'head'] as const;
export type Side = typeof sides[number];
export type Origin = { side: Side; file: string; line: number };
export interface ReviewComment extends Origin { text: string; createdAt: number }
export interface Method {
  flow?: { from: number; to: number; kind: string }[];
  id: string; name: string; owner: string; file: string; line: number; end: number; bodyHash: string;
  entry?: string; blockHash?: string; unknowns?: string[]; candidates?: string[];
  calls: { target: string; line: number; context?: string }[];
  features: { kind: string; value: string; line: number; file?: string; end?: number; sqlHash?: string; context?: string }[];
  steps: { kind: string; label: string; line: number; end?: number; depth?: number; target?: string; context?: string }[];
}
export interface Entry {
  id: string; label: string; status: 'added' | 'removed' | 'changed' | 'unchanged' | 'unknown';
  before: string[]; after: string[]; reasons: string[]; readsBefore: string[]; readsAfter: string[];
  writesBefore: string[]; writesAfter: string[]; featuresBefore: string[]; featuresAfter: string[];
  featuresAdded: string[]; featuresRemoved: string[]; changes: string[];
  coverageUnknown?: boolean; addedWrites?: string[];
  existingWrites?: string[]; addedDaoCalls?: CallSite[]; existingDaoCalls?: CallSite[];
  ruleReasons?: Record<'R01' | 'R02' | 'R03', string>; truncatedAt?: Partial<Record<Side, string>>;
  rules: { R01: string; R02: string; R03: string };
}
export interface Snapshot {
  files?: string[];
  featureSchema?: number; factId?: string; incomplete?: boolean; incompleteFiles?: string[];
  id: string; ref: string; commit: string; methods: Method[]; diagnostics: string[];
  jdk?: string; targetCommit?: string; inputGaps?: { path: string; reason: string }[];
  workspace?: { includeUntracked?: boolean; untracked?: string[]; staged?: string[]; unstaged?: string[]; deleted?: string[] };
}
export interface CallSite { caller: string; target: string; line: number; side: Side }
export type CallDiff = Record<'added' | 'removed' | 'unknown', CallSite[]>;
export interface ReviewPolicy { readOnlyEntries?: string[]; serviceOnlyEntries?: string[]; daoMethods?: string[] }
export interface Review {
  formatOnly?: string[];
  lineStats?: [file: string, added: number, deleted: number][];
  moves?: { fromId: string; targets: string[]; total: number; confidence: 'candidate' | 'unique' | 'exact' }[];
  lineGaps?: (Origin & { end: number; reason: string })[];
  catalogRevision?: string; baseline?: { version: string; generation: number };
  callDiff?: CallDiff; unreachedMethods?: string[];
  reviewId: string; base: Snapshot; head: Snapshot; entries: Entry[];
  changedFiles: string[]; unmappedFiles: string[]; diagnostics: string[]; policy?: ReviewPolicy;
}
export interface SavedReview { reviewId: string; base: string; head: string; createdAt: number; total: number; affected: number }
export interface Job {
  reuse?: { sides: string[]; reused: number; recalculated: number; reason: string; method: string };
  requestId: string; state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  phase: string; reviewId?: string; error?: string;
}
export interface StartRequest extends ReviewPolicy {
  requestId: string; base: string; head: string; includeUntracked: boolean; mergeBase: boolean;
  rerun?: { reviewId: string; method: string };
}
export const activeJob = (job?: Job) => job?.state === 'running' || job?.state === 'queued';
export const shortRef = (ref: string) => ref === 'WORKTREE' ? '工作区' : ref.slice(0, 10);
const invalid = () => new Error('执行端返回的走查数据不完整或与本次请求不符');
function validateJob(job: Job, id: string): Job {
  if (!job || !id || job.requestId !== id || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(job.state)
    || (job.state === 'succeeded' && !job.reviewId)) throw invalid();
  return job;
}

export class JavaReviewClient {
  private constructor(private target: WorkbenchTarget, private identity: WorkspaceIdentity,
    private call: WorkbenchCall, private current: () => boolean) {}

  static async connect(target: WorkbenchTarget, call: WorkbenchCall, current: () => boolean) {
    const caps = await readWorkbenchCapabilities(target, call, current);
    if (!caps.identity || caps.capabilities.javaReview !== 1) throw new Error('当前执行端未启用 Java 架构走查');
    return new JavaReviewClient(target, caps.identity, call, current);
  }

  private async request(action: string, payload: object = {}) {
    if (!this.current()) throw new Error('走查所属工作区已切换');
    const result = await this.call(this.target.executor, 'javaReview',
      [this.target.session, JSON.stringify(this.identity), JSON.stringify({ ...payload, action })], 30000);
    if (!this.current()) throw new Error('工作区已切换，已忽略旧走查响应');
    const row = typeof result === 'string' ? JSON.parse(result) : result;
    if (row?.status === 'error') throw Object.assign(new Error(row.message || row.reasonCode || '走查请求失败'), { reasonCode: row.reasonCode });
    if (row?.status !== 'ok') throw invalid();
    return row;
  }

  private async collect<T>(action: 'list' | 'comments', initial: Record<string, any>, args: object) {
    const items: T[] = [];
    const key = action === 'list' ? 'reviews' : 'comments';
    let row = initial, offset = 0;
    while (true) {
      if (!Array.isArray(row[key])) throw invalid();
      for (const value of row[key]) items.push(value);
      if (row.nextOffset == null) return items;
      if (!Number.isSafeInteger(row.nextOffset) || row.nextOffset <= offset) throw invalid();
      offset = row.nextOffset;
      row = await this.request(action, { ...args, offset });
    }
  }

  async list(): Promise<{ reviews: SavedReview[]; job?: Job; readOnly?: boolean }> {
    const result = await this.request('list');
    if (result.job) validateJob(result.job, result.job.requestId);
    return { reviews: await this.collect<SavedReview>('list', result, {}), job: result.job, readOnly: result.readOnly === true };
  }

  async start(payload: StartRequest): Promise<Job> {
    return validateJob(await this.request('start', payload), payload.requestId);
  }

  extension<T = any>(action: string, reviewId: string, payload: object = {}): Promise<T> {
    if (!['governance', 'features', 'assistant'].includes(action)) throw invalid();
    return this.request(action, { ...payload, reviewId });
  }

  async job(action: 'status' | 'cancel', requestId: string): Promise<Job> {
    return validateJob(await this.request(action, { requestId }), requestId);
  }

  async get(reviewId: string, current: () => boolean): Promise<Review> {
    // 先拼齐同一版本的全部分页，再向视图提供反向索引。分页失败不能算作方法缺失。
    let offset = 0, review: Review | undefined;
    do {
      const result = await this.request('get', { reviewId, offset });
      if (!current()) throw new Error('走查版本已切换');
      const page = result.review as Review;
      if (page?.reviewId !== reviewId || !sides.every(side => Array.isArray(page[side]?.methods)
        && (page[side].files === undefined || Array.isArray(page[side].files) &&
          page[side].files!.every(path => typeof path === 'string' && path.length > 0)))) throw invalid();
      if (page.formatOnly !== undefined && (!Array.isArray(page.formatOnly)
        || !page.formatOnly.every(path => typeof path === 'string' && path.length > 0))) throw invalid();
      if (page.lineStats !== undefined && (!Array.isArray(page.lineStats) || !page.lineStats.every(stat =>
        Array.isArray(stat) && stat.length === 3 && typeof stat[0] === 'string' && !!stat[0]
        && Number.isSafeInteger(stat[1]) && stat[1] >= 0 && Number.isSafeInteger(stat[2]) && stat[2] >= 0))) throw invalid();
      if (!review) {
        if (![page.entries, page.changedFiles, page.unmappedFiles, page.diagnostics].every(Array.isArray)) throw invalid();
        review = page;
      } else {
        if (page.formatOnly) (review.formatOnly ??= []).push(...page.formatOnly);
        if (page.lineStats) (review.lineStats ??= []).push(...page.lineStats);
        for (const side of sides) {
          if (page[side].id && page[side].id !== review[side].id) throw invalid();
          for (const method of page[side].methods) review[side].methods.push(method);
          if (page[side].files) {
            const paths = review[side].files ??= [];
            for (const path of page[side].files!) paths.push(path);
          }
        }
      }
      if (result.nextOffset == null) break;
      if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) throw invalid();
      offset = result.nextOffset;
    } while (true);
    return review;
  }

  // 目录统计和用户点开的源码共用同一份在途读取。请求结束即释放，不在客户端缓存源码。
  private readonly reading = new Map<string, Promise<string | null>>();

  async source(reviewId: string, side: Side, file: string): Promise<string | null> {
    const key = JSON.stringify([reviewId, side, file]);
    const pending = this.reading.get(key);
    if (pending) return pending;
    const read = this.readSource(reviewId, side, file);
    this.reading.set(key, read);
    try { return await read; }
    finally { this.reading.delete(key); }
  }

  private async readSource(reviewId: string, side: Side, file: string): Promise<string | null> {
    try {
      const row = await this.request('source', { reviewId, side, file });
      if (typeof row.text !== 'string') throw invalid();
      return row.text;
    } catch (error) {
      if ((error as { reasonCode?: string })?.reasonCode === 'file_missing') return null;
      throw error;
    }
  }

  async comments(reviewId: string, add?: Origin & { requestId: string; text: string }): Promise<ReviewComment[]> {
    const row = await this.request(add ? 'comment' : 'comments', { reviewId, ...add });
    return this.collect<ReviewComment>('comments', row, { reviewId });
  }
}

export const affected = (e: Entry) => ['added', 'removed', 'changed'].includes(e.status);
export const pendingChange = (e: Entry) => e.status === 'unknown' && !!e.changes?.length;
// 即使工程依赖不完整，也先让走查人看到有变化证据的入口。保持原判定和统计口径。
export function reviewFocus(entries: Entry[]): Entry | undefined {
  return entries.find(e => e.rules?.R01 === 'BLOCK' || e.rules?.R02 === 'BLOCK')
    || entries.find(affected) || entries.find(pendingChange) || entries[0];
}
export const methodLabel = (id: string) => id.split('(')[0].split('.').pop()!.replace('#', '.');

export function indexMethods(snapshot: Snapshot) {
  const methods = new Map(snapshot.methods.map(m => [m.id, m]));
  const callers = new Map<string, { id: string; line: number }[]>();
  for (const method of methods.values()) {
    for (const call of method.calls) {
      const values = callers.get(call.target) || [];
      values.push({ id: method.id, line: call.line });
      callers.set(call.target, values);
    }
  }
  return { methods, callers };
}
export type Index = ReturnType<typeof indexMethods>;
export type Graph = Record<Side, Index>;

// 单侧遍历且每个方法只访问一次，保留调用点明细，递归在路径视图显示回边。
export function reachable(index: Index, start: string, upstream = false): Set<string> {
  const seen = new Set<string>();
  if (!index.methods.has(start)) return seen;
  const pending = [start];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (upstream) {
      for (const caller of index.callers.get(id) || []) pending.push(caller.id);
    } else {
      for (const call of index.methods.get(id)?.calls || []) if (index.methods.has(call.target)) pending.push(call.target);
    }
  }
  return seen;
}

export function featureChange(entry: Entry, filter: string) {
  const has = (items: string[], kind: string) => items.some(x => x.split(':')[0] === kind);
  switch (filter) {
    case 'changed': return affected(entry);
    case 'pendingChange': return pendingChange(entry);
    case 'added': case 'removed': return entry.status === filter;
    case 'unknown': return entry.status === 'unknown' || !!entry.coverageUnknown;
    case 'writes': return addedWrites(entry).length > 0;
    case 'unlock': return has(entry.featuresRemoved, 'LOCK');
    case 'parallel': return has(entry.featuresAdded, 'PARALLEL');
    case 'loop': return has(entry.featuresAdded, 'LOOP') || has(entry.featuresRemoved, 'LOOP');
    default: return true;
  }
}

export function addedWrites(entry: Entry): string[] {
  // 新分析器会单独评估两侧的证据。历史报告在解析有缺口时不可从差集推断新增。
  if (entry.addedWrites) return entry.addedWrites;
  if (entry.coverageUnknown || entry.status === 'unknown' || entry.reasons.some(v => /待核实|未解析/.test(v))) return [];
  const previous = new Set(entry.writesBefore);
  return entry.writesAfter.filter(v => !previous.has(v));
}

// 按相同直接调用集合收拢入口，仅作为排版。多目标不凭“第一条调用”臆测唯一主线。
export function groupEntries(entries: Entry[], graph: Graph) {
  type Group = { key: string; entries: Entry[]; before: string[]; after: string[] };
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const direct = (side: Side) => [...new Set((graph[side].methods.get(entry.id)?.calls || []).map(c => c.target))].sort();
    const before = direct('base'), after = direct('head');
    const key = before.length + after.length ? JSON.stringify([before, after]) : entry.id;
    const group = groups.get(key) || { key, entries: [], before, after };
    group.entries.push(entry);
    groups.set(key, group);
  }
  const priority = (group: Group) => group.entries.some(affected) ? 2 : group.entries.some(pendingChange) ? 1 : 0;
  return [...groups.values()].sort((a, b) => priority(b) - priority(a));
}
