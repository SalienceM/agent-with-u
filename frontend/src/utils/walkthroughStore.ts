import type { JavaAnalysis, WalkSource } from './javaWalkthrough';
import type { WalkFlowGroup } from './walkFlowGroups';
import type { JavaFlowDiff } from './javaFlow';
import type { WalkNarrative } from './walkthroughNarrative';

export type WalkVersionKind = 'commit' | 'worktree';
export interface WalkVersion {
  version: string; kind: WalkVersionKind; files: WalkSource[];
  /** 此次采集确认在本侧缺失的比较路径。老快照只凭对侧截断不能判断文件增删。 */
  absentPaths?: string[];
  analysis: JavaAnalysis; warnings: string[]; complete: boolean;
}
export interface WalkReport {
  base: WalkVersion; head: WalkVersion; scopePath?: string; storageWarning?: string;
  savedId?: string; savedAt?: number; flow?: JavaFlowDiff; flowError?: string;
}
export const isBaselineWalk = ({ base, head }: Pick<WalkReport, 'base' | 'head'>) =>
  base.kind === head.kind && base.version === head.version;
export interface SavedWalk {
  id: string; base: string; head: string; baseKind: WalkVersionKind; headKind: WalkVersionKind; savedAt: number; scopePath?: string;
}
interface StoredWalk extends SavedWalk {
  scope: string; baseKey: string; headKey: string;
  baseAbsentPaths?: string[]; headAbsentPaths?: string[];
}

export interface SavedWalkGroups { revision: number; groups: WalkFlowGroup[] }
export interface SavedWalkNarrative { revision: number; narrative: WalkNarrative }

function readAnnotation<T>(scope: string, key: string, signal: AbortSignal): Promise<T | undefined> {
  return transaction('readonly', signal, (tx, done) => {
    const req = tx.objectStore('versions').get([scope, key]);
    req.onsuccess = () => done(req.result);
  });
}

export const readWalkGroups = (scope: string, id: string, signal: AbortSignal) =>
  readAnnotation<SavedWalkGroups>(scope, 'groups:' + id, signal);
export const readWalkNarrative = (scope: string, id: string, signal: AbortSignal) =>
  readAnnotation<SavedWalkNarrative>(scope, 'narrative:' + id, signal);

async function writeAnnotation(scope: string, pairId: string, key: string, value: SavedWalkGroups | SavedWalkNarrative,
  signal: AbortSignal, savedAt?: number): Promise<number> {
  const result = await transaction<number | 'expired' | 'stale'>('readwrite', signal, (tx, done) => {
    // 检查报告和修订号、写入分组都在同一事务，避免跨窗口覆盖或孤立记录。
    const pair = tx.objectStore('pairs').get([scope, pairId]);
    pair.onsuccess = () => {
      if (!pair.result) { done('expired'); return; }
      if (savedAt !== undefined && pair.result.savedAt !== savedAt) { done('stale'); return; }
      const versions = tx.objectStore('versions');
      const storageKey = [scope, key + pairId], req = versions.get(storageKey);
      req.onsuccess = () => {
        if ((req.result?.revision ?? 0) !== value.revision - 1) { done('stale'); return; }
        versions.put(value, storageKey);
        done(value.revision);
      };
    };
  });
  if (result === 'expired') throw new Error('此报告已从本设备历史移出，请重新打开对应版本走查。');
  if (result === 'stale') throw new Error('报告或已保存的内容发生变化，请重新打开此报告。');
  return result;
}

export const writeWalkGroups = (scope: string, id: string, groups: WalkFlowGroup[], expected: number, signal: AbortSignal) =>
  writeAnnotation(scope, id, 'groups:', { revision: expected + 1, groups }, signal);
export const writeWalkNarrative = (scope: string, id: string, savedAt: number, narrative: WalkNarrative, expected: number, signal: AbortSignal) =>
  writeAnnotation(scope, id, 'narrative:', { revision: expected + 1, narrative }, signal, savedAt);

const recentLimit = 5;

async function transaction<T>(mode: IDBTransactionMode, signal: AbortSignal,
  run: (tx: IDBTransaction, done: (value: T) => void) => void): Promise<T> {
  signal.throwIfAborted();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('awu-code-walkthrough-v1', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('versions');
      const pairs = req.result.createObjectStore('pairs', { keyPath: ['scope', 'id'] });
      pairs.createIndex('scope', 'scope');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['versions', 'pairs'], mode);
      let result: T;
      const cancel = () => { try { tx.abort(); } catch { /* 事务可能已经提交。 */ } };
      signal.addEventListener('abort', cancel, { once: true });
      tx.oncomplete = () => { signal.removeEventListener('abort', cancel); resolve(result); };
      tx.onabort = () => { signal.removeEventListener('abort', cancel); reject(signal.reason ?? tx.error ?? new Error('走查记录不可用')); };
      try { run(tx, value => { result = value; }); }
      catch (error) { cancel(); reject(error); }
    });
  } finally { db.close(); }
}

