export type WalkthroughDraftResult = { ok: true } | { ok: false; reason: string };

export interface WalkthroughMessage {
  id: string; role: 'user' | 'assistant' | 'system'; content: string; error?: string; streaming?: boolean;
}

interface WalkthroughComposer {
  sessionId: string;
  execKey: string;
  workingDir: string;
  append: (evidence: string) => WalkthroughDraftResult;
  messages?: () => readonly WalkthroughMessage[] | undefined;
  runtimeLabel?: () => string;
}

// 注册仅限本窗口当前可见且已选中的普通对话；不寻址其他窗口或后台草稿。
const composers = new Set<WalkthroughComposer>();
const listeners = new Set<() => void>();
const empty: readonly WalkthroughMessage[] = [];
const notify = () => listeners.forEach(listener => listener());

export function subscribeWalkthroughChat(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function currentComposer(sessionId: string, execKey: string, workingDir: string) {
  const matching = [...composers].filter(row => row.sessionId === sessionId && row.execKey === execKey && row.workingDir === workingDir);
  return matching.length === 1 ? matching[0] : undefined;
}
export const walkthroughChatMessages = (session: string, executor: string, cwd: string) =>
  currentComposer(session, executor, cwd)?.messages?.() ?? empty;
export const walkthroughRuntimeLabel = (session: string, executor: string, cwd: string) =>
  currentComposer(session, executor, cwd)?.runtimeLabel?.() ?? '';

export function registerWalkthroughComposer(composer: WalkthroughComposer): () => void {
  composers.add(composer);
  notify();
  return () => { composers.delete(composer); notify(); };
}

export function appendWalkthroughQuestion(sessionId: string, execKey: string, workingDir: string,
  evidence: string): WalkthroughDraftResult {
  const composer = currentComposer(sessionId, execKey, workingDir);
  if (!composer) return { ok: false, reason: '当前窗口无法定位此工作区已选中并可见的普通对话输入框。' };
  if (!evidence.trim()) return { ok: false, reason: '请先选择要提问的源码证据。' };
  return composer.append(evidence);
}
