import React, { useContext, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { uuid } from '../utils/uuid';
import { formatCodexFileCitations } from '../utils/markdown';
import { childActivityLabel, childStatusLabel, type ChildActivity, type ChildCard, type ChildDetail } from '../utils/codexCollaboration';
import { AppModalPortal, AppModalVisibilityContext, WorkbenchInteractionContext } from './AppModalPortal';
import { WorkflowButton, WorkflowIcon, workflowDialogStyle, workflowFieldStyle, workflowHeaderStyle, workflowNoticeStyle } from './WorkflowControls';

interface Props {
  session: string; executor: string; messageId: string; rootTurn: string; selected: string; live: boolean;
  cards: ChildCard[]; onSelect: (id: string) => void; onClose: () => void;
}

const border = '1px solid var(--theme-border, #dce1e8)';
const secondaryStyle: React.CSSProperties = { fontSize: 12, color: 'var(--theme-text-muted, #687487)' };
const headingStyle: React.CSSProperties = { margin: '0 0 6px', fontSize: 13, fontWeight: 600 };
const textStyle: React.CSSProperties = { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };

function PanelText({ title, text, empty }: { title: string; text?: string; empty: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = text?.slice(0, 220).split('\n', 3).join('\n');
  const clipped = !!text && preview !== text;
  return <section>
    <h3 style={headingStyle}>{title}</h3>
    <p style={{ ...textStyle, ...(!text && secondaryStyle) }}>{clipped && !expanded ? preview + '…' : text || empty}</p>
    {clipped && <WorkflowButton tone="quiet" aria-expanded={expanded} style={{ marginTop: 4 }}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起全文' : '查看全文'}</WorkflowButton>}
  </section>;
}

function ActivityList({ items }: { items: ChildActivity[] }) {
  return <ol style={{ listStyle: 'none', padding: 0, margin: 0, border, borderRadius: 'var(--ui-radius-sm, 2px)' }}>
    {items.map((row, index) => {
      const heading = <><strong>{childActivityLabel(row.name)}</strong>{row.status && <span style={secondaryStyle}> · {childStatusLabel(row.status)}</span>}
        {row.at != null && <time style={{ ...secondaryStyle, float: 'right', marginLeft: 8 }}>{new Date(row.at).toLocaleTimeString()}</time>}</>;
      return <li key={row.id + ':' + index} style={{ borderTop: index ? border : undefined, padding: '6px 10px', fontSize: 12 }}>
        {row.detail ? <details><summary style={{ cursor: 'pointer' }}>{heading}</summary>
          <pre style={{ ...textStyle, background: 'var(--theme-code-bg, #f4f6fa)', borderRadius: 'var(--ui-radius-sm, 2px)',
            margin: '6px 0 2px', padding: '8px 10px' }}>{row.name === 'agentMessage' ? formatCodexFileCitations(row.detail) : row.detail}</pre></details> : heading}
      </li>;
    })}
  </ol>;
}

export function CodexChildPanel({ session, executor, messageId, rootTurn, selected, live, cards, onSelect, onClose }: Props) {
  const visible = useContext(AppModalVisibilityContext);
  const frozen = useContext(WorkbenchInteractionContext);
  const open = !!selected && visible && !frozen;
  const card = cards.find(agent => agent.child === selected);
  const [loaded, setLoaded] = useState<{ child: string; detail: ChildDetail }>();
  const [version, refresh] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [receipts, setReceipts] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const busy = useRef(new Set<string>());
  const uncertain = useRef(new Map<string, { turn: string; text: string; id: string }>());
  const drawer = useRef<HTMLElement>(null);
  const agentNav = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const closePanel = useRef(onClose);
  closePanel.current = onClose;
  const detail = loaded?.child === selected ? loaded.detail : undefined;
  const latest = detail?.timeline?.[detail.timeline.length - 1];
  React.useLayoutEffect(() => {
    if (open) agentNav.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open, selected]);
  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (document.activeElement === document.body || drawer.current?.contains(document.activeElement))) {
        event.preventDefault();
        event.stopPropagation();
        closePanel.current();
      } else if (event.key === 'Tab' && document.activeElement === document.body) {
        event.preventDefault();
        close.current?.focus();
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('keydown', handleKey, true);
      if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus();
    };
  }, [open]);
  useEffect(() => {
    if (!open || !rootTurn) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      if (document.visibilityState === 'visible') {
        let response: ChildDetail;
        try { response = await api.codexChildPanel(session, executor, messageId, rootTurn, selected); }
        catch { response = { status: 'unavailable', message: '无法读取子代理详情，请检查所属节点连接。' }; }
        if (!current) return;
        setLoaded({ child: selected, detail: response });
      }
      if (current && live) timer = setTimeout(read, 4000);
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [open, session, executor, messageId, rootTurn, selected, live, version]);

  async function control(action: 'send' | 'relay' | 'interrupt') {
    if (!live || !detail?.controlTurn || !open || busy.current.has(selected)) return;
    const child = selected, text = (drafts[child] || '').trim();
    if (action === 'interrupt' ? !detail.canInterrupt : !text || !(action === 'relay' ? detail.relayPath : detail.canSend)) return;
    const key = JSON.stringify([child, action]), prior = uncertain.current.get(key);
    const body = action === 'interrupt' ? '' : text;
    const requestId = prior?.turn === detail.controlTurn && prior.text === body ? prior.id : uuid();
    uncertain.current.set(key, { turn: detail.controlTurn, text: body, id: requestId });
    busy.current.add(child);
    setPending(prev => ({ ...prev, [child]: true }));
    setReceipts(prev => ({ ...prev, [child]: '正在等待 Codex 回执…' }));
    try {
      const reply = await api.codexChildPanel(session, executor, messageId, rootTurn, child,
        { action, turn: detail.controlTurn, text: body, requestId });
      const accepted = reply.status === 'ok';
      if (reply.status !== 'unknown') uncertain.current.delete(key);
      const info = accepted ? { send: '子轮已接收消息', relay: '主代理已接收转发请求，子代理收件待确认', interrupt: 'Codex 已受理中断' }[action]
        : reply.message || '操作未获确认';
      setReceipts(prev => ({ ...prev, [child]: info + ' · ' + requestId }));
      if (accepted && action !== 'interrupt') setDrafts(prev => prev[child]?.trim() === text ? { ...prev, [child]: '' } : prev);
    } catch {
      setReceipts(prev => ({ ...prev, [child]: '回执未确认，请核对代理活动 · ' + requestId }));
    } finally {
      busy.current.delete(child);
      setPending(prev => ({ ...prev, [child]: false }));
      refresh(v => v + 1);
    }
  }
  if (!open || !card) return null;
  const status = detail?.turnStatus
    ? (!live && detail.turnStatus === 'inProgress' ? '最后观测为运行中' : childStatusLabel(detail.turnStatus)) : card.label;
  const notice = !rootTurn ? '旧记录仅保存了状态卡片。' : !detail ? '正在读取子代理详情…' : detail.message || detail.note;
  const canCompose = live && (detail?.canSend || detail?.relayPath);
  const canInterrupt = live && detail?.canInterrupt;
  return <AppModalPortal><div style={{ position: 'fixed', inset: 0, zIndex: 10022, background: '#0005', display: 'flex', justifyContent: 'flex-end' }}
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside ref={drawer} role="dialog" aria-modal="true" aria-label="本轮子代理" style={{ ...workflowDialogStyle,
      width: 'min(550px, 100%)', height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
      overflow: 'hidden', overflowWrap: 'anywhere', borderRadius: 0, borderWidth: '0 0 0 1px',
      background: 'var(--theme-panel-solid, var(--theme-bg-secondary, white))', color: 'var(--theme-text, #273244)' }}
      onKeyDown={event => {
        if (event.key !== 'Tab') return;
        const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), summary'))
          .filter(element => element.getClientRects().length > 0);
        if (!focusable.length) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }}>
      <header style={workflowHeaderStyle}>
        <WorkflowIcon name="branch" /><h2 style={{ margin: 0, flex: 1, fontSize: 16 }}>本轮子代理 <small style={secondaryStyle}>{cards.length}</small></h2>
        {rootTurn && <WorkflowButton icon="refresh" tone="quiet" onClick={() => refresh(v => v + 1)}>刷新</WorkflowButton>}
        <WorkflowButton icon="close" tone="quiet" aria-label="关闭" title="关闭" ref={close} onClick={onClose} />
      </header>
      <nav ref={agentNav} aria-label="切换子代理" style={{ padding: '10px 18px', display: 'flex', flexWrap: 'wrap', gap: 6,
        maxHeight: '22%', overflowY: 'auto', flexShrink: 0, borderBottom: border, background: 'var(--theme-bg-secondary)' }}>
        {cards.map(agent => <WorkflowButton key={agent.child} aria-pressed={agent.child === selected}
          title={agent.path || agent.child} aria-label={`${agent.path || agent.child} · ${agent.label}`}
          style={{ maxWidth: '100%', borderColor: agent.child === selected ? 'var(--theme-accent)' : undefined }} onClick={() => onSelect(agent.child)}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'left' }}>{agent.path || agent.child}</span>
          <span style={{ ...secondaryStyle, flexShrink: 0 }}>{agent.label}</span>
        </WorkflowButton>)}
      </nav>
      <div key={selected} style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '16px 18px', display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)', alignContent: 'start', gap: 16 }}>
        <div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 15 }}>{card.path || card.child}</strong><span style={secondaryStyle}>{status}</span>
          </div>
          {card.detail && card.detail !== (card.path || card.child) && <div style={secondaryStyle}>{card.detail}</div>}
          {latest && <div style={secondaryStyle}>最近活动 · {childActivityLabel(latest.name)} {childStatusLabel(latest.status)}</div>}
        </div>
        {notice && <div role="status" style={{ ...workflowNoticeStyle, margin: 0 }}>{notice}</div>}
        {detail && <>
          <PanelText title="分派任务" text={detail.task} empty="暂无任务正文" />
          {!!detail.actions?.length && <details><summary style={{ ...headingStyle, cursor: 'pointer' }}>主代理协作记录（{detail.actions.length}）</summary><ActivityList items={detail.actions} /></details>}
          <section><h3 style={headingStyle}>操作时间线</h3>{detail.timeline?.length ? <ActivityList items={detail.timeline} />
            : <span style={secondaryStyle}>暂无可读取的子代理活动</span>}</section>
          <PanelText title="结果" text={detail.result && formatCodexFileCitations(detail.result)} empty="暂无结果" />
        </>}
      </div>
      <footer style={{ borderTop: border, padding: '12px 18px', background: 'var(--theme-bg-secondary)',
        flexShrink: 0, maxHeight: '38%', overflowY: 'auto' }}>
        {canCompose && <textarea aria-label="给所选子代理发消息" placeholder="给所选子代理发消息" maxLength={12000}
          className="chat-textarea" rows={2} style={{ ...workflowFieldStyle, display: 'block', margin: '0 0 8px',
            borderRadius: 'var(--ui-radius-lg, 3px)', fontSize: 14, lineHeight: 1.5, resize: 'none' }}
          value={drafts[selected] || ''} onChange={e => setDrafts({ ...drafts, [selected]: e.target.value })} />}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          {canInterrupt && <WorkflowButton tone="quiet" style={{ marginRight: 'auto', color: 'var(--theme-error)' }}
            disabled={pending[selected]} onClick={() => void control('interrupt')}>中断此代理</WorkflowButton>}
          {live && detail?.relayPath && <WorkflowButton tone={detail.canSend ? 'normal' : 'primary'} disabled={pending[selected] || !drafts[selected]?.trim()} onClick={() => void control('relay')}>请主代理转发</WorkflowButton>}
          {live && detail?.canSend && <WorkflowButton tone="primary" disabled={pending[selected] || !drafts[selected]?.trim()} onClick={() => void control('send')}>发送消息</WorkflowButton>}
          {!canCompose && !canInterrupt && <span style={{ ...secondaryStyle, marginRight: 'auto' }}>{live ? '当前没有可控制的子轮' : '历史记录 · 只读'}</span>}
        </div>
        {receipts[selected] && <p role="status" style={{ ...workflowNoticeStyle, marginBottom: 0 }}>{receipts[selected]}</p>}
      </footer>
    </aside>
  </div></AppModalPortal>;
}
