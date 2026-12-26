import { createContext } from 'react';

// Git、分支与会话入口只指定已核对的工作区与可选比较范围，不触发分析。
export interface ReviewTarget {
  session: string;
  executor: string;
  workingDir: string;
  initialBase?: string;
  initialHead?: string;
  initialMergeBase?: boolean;
  initialOrigin?: string;
  trial?: boolean;
}

export const ReviewWorkspaceContext = createContext<((target: ReviewTarget) => void) | null>(null);
export const ReviewDirectoryHost = createContext<HTMLElement | null>(null);

export interface ReviewSession {
  id: string; workingDir: string; title: string; execKey?: string; execLabel?: string;
  ownerId?: string; codexConnectionMode?: string; codexRemoteHost?: string; isTrashed?: boolean; isArchived?: boolean;
}

// 文件来自关联会话的执行节点。SSH 会话的同名本机目录不代表该工程。
export function reviewTarget(meta?: ReviewSession | null): ReviewTarget | undefined {
  if (!meta?.id || !meta.execKey || !meta.workingDir || meta.codexConnectionMode === 'ssh'
    || meta.codexRemoteHost || meta.isTrashed || meta.isArchived) return;
  return { session: meta.id, executor: meta.execKey, workingDir: meta.workingDir };
}
