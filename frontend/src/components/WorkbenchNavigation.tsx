import React, { useEffect, useRef } from 'react';
import { isConversationTab, workbenchReviewId, workbenchSessionId, type SidebarView, type WorkbenchTab, type WorkbenchState } from '../utils/workbench';
import { getSessionExecKey } from '../api';
import { isDesktopWindow } from '../utils/detachedWindow';
import { beginSessionDrag, readSessionDrag, SESSION_DRAG_TYPE } from '../utils/sessionWindowDrag';
import { WorkbenchChromeStyles, WorkbenchIcon } from './WorkbenchChrome';

const destinations: { id: SidebarView; label: string; path: React.ReactNode }[] = [
  { id: 'sessions', label: 'Session 会话', path: <path d="M4 4h16v12H9l-5 4V4Z" /> },
  { id: 'files', label: '文件目录（本地 ⇄ 远端）', path: <><path d="M8 3h9l4 4v14H8Z" /><path d="M8 7H3v14M16 3v5h5" /></> },
  { id: 'extensions', label: '扩展', path: <><path d="M3 3h7v7H3zM3 14h7v7H3zM14 14h7v7h-7z" /><path d="m17 2 5 5-5 5-5-5Z" /></> },
  { id: 'reviews', label: '走查', path: <>
    <path d="M10 19H3V3h17v7M11.5 3v9M5 8h4m5 0h4m-2-2v4" />
    <circle cx="16" cy="16" r="4" /><path d="m19 19 3 3" />
  </> },
];
export const ActivityBar: React.FC<{
  view: SidebarView; collapsed?: boolean; pendingCount: number; onSelect: (view: SidebarView) => void;
}> = ({ view, collapsed, pendingCount, onSelect }) => (
  <nav aria-label="功能栏" style={{ position: 'absolute', inset: '0 auto 0 0', width: 'var(--ui-activity-width, 46px)',
    display: 'flex', flexDirection: 'column', alignItems: 'stretch', paddingTop: 6,
    background: 'var(--theme-sidebar-solid, var(--theme-bg-secondary))', borderRight: '1px solid var(--theme-border)' }}>
    {destinations.map(item => <button key={item.id} type="button" title={item.label} aria-label={item.label}
      aria-pressed={!collapsed && view === item.id} onClick={() => onSelect(item.id)} style={{
        position: 'relative', display: 'grid', placeItems: 'center', height: 'var(--ui-activity-height, 48px)', flexShrink: 0, cursor: 'pointer',
        border: 0, borderLeft: `2px solid ${!collapsed && view === item.id ? 'var(--theme-accent)' : 'transparent'}`,
        background: !collapsed && view === item.id ? 'var(--theme-accent-bg)' : 'transparent',
        color: !collapsed && view === item.id ? 'var(--theme-accent)' : 'var(--theme-text-muted)',
      }}><svg width="22" height={item.id === 'reviews' ? 19 : 22} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">{item.path}</svg>
      {item.id === 'reviews' && <span style={{ fontSize: 11, lineHeight: 1, whiteSpace: 'nowrap' }}>走查</span>}
      {item.id === 'sessions' && pendingCount > 0 && <span style={{ position: 'absolute', right: 2, bottom: 4,
        padding: '0 4px', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'var(--theme-accent)', color: '#fff', fontSize: 10 }}>
        {pendingCount > 9 ? '9+' : pendingCount}</span>}
    </button>)}
  </nav>
);

