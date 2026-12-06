import type { MergeRepairState } from './taskWorkspaces';

export type NotificationCategory = 'action' | 'running' | 'result';
export type NotificationTarget =
  | { kind: 'merge'; operationId: string; originSessionId: string; focus?: 'repair' }
  | { kind: 'kit'; runId: string; stepId?: string }
  | { kind: 'interaction'; interactionId: string }
  | { kind: 'permission'; requestId: string };
export interface NotificationSummary {
  id: string; sourceKind: NotificationTarget['kind']; sourceId: string; sessionId: string;
  title: string; sessionTitle?: string; state: string; label: string; category: NotificationCategory; requiresAction: boolean;
  revision: number; attentionRevision: number; seenAttentionRevision: number; unread: boolean;
  updatedAt: number; target: NotificationTarget; relatedCount?: number; timing?: MergeRepairState;
  requiredSessions?: string[];
  relatedNotifications?: Array<{ id: string; revision: number }>;
}
export interface NotificationPage {
  items: NotificationSummary[]; counts: Record<NotificationCategory, number>; unread: number;
  readThrough?: string;
  nextCursor: string | null; serverNow: number; coverage: 'ready' | 'recovering' | 'partial';
}

export function notificationVisible(row: NotificationSummary, sessions: ReadonlySet<string> | undefined): boolean {
  return !!sessions?.has(row.sessionId) && (row.requiredSessions || []).every(id => sessions.has(id));
}