function recent(pairs: IDBObjectStore, scope: string, done: (rows: StoredWalk[]) => void) {
  const req = pairs.index('scope').getAll(scope);
  req.onsuccess = () => done((req.result as StoredWalk[]).sort((a, b) => b.savedAt - a.savedAt || a.id.localeCompare(b.id)));
}

export const savedWalks = (scope: string, signal: AbortSignal) =>
  transaction<SavedWalk[]>('readonly', signal, (tx, done) => recent(tx.objectStore('pairs'), scope, done));

export function loadWalk(scope: string, id: string | null, signal: AbortSignal): Promise<WalkReport | null> {
  return transaction('readonly', signal, (tx, done) => {
    const versions = tx.objectStore('versions');
    recent(tx.objectStore('pairs'), scope, rows => {
      const pair = id === null ? rows[0] : rows.find(row => row.id === id);
      if (!pair) { done(null); return; }
      const base = versions.get([scope, pair.baseKey]);
      const head = versions.get([scope, pair.headKey]);
      const flow = versions.get([scope, 'flow:' + pair.id]);
      flow.onsuccess = () => {
        if (!base.result || !head.result) { tx.abort(); return; }
        done({ base: { ...base.result, absentPaths: pair.baseAbsentPaths }, head: { ...head.result, absentPaths: pair.headAbsentPaths },
          scopePath: pair.scopePath, savedId: pair.id, savedAt: pair.savedAt, flow: flow.result });
      };
    });
  });
}

const versionKey = (path: string, kind: WalkVersionKind, version: string) => JSON.stringify([path, kind, version]);

export const loadWalkCommit = (scope: string, ref: string, path: string, signal: AbortSignal) =>
  transaction<WalkVersion | undefined>('readonly', signal, (tx, done) => {
    const req = tx.objectStore('versions').get([scope, versionKey(path, 'commit', ref)]);
    req.onsuccess = () => done(req.result);
  });

export function saveWalkSnapshot(scope: string, report: WalkReport, runId: string, signal: AbortSignal) {
  // 不完整采集不能占用完整提交或工作区快照的缓存标识。
  const scopePath = report.scopePath || '';
  const key = (v: WalkVersion) => versionKey(scopePath, v.kind, v.version) + (v.complete ? '' : ':' + runId);
  const baseKey = key(report.base), headKey = key(report.head);
  const id = JSON.stringify([baseKey, headKey]);
  return transaction<Pick<StoredWalk, 'id' | 'savedAt'>>('readwrite', signal, (tx, done) => {
    const versions = tx.objectStore('versions'), pairs = tx.objectStore('pairs');
    recent(pairs, scope, rows => {
      const pair: StoredWalk = { scope, scopePath, id, baseKey, headKey, base: report.base.version, head: report.head.version,
        baseAbsentPaths: report.base.absentPaths, headAbsentPaths: report.head.absentPaths,
        baseKind: report.base.kind, headKind: report.head.kind, savedAt: Math.max(Date.now(), (rows[0]?.savedAt ?? 0) + 1) };
      const next = [pair, ...rows.filter(row => row.id !== id)];
      const retained = new Set(next.slice(0, recentLimit).flatMap(row => [row.baseKey, row.headKey]));
      versions.put(report.base, [scope, baseKey]);
      versions.put(report.head, [scope, headKey]);
      if (report.flow) versions.put(report.flow, [scope, 'flow:' + id]);
      pairs.put(pair);
      for (const old of next.slice(recentLimit)) {
        pairs.delete([scope, old.id]);
        versions.delete([scope, 'flow:' + old.id]);
        versions.delete([scope, 'groups:' + old.id]);
        versions.delete([scope, 'narrative:' + old.id]);
        for (const v of [old.baseKey, old.headKey]) if (!retained.has(v)) versions.delete([scope, v]);
      }
      done({ id, savedAt: pair.savedAt });
    });
  });
}

export const saveWalk = async (scope: string, report: WalkReport, runId: string, signal: AbortSignal) =>
  (await saveWalkSnapshot(scope, report, runId, signal)).id;

export function saveWalkFlow(scope: string, id: string, flow: JavaFlowDiff, signal: AbortSignal) {
  return transaction<void>('readwrite', signal, (tx, done) => {
    const retained = tx.objectStore('pairs').getKey([scope, id]);
    retained.onsuccess = () => {
      if (retained.result === undefined) { tx.abort(); return; }
      tx.objectStore('versions').put(flow, [scope, 'flow:' + id]);
      done();
    };
  });
}
