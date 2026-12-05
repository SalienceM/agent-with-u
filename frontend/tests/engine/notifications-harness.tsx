import React from 'react';
import { createRoot } from 'react-dom/client';
import { NotificationCenter, NotificationTargetHost } from '../../src/components/NotificationCenter';
import { RepairLog } from '../../src/components/RepairLog';
import { RepairElapsed } from '../../src/components/RepairElapsed';
import { WorkspaceKitsPanel } from '../../src/components/WorkspaceKitsPanel';
import { notificationRuntime } from '../../src/hooks/useNotifications';
import { useSessionVisibility } from '../../src/hooks/useSessionVisibility';
import { canShowSession } from '../../src/utils/sessionVisibility';
import { api, getCurrentUserProfile } from '../../src/api';

export { React, createRoot, RepairLog, RepairElapsed, WorkspaceKitsPanel, NotificationTargetHost, api, notificationRuntime };

export function mountNotifications() {
  const saved = JSON.parse(localStorage.getItem('fake-notification-source') || 'null');
  const now = Date.now() / 1000;
  const repo = { root: 'C:/isolated', head: 'a'.repeat(40), branch: 'feature', fingerprint: 'repo', dirty: [], repositoryId: 'repo' };
  const row = saved?.row || { id: 'original-operation', startRequestId: 'repair-1', revision: 1, sourceSessionId: 'original-session', title: '功能合并', status: 'conflict',
    source: { ...repo, sessionId: 'feature', title: '功能分支' }, target: { ...repo, branch: 'main', sessionId: 'main', title: '主线' },
    files: ['shared.ts'], blockers: [], planFingerprint: 'frozen', policy: 'fast-forward', integrationConfig: { backendId: 'fake', skipPermissions: false },
    integration: { sessionId: 'integration', root: 'C:/isolated/integration', conflicts: ['shared.ts'] }, verification: { status: 'not_run', notice: '' },
    repair: { status: 'running', requestId: 'repair-1', startedAt: now - 65, canStart: false } };
  const f = { row, seen: saved?.seen || 0, attention: saved?.attention || 1, category: saved?.category || 'running', label: saved?.label || '正在修复',
    reads: 0, gitReads: 0, actions: [] as any[], marks: [] as any[], opened: [] as string[], queries: [] as any[], active: 0, maxActive: 0,
    notify: new Set<any>(), merges: new Set<any>(), streams: new Set<any>(), sessions: new Set<any>(), permissions: new Set<any>(), interactions: new Set<any>(), connections: new Set<any>(),
    question: null as any, permission: null as any, nodeCount: 1, roster: () => {}, ownerChange: (_: any) => {}, owner: getCurrentUserProfile(), online: true,
    delay: 0, unsupported: false, metaDelay: 0, metaError: '', sessionPrivate: false, render: () => {}, stop: () => {}, persist: () => {}, emit: () => {}, finish: () => {}, ask: () => {} };
  f.persist = () => localStorage.setItem('fake-notification-source', JSON.stringify({ row: f.row, seen: f.seen, attention: f.attention, category: f.category, label: f.label }));
  f.emit = () => { f.persist(); f.notify.forEach(cb => cb('local')); };
  f.finish = () => { f.row = { ...f.row, revision: f.row.revision + 1, status: 'candidate', verification: { status: 'git_verified', head: 'b'.repeat(40), notice: '' }, candidate: 'b'.repeat(40),
    repair: { ...f.row.repair, status: 'ready', endedAt: Date.now() / 1000, durationMs: 87000 } }; f.category = 'action'; f.label = '待确认合并'; f.attention++; f.emit(); f.merges.forEach(cb => cb(f.row, 'local')); };
  f.ask = () => { f.question = { id: 'exact-question', sessionId: 'integration', revision: 1, kind: 'question', status: 'pending', title: '处理冲突', questions: [
    { id: 'choice', question: '保留哪一份？', required: true, allowOther: false, options: [{ id: 'both', label: '保留双方' }] }] };
    f.category = 'action'; f.label = '待处理 1 项交互'; f.attention++; f.emit(); f.interactions.forEach(cb => cb(f.question, 'local')); };
  notificationRuntime.getExecutors = () => Array.from({ length: f.nodeCount }, (_, i) => ({ key: i ? `node${i}` : 'local', label: i ? `节点 ${i}` : '本机', mode: 'direct', connected: f.online, isHome: !i, canManageNode: true } as any));
  notificationRuntime.getCurrentUserProfile = () => f.owner;
  notificationRuntime.onCurrentUserChanged = cb => { f.ownerChange = cb; return () => {}; };
  notificationRuntime.onExecStatus = cb => { f.roster = cb; return () => {}; };
  api.notificationCapabilities = async () => { if (f.unsupported) throw Error('Unknown method'); return { version: 1, sessionFilter: true }; };
  api.notificationList = async (executor, category, cursor, _refresh, visibleSessions) => {
    f.reads++; f.active++; f.maxActive = Math.max(f.maxActive, f.active); f.queries.push([executor, category, cursor]);
    const owner = f.owner.userId;
    if (f.delay) await new Promise(resolve => setTimeout(resolve, f.delay));
    f.active--;
    if (!visibleSessions?.includes('original-session')) return { items: [], counts: { action: 0, running: 0, result: 0 }, unread: 0, nextCursor: null, coverage: 'ready', serverNow: now };
    const timing = { ...f.row.repair, elapsedMs: (Date.now() / 1000 - f.row.repair.startedAt) * 1000, lastObservedAt: Date.now() / 1000, timingState: f.row.repair.endedAt ? 'finished' : 'live' };
    return { items: category === f.category ? [{ id: 'merge:original-operation', sourceId: f.row.id, sourceKind: 'merge', sessionId: 'original-session', sessionTitle: '原任务',
      title: owner === getCurrentUserProfile().userId ? '功能合并' : '新账号记录', label: f.label, state: f.row.repair.status, category, requiresAction: category === 'action',
      revision: f.attention, attentionRevision: f.attention, seenAttentionRevision: f.seen, unread: f.seen < f.attention, updatedAt: now, timing,
      target: { kind: 'merge', operationId: 'original-operation', originSessionId: 'original-session' } }] : [],
      counts: { action: f.category === 'action' ? 1 : 0, running: f.category === 'running' ? 1 : 0, result: 0 }, unread: f.seen < f.attention ? 1 : 0, readThrough: String(f.attention), nextCursor: null, coverage: 'ready', serverNow: now } as any;
  };
  api.notificationMarkRead = async (_executor, items) => { f.marks.push(items); f.seen = Math.max(f.seen, items[0]?.revision || 0); f.emit(); };
  api.notificationMarkAllRead = async (executor, through, visible) => {
    f.marks.push([executor, through, visible]); f.seen = Math.max(f.seen, Number(through)); f.emit();
  };
  api.onNotificationUpdated = cb => { f.notify.add(cb); return () => { f.notify.delete(cb); }; };
  api.onSessionUpdated = cb => { f.sessions.add(cb); return () => { f.sessions.delete(cb); }; };
  api.notificationSessionMeta = async (executor, sid) => {
    if (f.metaDelay) await new Promise(resolve => setTimeout(resolve, f.metaDelay));
    if (f.metaError) throw Error(f.metaError);
    return { id: sid, title: '原任务', isPrivate: f.sessionPrivate, backendId: 'fake', execKey: executor };
  };
  api.getBackends = async () => [];
  api.projectMergeCapabilities = async () => ({ mergeWorkflow: 1, mergeRepair: 1, branchSync: 1, branchGraph: 1 });
  api.projectMergeOperations = async () => ({ items: [{ ...f.row, originSessionId: 'original-session' }], nextOffset: null });
  api.projectMergeInspect = async (_sid, _exec, id) => { f.gitReads++; if (id !== f.row.id) throw Error('wrong operation'); return { ...f.row, workflow: {
    version: 1, checkedAt: now, gitVerified: f.row.status === 'candidate', canAutoVerify: false, sides: {}, diagnostics: [], tests: { state: 'unknown', items: [] } } } as any; };
  api.projectMergeStatus = async () => f.row;
  api.projectMergeAction = async (...args) => { f.actions.push(args); return f.row; };
  api.projectMergePreview = async (...args) => { f.actions.push(args); throw Error('must not preview'); };
  api.onProjectMergeUpdated = cb => { f.merges.add(cb); return () => { f.merges.delete(cb); }; };
  api.onTaskWorkspaceUpdated = () => () => {};
  api.onExecutorConnectionStatus = (_e, cb) => { f.connections.add(cb); cb(f.online); return () => { f.connections.delete(cb); }; };
  api.onSessionConnectionStatus = (_s, cb) => { cb(f.online); return () => {}; };
  api.projectMergeRepairRead = async () => ({ operationId: f.row.id, sessionId: 'integration', revision: f.row.revision, repair: {
    ...f.row.repair, elapsedMs: (Date.now() / 1000 - f.row.repair.startedAt) * 1000, lastObservedAt: Date.now() / 1000, timingState: f.row.repair.endedAt ? 'finished' : 'live' },
    messages: [{ id: 'saved', role: 'assistant', content: Array.from({ length: 90 }, (_, i) => `记录 ${i} · 核对双方修改`).join('\n') }], truncated: false, permission: f.permission });
  api.onStreamDelta = cb => { f.streams.add(cb); return () => { f.streams.delete(cb); }; };
  api.onPermissionRequest = cb => { f.permissions.add(cb); return () => { f.permissions.delete(cb); }; };
  api.onUserInteraction = cb => { f.interactions.add(cb); return () => { f.interactions.delete(cb); }; };
  api.userInteractionList = async (_s, _e, id) => ({ items: f.question && (!id || id === f.question.id) ? [f.question] : [] });
  api.userInteractionRespond = async (sid, executor, id, value) => { f.actions.push(['answer', sid, executor, id, value]); f.question = { ...f.question, revision: 2, status: 'answered' }; return f.question; };
  api.notificationPermission = async () => f.permission;
  api.notificationGrant = async (...args) => { f.actions.push(['grant', ...args]); };
  const root = createRoot(document.getElementById('root')!);
  function Fixture() {
    const reveal = useSessionVisibility();
    const visibleSessions = Array.from({ length: 5 }, (_, i) => ({ id: 'original-session', execKey: i ? `node${i}` : 'local', isPrivate: f.sessionPrivate }))
      .filter(row => canShowSession(row, reveal));
    return <NotificationCenter visibleSessions={visibleSessions} onOpenSession={id => f.opened.push(id)} compact={innerWidth < 500} />;
  }
  f.render = () => root.render(<Fixture />);
  f.render();
  f.stop = () => root.unmount();
  (window as any).f = f;
}
