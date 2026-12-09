import type { JavaAnalysis, WalkSource } from './javaWalkthrough';

export type WalkVersionKind = 'commit' | 'worktree';
export interface WalkVersion {
  version: string; kind: WalkVersionKind; files: WalkSource[];
  analysis: JavaAnalysis; warnings: string[]; complete: boolean;
}
export interface WalkReport { base: WalkVersion; head: WalkVersion; scopePath?: string; storageWarning?: string }
export interface SavedWalk {
  id: string; base: string; head: string; baseKind: WalkVersionKind; headKind: WalkVersionKind; savedAt: number; scopePath?: string;
}
interface StoredWalk extends SavedWalk { scope: string; baseKey: string; headKey: string }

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
      head.onsuccess = () => {
        if (!base.result || !head.result) { tx.abort(); return; }
        done({ base: base.result, head: head.result, scopePath: pair.scopePath });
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

export function saveWalk(scope: string, report: WalkReport, runId: string, signal: AbortSignal) {
  // 不完整采集不能占用完整提交或工作区快照的缓存标识。
  const scopePath = report.scopePath || '';
  const key = (v: WalkVersion) => versionKey(scopePath, v.kind, v.version) + (v.complete ? '' : ':' + runId);
  const baseKey = key(report.base), headKey = key(report.head);
  const id = JSON.stringify([baseKey, headKey]);
  return transaction<void>('readwrite', signal, (tx, done) => {
    const versions = tx.objectStore('versions'), pairs = tx.objectStore('pairs');
    recent(pairs, scope, rows => {
      const pair: StoredWalk = { scope, scopePath, id, baseKey, headKey, base: report.base.version, head: report.head.version,
        baseKind: report.base.kind, headKind: report.head.kind, savedAt: Math.max(Date.now(), (rows[0]?.savedAt ?? 0) + 1) };
      const next = [pair, ...rows.filter(row => row.id !== id)];
      const retained = new Set(next.slice(0, recentLimit).flatMap(row => [row.baseKey, row.headKey]));
      versions.put(report.base, [scope, baseKey]);
      versions.put(report.head, [scope, headKey]);
      pairs.put(pair);
      for (const old of next.slice(recentLimit)) {
        pairs.delete([scope, old.id]);
        for (const v of [old.baseKey, old.headKey]) if (!retained.has(v)) versions.delete([scope, v]);
      }
      done();
    });
  });
}
