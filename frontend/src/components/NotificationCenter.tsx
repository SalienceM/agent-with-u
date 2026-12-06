import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, getCurrentUserProfile, getSessionExecKey, onCurrentUserChanged, onExecStatus } from '../api';
import { useNotifications } from '../hooks/useNotifications';
import { useSessionVisibility } from '../hooks/useSessionVisibility';
import { canShowSession, privateSessionsShown } from '../utils/sessionVisibility';
import { notificationVisible, type NotificationCategory, type NotificationSummary } from '../types/notifications';
import { AppModalPortal } from './AppModalPortal';
import { SessionBranchDialog } from './SessionBranchDialog';
import { WorkspaceKitsPanel } from './WorkspaceKitsPanel';
import { UserInteractionsPanel } from './UserInteractionsPanel';
import { PermissionGate, type PermissionRequestData } from './PermissionGate';
import { OPEN_KIT_RECEIPT } from '../utils/kitDelegationFeedback';
import { RepairElapsed } from './RepairElapsed';

const button: React.CSSProperties = { border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '7px 10px' };
const muted: React.CSSProperties = { fontSize: 11, color: 'var(--theme-text-muted)', overflowWrap: 'anywhere' };
export const OPEN_NOTIFICATIONS = 'awu-open-notifications';
type Destination = { executor: string; row: NotificationSummary };

export const NotificationShell: React.FC<{ title: string; onClose: () => void; children: React.ReactNode; scroll?: React.MutableRefObject<number> }> = ({ title, onClose, children, scroll }) => {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    ref.current?.querySelector<HTMLElement>('button')?.focus();
    if (scroll && ref.current) ref.current.scrollTop = scroll.current;
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return <AppModalPortal><div style={{ position: 'fixed', inset: 0, zIndex: 31099, background: '#0005', display: 'flex', justifyContent: 'flex-end', padding: 12 }}>
    <section ref={ref} onScroll={event => { if (scroll) scroll.current = event.currentTarget.scrollTop; }} role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
      if (!event.currentTarget.contains(event.target as Node) || event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      if (event.key === 'Tab') {
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }} style={{ background: 'var(--theme-panel-solid, #161b22)', color: 'var(--theme-text)', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-lg, 3px)',
      width: 'min(480px, 100%)', maxHeight: '100%', overflow: 'auto', padding: 16, boxSizing: 'border-box', minWidth: 0 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}><strong style={{ flex: 1 }}>{title}</strong>
        <button type="button" style={button} aria-label={`关闭${title}`} onClick={onClose}>✕</button></header>
      {children}
    </section>
  </div></AppModalPortal>;
};

export const NotificationTargetHost: React.FC<Destination & { onClose: () => void; onOpenSession: (id: string) => void }> = ({ executor, row, onClose, onOpenSession }) => {
  const reveal = useSessionVisibility();
  const [session, setSession] = useState<any>(), [error, setError] = useState('');
  const [permission, setPermission] = useState<PermissionRequestData | null>(null);
  const [revision, setRevision] = useState(0);
  const target = row.target;
  const sid = target.kind === 'merge' ? target.originSessionId : row.sessionId;
  useEffect(() => {
    let live = true;
    const owner = getCurrentUserProfile().userId;
    const valid = () => live && owner === getCurrentUserProfile().userId;
    setSession(undefined); setError(''); setPermission(null);
    const read = async () => {
      try {
        const meta = await api.notificationSessionMeta(executor, sid);
        if (!valid()) return;
        if (meta?.isTrashed || !canShowSession(meta, privateSessionsShown())) {
          setError('原会话当前不可显示');
          return;
        }
        if (target.kind === 'permission') {
          const pending = await api.notificationPermission(sid, executor);
          if (!valid()) return;
          setPermission(pending?.requestId === target.requestId ? pending : null);
        }
        setSession(meta);
      } catch (cause) { if (valid()) setError(String(cause)); }
    };
    void read();
    const offUser = onCurrentUserChanged(() => { live = false; onClose(); });
    const offExec = onExecStatus(() => {
      if (getSessionExecKey(sid) && getSessionExecKey(sid) !== executor) { live = false; setSession(undefined); setError('原会话执行节点已变化'); }
    });
    const offPermission = api.onPermissionRequest(value => {
      if (target.kind === 'permission' && valid() && value.executor === executor && value.sessionId === sid) setRevision(n => n + 1);
    });
    const offSession = api.onSessionUpdated(value => {
      if (/deleted|destroyed|access|owner/.test(value.type || '')) { setSession(undefined); setRevision(n => n + 1); }
    });
    return () => { live = false; offUser(); offExec(); offPermission(); offSession(); };
  }, [executor, sid, row.id, revision]);
  if (!session || !canShowSession(session, reveal)) return <NotificationShell title="通知详情" onClose={onClose}><p role="status">{error || '正在核对原操作…'}</p>
    {error && <button style={button} onClick={() => setRevision(n => n + 1)}>重试读取</button>}</NotificationShell>;
  if (target.kind === 'merge') return <SessionBranchDialog session={session} action="merge" initialOperation={target.operationId}
    onClose={onClose} onOpenSession={onOpenSession} />;
  if (target.kind === 'kit') return <AppModalPortal><div style={{ position: 'fixed', inset: 0, zIndex: 31100 }}><WorkspaceKitsPanel sessionId={sid} executor={executor} autoClaimClient={false} open onClose={onClose} targetRunId={target.runId} targetStepId={target.stepId} /></div></AppModalPortal>;
  return <NotificationShell title={target.kind === 'interaction' ? '原生交互' : '执行确认'} onClose={onClose}>
    <div style={muted}>{session.title} · {session.execLabel || executor}</div>
    {target.kind === 'interaction' ? <UserInteractionsPanel sessionId={sid} executor={executor} targetInteractionId={target.interactionId} />
      : permission ? <PermissionGate request={{ ...permission, allowSkip: false }} onSkipRest={() => {}} onDismiss={() => setRevision(n => n + 1)}
        onGrant={async granted => { await api.notificationGrant(sid, executor, target.requestId, granted); }} />
      : <p role="status">该确认已结束或计划已更新。请查看当前操作。</p>}
  </NotificationShell>;
};

