import React, { useContext, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { uuid } from '../utils/uuid';
import { childActivityLabel, childStatusLabel, type ChildActivity, type ChildCard, type ChildDetail } from '../utils/codexCollaboration';
import { AppModalPortal, AppModalVisibilityContext, WorkbenchInteractionContext } from './AppModalPortal';

interface Props {
  session: string; executor: string; messageId: string; rootTurn: string; selected: string; live: boolean;
  cards: ChildCard[]; onSelect: (id: string) => void; onClose: () => void;
}

const button: React.CSSProperties = { color: 'inherit', background: 'var(--theme-bg-secondary, #252934)',
  border: '1px solid var(--theme-border, #515561)', borderRadius: 6, padding: '5px 10px', font: 'inherit' };
const block: React.CSSProperties = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '6px 0 14px', font: 'inherit' };

function ActivityList({ items }: { items: ChildActivity[] }) {
  return <ol style={{ paddingLeft: 22 }}>{items.map((row, index) =>
    <li key={row.id + ':' + index} style={{ margin: '6px 0' }}>
      {row.detail ? <details><summary>{row.at ? new Date(row.at).toLocaleTimeString() + ' · ' : ''}{childActivityLabel(row.name)} {childStatusLabel(row.status)}</summary>
        <pre style={block}>{row.detail}</pre></details> : <>{childActivityLabel(row.name)} {childStatusLabel(row.status)}</>}
    </li>)}</ol>;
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
  const close = useRef<HTMLButtonElement>(null);
  const closePanel = useRef(onClose);
  closePanel.current = onClose;
  const detail = loaded?.child === selected ? loaded.detail : undefined;
  const latest = detail?.timeline?.[detail.timeline.length - 1];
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
  return <AppModalPortal><div style={{ position: 'fixed', inset: 0, zIndex: 10022, background: '#0005', display: 'flex', justifyContent: 'flex-end' }}
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside ref={drawer} role="dialog" aria-modal="true" aria-label="本轮子代理" style={{ width: 'min(550px, 100%)',
      height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--theme-panel-solid, #171b24)',
      color: 'var(--theme-text, #e4e8ef)', boxShadow: '-4px 0 18px #0003', fontSize: 14 }}
      onKeyDown={event => {
        if (event.key !== 'Tab') return;
        const focusable = drawer.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), summary');
        if (!focusable?.length) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }}>
      <header style={{ padding: '15px 18px', display: 'flex', alignItems: 'center', gap: 8, borderBottom: '1px solid #80808045' }}>
        <strong style={{ flex: 1 }}>本轮子代理 · {cards.length}</strong>
        {rootTurn && <button style={button} onClick={() => refresh(v => v + 1)}>刷新</button>}
        <button style={button} ref={close} onClick={onClose}>关闭</button>
      </header>
      <nav aria-label="切换子代理" style={{ padding: '10px 18px', display: 'flex', gap: 6, overflowX: 'auto' }}>
        {cards.map(agent => <button key={agent.child} aria-pressed={agent.child === selected}
          style={{ ...button, flexShrink: 0, borderColor: agent.child === selected ? '#659fff' : undefined }} onClick={() => onSelect(agent.child)}>
          {agent.path || agent.child} · {agent.label}</button>)}
      </nav>
      <section style={{ overflowY: 'auto', padding: '0 18px 14px', flex: 1 }}>
        <h3>{card.path || card.child}</h3>
        <div style={{ overflowWrap: 'anywhere' }}>{card.detail}</div>
        <p>{detail?.turnStatus ? (!live && detail.turnStatus === 'inProgress' ? '最后观测为运行中' : childStatusLabel(detail.turnStatus)) : card.label}</p>
        {latest && <p>最近活动 · {childActivityLabel(latest.name)} {childStatusLabel(latest.status)}</p>}
        <div role="status">{!rootTurn ? '旧记录仅保存了状态卡片。' : !detail ? '正在读取子代理详情…' : detail.message || detail.note}</div>
        <h4>分派任务</h4><pre style={block}>{detail?.task || '暂无任务正文'}</pre>
        {!!detail?.actions?.length && <details><summary>主代理协作记录（{detail.actions.length}）</summary><ActivityList items={detail.actions} /></details>}
        <h4>操作时间线</h4>{detail?.timeline?.length ? <ActivityList items={detail.timeline} /> : '暂无可读取的子代理活动'}
        <h4>结果</h4><pre style={block}>{detail?.result || '暂无结果'}</pre>
      </section>
      <footer style={{ borderTop: '1px solid #80808045', padding: '12px 18px' }}>
        {live && (detail?.canSend || detail?.relayPath) && <textarea aria-label="给所选子代理发消息" placeholder="给所选子代理发消息" maxLength={12000}
          style={{ width: '100%', boxSizing: 'border-box', minHeight: 58, marginBottom: 6, font: 'inherit' }}
          value={drafts[selected] || ''} onChange={e => setDrafts({ ...drafts, [selected]: e.target.value })} />}
        <div style={{ display: 'flex', gap: 8 }}>
          {live && detail?.canSend && <button style={button} disabled={pending[selected] || !drafts[selected]?.trim()} onClick={() => void control('send')}>发送消息</button>}
          {live && detail?.relayPath && <button style={button} disabled={pending[selected] || !drafts[selected]?.trim()} onClick={() => void control('relay')}>请主代理转发</button>}
          {live && detail?.canInterrupt && <button style={button} disabled={pending[selected]} onClick={() => void control('interrupt')}>中断此代理</button>}
          {(!live || !detail?.canInterrupt && !detail?.canSend) && <span>{live ? '当前没有可控制的子轮' : '历史记录 · 只读'}</span>}
        </div>
        {receipts[selected] && <p role="status" style={{ overflowWrap: 'anywhere' }}>{receipts[selected]}</p>}
      </footer>
    </aside>
  </div></AppModalPortal>;
}
