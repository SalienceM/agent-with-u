export type WalkthroughDraftResult = { ok: true } | { ok: false; reason: string };

interface WalkthroughComposer {
  sessionId: string;
  execKey: string;
  workingDir: string;
  append: (evidence: string) => WalkthroughDraftResult;
}

// 注册仅限本窗口当前可见且已选中的普通对话；不寻址其他窗口或后台草稿。
const composers = new Set<WalkthroughComposer>();

export function registerWalkthroughComposer(composer: WalkthroughComposer): () => void {
  composers.add(composer);
  return () => { composers.delete(composer); };
}

export function appendWalkthroughQuestion(sessionId: string, execKey: string, workingDir: string,
  evidence: string): WalkthroughDraftResult {
  const matching = [...composers].filter(row => row.sessionId === sessionId && row.execKey === execKey
    && row.workingDir === workingDir);
  if (matching.length !== 1) return { ok: false, reason: '当前窗口无法定位此工作区已选中并可见的普通对话输入框。' };
  if (!evidence.trim()) return { ok: false, reason: '请先选择要提问的源码证据。' };
  return matching[0].append(evidence);
}