const labels = { chat: '工作总览', library: 'Skills 与 Prompts', market: '扩展市场' };
export const WorkbenchTabs: React.FC<{
  state: WorkbenchState; editing: boolean; onSelect: (tab: WorkbenchTab) => void; onClose: (tab: WorkbenchTab) => void;
  sessions: { id: string; title?: string; sessionType?: string; execLabel?: string }[];
  streamingSessions: Set<string>; completedSessions: Set<string>;
  onSessionMenu?: (session: string, anchor: HTMLButtonElement) => void;
}> = ({ state, editing, onSelect, onClose, sessions, streamingSessions, completedSessions, onSessionMenu }) => {
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    const button = document.getElementById(`workbench-tab-${state.active}`);
    const tab = button?.parentElement;
    if (!bar || !tab) return;
    // 只滚动标签条，不能 scrollIntoView 把聊天区/页面一起拉走。
    const bounds = tab.getBoundingClientRect();
    const viewport = bar.getBoundingClientRect();
    if (bounds.left < viewport.left) bar.scrollLeft -= viewport.left - bounds.left;
    else if (bounds.right > viewport.right) bar.scrollLeft += bounds.right - viewport.right;
  }, [state.active, state.tabs.length]);
  const byId = new Map(sessions.map(session => [session.id, session]));
  const reviewing = !!workbenchReviewId(state.tabs[0] || 'chat');
  return <div ref={barRef} className="awu-session-tabs" role="tablist" aria-label={reviewing ? '走查标签页' : '工作区标签页'}
    onDragOver={event => { if (!reviewing && isDesktopWindow() && event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } }}
    onDrop={event => {
      if (reviewing || !isDesktopWindow()) return;
      const drag = readSessionDrag(event.dataTransfer.getData(SESSION_DRAG_TYPE)); if (!drag) return;
      event.preventDefault(); window.dispatchEvent(new CustomEvent('awu-session-window-command', { detail: { session: drag.session, action: 'drop', drag } }));
    }} style={{ display: 'flex', overflowX: 'auto', minWidth: 0, flexShrink: 0,
    background: 'var(--theme-sidebar-solid, var(--theme-bg-secondary))', borderBottom: '1px solid var(--theme-border)' }}>
    <WorkbenchChromeStyles />
    {state.tabs.map(tab => {
      const sid = workbenchSessionId(tab);
      const review = workbenchReviewId(tab);
      const owner = sid || review;
      const session = owner ? byId.get(owner) : undefined;
      const title = owner ? session?.title || `Session ${owner.slice(0, 8)}` : labels[tab as keyof typeof labels];
      const label = review ? `走查 · ${title}` : title;
      const streaming = !!sid && streamingSessions.has(sid);
      const completed = !!sid && completedSessions.has(sid);
      const tooltip = [label, session?.execLabel, streaming ? '正在运行' : completed ? '已完成，待查看' : '', sid ? '关闭标签不会删除会话或停止当前任务' : ''].filter(Boolean).join(' · ');
      return <div key={tab} className="awu-session-tab" data-active={state.active === tab} style={{ display: 'flex', flexShrink: 0, maxWidth: owner ? 240 : undefined,
      borderRight: '1px solid var(--theme-border)', borderTop: `2px solid ${state.active === tab ? 'var(--theme-accent)' : 'transparent'}`,
      background: state.active === tab ? 'var(--theme-bg)' : 'transparent' }}>
      <button id={`workbench-tab-${tab}`} role="tab" title={tooltip} aria-label={label}
        aria-haspopup={sid && onSessionMenu ? 'dialog' : undefined}
        onContextMenu={sid && onSessionMenu ? event => { event.preventDefault(); event.currentTarget.focus(); onSessionMenu(sid, event.currentTarget); } : undefined}
        draggable={!!sid && isDesktopWindow()}
        onDragStart={event => {
          const drag = sid && beginSessionDrag(sid, getSessionExecKey(sid) || '');
          if (!drag) { event.preventDefault(); return; }
          event.dataTransfer.setData(SESSION_DRAG_TYPE, JSON.stringify(drag)); event.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={event => {
          if (!sid || !isDesktopWindow() || new URLSearchParams(location.search).has('sessionWindow')) return;
          const outside = event.screenX < window.screenX || event.screenY < window.screenY
            || event.screenX > window.screenX + window.outerWidth || event.screenY > window.screenY + window.outerHeight;
          if (outside && event.dataTransfer.dropEffect === 'none') window.dispatchEvent(new CustomEvent('awu-session-window-command', { detail: { session: sid, action: 'detach' } }));
        }}
        aria-selected={state.active === tab} aria-controls={isConversationTab(tab) ? 'workbench-panel-chat' : `workbench-panel-${tab}`}
        tabIndex={state.active === tab ? 0 : -1} onClick={() => onSelect(tab)} onKeyDown={event => {
          if (sid && onSessionMenu && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) { event.preventDefault(); onSessionMenu(sid, event.currentTarget); return; }
          const index = state.tabs.indexOf(tab);
          const next = event.key === 'ArrowRight' ? (index + 1) % state.tabs.length
            : event.key === 'ArrowLeft' ? (index - 1 + state.tabs.length) % state.tabs.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? state.tabs.length - 1 : -1;
          if (next >= 0) { event.preventDefault(); onSelect(state.tabs[next]); document.getElementById(`workbench-tab-${state.tabs[next]}`)?.focus(); }
        }} style={{ border: 0, background: 'transparent', color: state.active === tab ? 'var(--theme-text)' : 'var(--theme-text-muted)', fontWeight: state.active === tab ? 500 : 400, padding: 'var(--ui-tab-padding, 9px 12px)', minHeight: 'var(--ui-tab-height, 40px)',
          cursor: 'pointer', whiteSpace: 'nowrap', fontSize: 12, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
        {review && <WorkbenchIcon name="diff" size={14} />}
        {sid && <span aria-hidden="true" style={{ color: streaming ? 'var(--theme-accent)' : completed ? '#56d364' : 'var(--theme-text-muted)' }}>
          {streaming ? '◌' : completed ? '●' : <WorkbenchIcon name={session?.sessionType === 'loop' ? 'restore' : 'chat'} size={14} />}
        </span>}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}{tab === 'library' && editing ? ' · 编辑中' : ''}</span>
      </button>
      {tab !== 'chat' && <button className="awu-wb-control" type="button" title={`关闭${label}`} aria-label={`关闭${label}`} onClick={() => onClose(tab)}
        style={{ display: 'grid', placeItems: 'center', border: 0, borderRadius: 'var(--ui-radius-sm, 2px)', margin: '4px 3px', background: 'transparent', color: 'var(--theme-text-muted)', width: 22, flexShrink: 0, cursor: 'pointer' }}><WorkbenchIcon name="close" size={13} /></button>}
    </div>; })}
  </div>;
};