export const NotificationCenter: React.FC<{ visibleSessions: { id: string; execKey: string }[]; onOpenSession: (id: string) => void; compact?: boolean; bellHost?: HTMLElement | null }> = ({ visibleSessions, onOpenSession, compact, bellHost }) => {
  const sessionsByNode = useMemo(() => {
    const groups = new Map<string, Set<string>>();
    for (const { id, execKey } of visibleSessions) {
      if (!groups.has(execKey)) groups.set(execKey, new Set());
      groups.get(execKey)!.add(id);
    }
    return groups;
  }, [visibleSessions]);
  const filters = useMemo(() => new Map([...sessionsByNode].map(([node, ids]) => [node, JSON.stringify([...ids].sort())])), [sessionsByNode]);
  const { nodes, read, markRead, markAllRead, owner } = useNotifications(filters);
  const [open, setOpen] = useState(false), [category, setCategory] = useState<NotificationCategory>('action');
  const [destination, setDestination] = useState<Destination>(), [notice, setNotice] = useState('');
  const targetVisible = !!destination && notificationVisible(destination.row, sessionsByNode.get(destination.executor));
  useEffect(() => { if (destination && !targetVisible) setDestination(undefined); }, [destination, targetVisible]);
  const [remindKit, setRemindKit] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const confirmation = useRef<symbol>();
  const opened = useRef(false), scroll = useRef(0);
  const counts = nodes.reduce((n, row) => n + row.counts.action, 0);
  const unread = nodes.some(row => row.unread > 0);
  const confirmable = nodes.filter(node => node.connected && node.unread > 0 && node.readThrough);
  const confirmAll = async () => {
    if (confirmation.current || !confirmable.length) return;
    const attempt = Symbol();
    confirmation.current = attempt;
    setConfirming(true); setNotice('');
    const results = await Promise.allSettled(confirmable.map(node => markAllRead(node)));
    if (confirmation.current !== attempt) return;
    const failed = results.flatMap((result, index) => result.status === 'rejected' ? [confirmable[index].label] : []);
    if (failed.length) setNotice(`已读状态未确认：${failed.join('、')}。请刷新后核对。`);
    confirmation.current = undefined; setConfirming(false);
  };
  useEffect(() => {
    setOpen(false); setDestination(undefined); setNotice(''); opened.current = false; scroll.current = 0;
    confirmation.current = undefined; setConfirming(false);
    try { setRemindKit(localStorage.getItem(`awu:kit-reminder:${owner}`) !== 'off'); } catch { setRemindKit(true); }
  }, [owner]);
  useEffect(() => {
    const show = () => setOpen(true);
    const kit = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (!detail?.executor || !detail.sessionId || !detail.runId) return;
      setOpen(true);
      setDestination({ executor: detail.executor, row: { id: `kit:${detail.runId}`, sessionId: detail.sessionId,
        target: { kind: 'kit', runId: detail.runId, stepId: detail.stepId } } as NotificationSummary });
    };
    window.addEventListener(OPEN_NOTIFICATIONS, show); window.addEventListener(OPEN_KIT_RECEIPT, kit);
    return () => { window.removeEventListener(OPEN_NOTIFICATIONS, show); window.removeEventListener(OPEN_KIT_RECEIPT, kit); };
  }, []);
  useEffect(() => { if (open) nodes.filter(node => node.connected && !node.pages[category] && !node.loading && !node.error).forEach(node => void read(node.key, category)); }, [open, category, nodes, read]);
  const view = (value: NotificationCategory) => { setCategory(value); };
  const rows = nodes.flatMap(node => (node.pages[category]?.items || []).map(row => ({ node, row }))).sort((a, b) => b.row.updatedAt - a.row.updatedAt);
  const bell = <button type="button" aria-label={counts ? `通知，${counts} 项待处理` : '通知'}
      aria-description={unread ? '有未读通知' : '没有未读通知'} title={unread ? '通知 · 有未读提醒' : '通知'}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => {
      if (!opened.current) { setCategory(counts ? 'action' : nodes.some(node => node.counts.running) ? 'running' : 'result'); opened.current = true; }
      setOpen(!open);
    }} style={{ ...button, padding: '4px 6px', minWidth: compact ? 44 : 30, minHeight: compact ? 44 : 30, display: 'inline-flex', gap: 4, alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: 'var(--theme-text-muted)' }}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill={unread ? 'currentColor' : 'none'}
        style={{ color: unread ? 'var(--notification-unread, #f4c34e)' : 'inherit' }} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4" /></svg>
      {counts > 0 && <span style={{ fontSize: 11 }}>{counts}</span>}
    </button>;
  return <>
    {bellHost ? createPortal(bell, bellHost) : bell}
    {open && !destination && <NotificationShell title="通知" scroll={scroll} onClose={() => setOpen(false)}>
      <nav aria-label="通知分类" style={{ display: 'flex', gap: 5, marginBottom: 12 }}>{(['action', 'running', 'result'] as const).map(value =>
        <button key={value} type="button" style={{ ...button, background: category === value ? 'var(--theme-accent-bg)' : 'transparent' }} aria-pressed={category === value} onClick={() => view(value)}>
          {{ action: '待处理', running: '进行中', result: '结果' }[value]} {nodes.reduce((n, node) => n + node.counts[value], 0) || ''}</button>)}</nav>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}><button style={button} onClick={() => nodes.forEach(node => void read(node.key, category, false, true))}>刷新</button>
        <button style={button} disabled={!rows.some(({ row }) => row.unread)} onClick={() => {
          void Promise.all(nodes.map(node => markRead(node.key, rows.filter(item => item.node.key === node.key && item.row.unread).map(item => item.row))))
            .catch(error => setNotice(`已读状态未确认：${String(error)}`));
        }}>本页已读</button>
        <button type="button" style={{ ...button, marginLeft: 'auto' }} title="将当前所有分类的可见通知标为已读"
          disabled={confirming || !confirmable.length} onClick={() => void confirmAll()}>{confirming ? '正在确认…' : '全部确认已读'}</button></div>
      {nodes.filter(node => node.connected && node.unread > 0 && !node.readThrough).map(node =>
        <div key={node.key} role="status" style={muted}>{node.label} · 此节点仅支持本页已读</div>)}
      {nodes.map(node => (!node.connected || node.error || node.pages[category]?.coverage !== 'ready') && <div key={node.key} role="status" style={{ ...muted, marginBottom: 8 }}>
        {node.label} · {!node.connected ? '离线，保留上次记录' : node.error || (node.pages[category]?.coverage === 'partial' ? '部分来源尚未核对' : '正在恢复通知…')}</div>)}
      {notice && <p role="status">{notice}</p>}
      {!rows.length && <p style={muted}>{nodes.some(node => node.loading) ? '正在读取…' : '此分类暂无通知'}</p>}
      {rows.map(({ row, node }) => <article key={`${node.key}:${row.id}`} style={{ padding: '12px 0', borderBottom: '1px solid var(--theme-border)' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}><div style={{ flex: 1, minWidth: 0 }}>
          <strong style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{row.title}</strong>{row.unread && (row.sourceKind !== 'kit' || remindKit) && <span aria-label="未读" style={{ color: 'var(--theme-accent)', marginLeft: 6 }}>•</span>}
          <div style={{ fontSize: 12, marginTop: 5 }}>{row.label}</div>
          {row.timing && <RepairElapsed repair={row.timing} live={node.connected} />}
          <div style={{ ...muted, marginTop: 5 }}>{row.sessionTitle || '原会话'} · {node.label} · {new Date(row.updatedAt * 1000).toLocaleString()}</div>
        </div><button style={button} disabled={!node.connected} onClick={() => {
          setDestination({ executor: node.key, row });
          void markRead(node.key, [row]).catch(error => setNotice(`已读状态未确认：${String(error)}`));
        }}>{row.requiresAction ? '处理' : '查看'}</button></div>
      </article>)}
      {nodes.filter(node => node.pages[category]?.nextCursor).map(node => <button key={node.key} style={{ ...button, marginTop: 10 }} disabled={node.loading || !node.connected} onClick={() => void read(node.key, category, true)}>更多 · {node.label}</button>)}
      <details style={{ marginTop: 16, fontSize: 12 }}><summary>提醒设置</summary><label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10 }}>
        <input type="checkbox" checked={remindKit} onChange={event => { setRemindKit(event.target.checked); try { localStorage.setItem(`awu:kit-reminder:${owner}`, event.target.checked ? 'on' : 'off'); } catch { /* 偏好不授予权限 */ } }} />突出提醒 Kit 待确认</label></details>
    </NotificationShell>}
    {destination && targetVisible && <NotificationTargetHost key={`${owner}:${destination.executor}:${destination.row.id}`} {...destination} onClose={() => setDestination(undefined)} onOpenSession={onOpenSession} />}
  </>;
};
