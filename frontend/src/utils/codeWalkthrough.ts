import { api, getCurrentUserProfile, getPreviewIdentity } from '../api';
import type { JavaAnalysis, WalkSource } from './javaWalkthrough';
import { uuid } from './uuid';
import { loadWalk, loadWalkCommit, savedWalks, saveWalk, type WalkReport, type WalkVersion } from './walkthroughStore';

export type { WalkVersion, WalkReport, SavedWalk } from './walkthroughStore';

function reviewScope(sessionId: string, execKey: string, workingDir: string, signal: AbortSignal) {
  const { userId, realm } = getCurrentUserProfile();
  const original = getPreviewIdentity();
  if (!sessionId || !execKey || !workingDir || userId !== original.owner) throw new Error('无法确定走查所属工作区');
  const key = JSON.stringify([original.mode, original.realm, userId, execKey, sessionId, workingDir]);
  const current = () => {
    const now = getPreviewIdentity();
    return now.epoch === original.epoch && now.owner === userId && now.realm === original.realm
      && now.mode === original.mode && getCurrentUserProfile().userId === userId && getCurrentUserProfile().realm === realm;
  };
  const check = () => { signal.throwIfAborted(); if (!current()) throw new Error('走查所属工作区已切换'); };
  check();
  return { key, current, check };
}

function analyze(files: WalkSource[], signal: AbortSignal): Promise<JavaAnalysis> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./javaWalkthrough.worker.ts', import.meta.url), { type: 'module' });
    const finish = () => { worker.terminate(); clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { finish(); reject(signal.reason); };
    const timer = setTimeout(() => { finish(); reject(new Error('Java 调用分析超时')); }, 45_000);
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => { finish(); reject(new Error('本地 Java 分析器运行失败')); };
    worker.onmessage = ({ data }) => {
      finish();
      if (data?.analysis) resolve(data.analysis);
      else reject(new Error(data?.error ?? '未收到 Java 调用分析结果'));
    };
    try { worker.postMessage(files); } catch (error) { finish(); reject(error); }
  });
}

export async function listSavedCodeWalkthroughs(sessionId: string, execKey: string, workingDir: string, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const list = await savedWalks(scope.key, signal);
  scope.check();
  return list;
}

async function readReport(sessionId: string, execKey: string, workingDir: string, id: string | null, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const report = await loadWalk(scope.key, id, signal);
  scope.check();
  return report;
}

export const readLastCodeWalkthrough = (sessionId: string, execKey: string, workingDir: string, signal: AbortSignal) =>
  readReport(sessionId, execKey, workingDir, null, signal);

export const readSavedCodeWalkthrough = (sessionId: string, execKey: string, workingDir: string, id: string, signal: AbortSignal) =>
  readReport(sessionId, execKey, workingDir, id, signal);

export async function runCodeWalkthrough(sessionId: string, execKey: string, workingDir: string,
  baseRef: string, headRef: string, signal: AbortSignal, directory = ''): Promise<WalkReport> {
  if (baseRef === headRef) throw new Error('请选择两个不同的版本');
  const scopePath = directory.trim().replace(/\\/g, '/').replace(/\/$/, '');
  if ((!scopePath && directory.trim()) || (scopePath && scopePath.split('/').some(part => !part || /^(?:\.|\.\.|\.git)$/i.test(part)))) {
    throw new Error('请填写工作区内的相对子目录，例如 src/main/java');
  }
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const docs = await api.workspaceDocuments(sessionId, execKey, workingDir, scope.current);
  const collect = async (ref: string): Promise<WalkVersion> => {
    scope.check();
    const id = uuid();
    // 取消仍使用同一执行端和请求号；取消后即使旧读取返回也不会写进历史。
    const cancel = () => { void docs.cancelSearch(id).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    let source;
    try { source = await docs.walkthroughSources(ref, id, scopePath); }
    finally { signal.removeEventListener('abort', cancel); }
    scope.check();
    if (source.complete && source.kind === 'commit') {
      const old = await loadWalkCommit(scope.key, ref, scopePath, signal).catch(() => undefined);
      scope.check();
      if (old && old.files.length === source.files.length && old.files.every((file, i) =>
        file.path === source.files[i].path && file.text === source.files[i].text)) return old;
    }
    return { ...source, analysis: await analyze(source.files, signal) };
  };
  // 每次处理一侧，避免两边同时占用执行端读取额度与前端语法树内存。
  const base = await collect(baseRef);
  const head = await collect(headRef);
  scope.check();
  const report: WalkReport = { base, head, scopePath };
  try { await saveWalk(scope.key, report, uuid(), signal); }
  catch { scope.check(); report.storageWarning = '本设备暂时无法保存走查记录，本次结果仅在当前视图可用。'; }
  scope.check();
  return report;
}
