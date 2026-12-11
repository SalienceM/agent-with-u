import { api, getCurrentUserProfile, getPreviewIdentity } from '../api';
import type { JavaAnalysis, WalkSource } from './javaWalkthrough';
import type { JavaFlowDiff } from './javaFlow';
import { uuid } from './uuid';
import type { WalkFlowGroup } from './walkFlowGroups';
import { loadWalk, loadWalkCommit, readWalkGroups, readWalkNarrative, savedWalks, saveWalkSnapshot, saveWalkFlow, writeWalkGroups, writeWalkNarrative,
  type WalkReport, type WalkVersion } from './walkthroughStore';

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

function analyze(files: WalkSource[], signal: AbortSignal): Promise<JavaAnalysis>;
function analyze(files: Pick<WalkReport, 'base' | 'head'>, signal: AbortSignal): Promise<JavaFlowDiff>;
function analyze(files: WalkSource[] | Pick<WalkReport, 'base' | 'head'>, signal: AbortSignal): Promise<JavaAnalysis | JavaFlowDiff> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./javaWalkthrough.worker.ts', import.meta.url), { type: 'module' });
    const finish = () => { worker.terminate(); clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { finish(); reject(signal.reason); };
    const timer = setTimeout(() => { finish(); reject(new Error('Java 走查分析超时')); }, 45_000);
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => { finish(); reject(new Error('本地 Java 分析器运行失败')); };
    worker.onmessage = ({ data }) => {
      finish();
      const result = Array.isArray(files) ? data?.analysis : data?.flow;
      if (result) resolve(result);
      else reject(new Error(data?.error ?? '未收到 Java 走查分析结果'));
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

export async function readCodeWalkGroups(sessionId: string, execKey: string, workingDir: string, id: string, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const data = await readWalkGroups(scope.key, id, signal);
  scope.check();
  return data;
}

export async function readCodeWalkNarrative(sessionId: string, execKey: string, workingDir: string, id: string, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const saved = await readWalkNarrative(scope.key, id, signal);
  scope.check();
  return saved;
}

export async function saveCodeWalkNarrative(sessionId: string, execKey: string, workingDir: string, id: string, savedAt: number,
  narrative: import('./walkthroughNarrative').WalkNarrative, expected: number, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const revision = await writeWalkNarrative(scope.key, id, savedAt, narrative, expected, signal);
  scope.check();
  return revision;
}

export async function saveCodeWalkGroups(sessionId: string, execKey: string, workingDir: string, id: string,
  groups: WalkFlowGroup[], revision: number, signal: AbortSignal) {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const saved = await writeWalkGroups(scope.key, id, groups, revision, signal);
  scope.check();
  return saved;
}

// 老报告只在用户点击补图后读取已冻结的数据，不需要执行端在线。
export async function buildSavedWalkFlow(sessionId: string, execKey: string, workingDir: string,
  report: WalkReport, signal: AbortSignal): Promise<WalkReport> {
  const scope = reviewScope(sessionId, execKey, workingDir, signal);
  const flow = await analyze({ base: report.base, head: report.head }, signal);
  scope.check();
  const next = { ...report, flow, flowError: undefined };
  if (report.savedId) {
    try { await saveWalkFlow(scope.key, report.savedId, flow, signal); }
    catch { scope.check(); next.storageWarning = '流程图已生成，本设备未保存本次补图。'; }
  }
  scope.check();
  return next;
}

export async function runCodeWalkthrough(sessionId: string, execKey: string, workingDir: string,
  baseRef: string, headRef: string, signal: AbortSignal, directory = ''): Promise<WalkReport> {
  const baselineOnly = baseRef === headRef;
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
    const otherRef = ref === baseRef ? headRef : baseRef;
    try { source = await docs.walkthroughSources(ref, id, scopePath, baselineOnly ? '' : otherRef); }
    finally { signal.removeEventListener('abort', cancel); }
    scope.check();
    if (source.complete && source.kind === 'commit') {
      const old = await loadWalkCommit(scope.key, ref, scopePath, signal).catch(() => undefined);
      scope.check();
      if (old && old.files.length === source.files.length && old.files.every((file, i) =>
        file.path === source.files[i].path && file.text === source.files[i].text)) return { ...source, analysis: old.analysis };
    }
    return { ...source, analysis: await analyze(source.files, signal) };
  };
  // 每次处理一侧，避免两边同时占用执行端读取额度与前端语法树内存。
  const base = await collect(baseRef);
  const head = baselineOnly ? base : await collect(headRef);
  scope.check();
  const report: WalkReport = { base, head, scopePath };
  if (!baselineOnly) {
    try { report.flow = await analyze({ base, head }, signal); }
    catch (error) { scope.check(); report.flowError = error instanceof Error ? error.message : '流程图生成失败'; }
  }
  scope.check();
  try {
    const saved = await saveWalkSnapshot(scope.key, report, uuid(), signal);
    report.savedId = saved.id; report.savedAt = saved.savedAt;
  }
  catch { scope.check(); report.storageWarning = '本设备暂时无法保存走查记录，本次结果仅在当前视图可用。'; }
  scope.check();
  return report;
}
