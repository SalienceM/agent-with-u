import React, { useEffect, useRef, useState } from 'react';
import { api, loopControlTarget } from '../api';
import { uuid } from '../utils/uuid';
import { AppModalPortal } from './AppModalPortal';
import { WorkflowButton, WorkflowPopover, workflowNoticeStyle } from './WorkflowControls';

const fieldStyle: React.CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '8px 10px',
  color: 'var(--theme-text)', background: 'var(--theme-bg)', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', font: 'inherit' };

const Packet: React.FC<{ packet: any }> = ({ packet }) => <div style={{ fontSize: 12, lineHeight: 1.65 }}>
  <p style={workflowNoticeStyle}>包含 {packet.includedMessages} / {packet.messageCount} 条可见对话摘录
    {packet.truncated ? ' · 有省略或截断' : ' · 对话正文已纳入'}
    {packet.redacted ? ' · 已过滤凭据或内联二进制' : ''}
    {packet.omittedAttachments > 0 ? ` · ${packet.omittedAttachments} 个附件未转交正文` : ''}。{packet.notice}</p>
  <div style={{ overflowWrap: 'anywhere', color: 'var(--theme-text-muted)' }}>目录：{packet.workingDir}</div>
  {!!packet.changedFiles?.length && <div style={{ overflowWrap: 'anywhere' }}>近期工具修改的文件：{packet.changedFiles.join('、')}</div>}
  {packet.originalGoal && <details><summary>最初的任务目标</summary><div style={{ whiteSpace: 'pre-wrap' }}>{packet.originalGoal}</div></details>}
  {packet.sourceConstraints && <details><summary>来源会话约束</summary><div style={{ whiteSpace: 'pre-wrap' }}>{packet.sourceConstraints}</div></details>}
  {packet.userNote && <p style={{ whiteSpace: 'pre-wrap' }}><strong>交接补充</strong><br />{packet.userNote}</p>}
  <details><summary style={{ cursor: 'pointer', marginTop: 8 }}>原始对话摘录</summary>
    {packet.messages?.map((row: any) => <div key={row.id} style={{ marginTop: 10, borderLeft: '2px solid var(--theme-border)', paddingLeft: 10 }}>
      <strong>{row.role === 'user' ? '用户' : '助手'}{row.failed ? ' · 此轮未正常完成' : ''}</strong>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.text || '（无文字正文）'}</div>
    </div>)}
  </details>
  {!!packet.evidence?.length && <details><summary style={{ cursor: 'pointer', marginTop: 8 }}>工具记录摘录 · 需重新核实</summary>
    {packet.evidence.map((row: any, index: number) => <pre key={index} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {row.name} · {row.status}{'\n'}{row.input}{'\n'}{row.output}
    </pre>)}
  </details>}
  {packet.prior && <details><summary style={{ cursor: 'pointer', marginTop: 8 }}>更早的交接摘录</summary>
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{packet.prior}</pre></details>}
</div>;

interface Request { requestId: string; targetBackendId: string; fingerprint: string; note: string; targetSessionId?: string; checkpoint?: string }
interface HandoffTarget { id: string; backendId: string; title: string; checkpoint: string }
interface BackendChoice { value: string; backendId: string; label: string; peer?: HandoffTarget }
interface Props {
  open: boolean; sessionId: string; executor: string; backendId: string; backends: any[];
  active: boolean; running: boolean; onClose: () => void; onOpenSession?: (id: string) => void;
}

export const BackendHandoffDialog: React.FC<Props> = (props) => {
  const { open, sessionId, executor, backendId, backends, running, onClose } = props;
  const key = `awu:backend-handoff:v1:${JSON.stringify([loopControlTarget(sessionId, executor).user, executor, sessionId])}`;
  const live = useRef(props); live.current = props;
  const scope = useRef(key); scope.current = key;
  const mounted = useRef(true), inFlight = useRef(false), dialog = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState(''), [note, setNote] = useState('');
  const [preview, setPreview] = useState<any>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [pending, setPending] = useState<Request | null>(null), [retryable, setRetryable] = useState(false);
  const targets: HandoffTarget[] = preview?.targets || [];
  const choices = backends.filter(b => b.id !== backendId && b.enabled !== false && b.type !== 'dashscope-image').flatMap<BackendChoice>(b => {
    const peers = targets.filter(row => row.backendId === b.id);
    return peers.length ? peers.map(row => ({ value: `session:${row.id}`, backendId: b.id, peer: row,
      label: `${b.label || b.id} · 接回已有对话${peers.length > 1 ? ` · ${row.title} (${row.id.slice(0, 8)})` : ''}` }))
      : [{ value: b.id, backendId: b.id, label: `${b.label || b.id} · 新会话` }];
  });
  const choice = choices.find(option => option.value === target);
  const generation = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = async () => {
    const turn = ++generation.current;
    setBusy(true); setError(''); setPreview(null);
    try {
      const result = await api.sessionBackendHandoffPreview(sessionId, executor);
      if (!mounted.current || scope.current !== key || turn !== generation.current) return;
      if (result.status !== 'ok') throw new Error(result.message || '无法读取交接预览');
      setPreview(result);
    } catch (e: any) { if (scope.current === key && turn === generation.current) setError(e.message || '无法读取交接预览'); }
    finally { if (scope.current === key && turn === generation.current) setBusy(false); }
  };
  useEffect(() => {
    if (!open) return;
    let saved: Request | null = null;
    try { saved = JSON.parse(sessionStorage.getItem(key) || 'null'); }
    catch { setError('无法读取交接回执，请检查浏览器存储。'); }
    setPending(saved); setRetryable(false); setBusy(inFlight.current);
    setTarget(saved?.targetSessionId ? `session:${saved.targetSessionId}` : saved?.targetBackendId || ''); setNote(saved?.note || '');
    if (!saved) void load();
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => { generation.current++; if (previous?.isConnected) previous.focus(); };
  }, [open, key]);

  const create = async (retry = false) => {
    if (inFlight.current || busy || (!pending && !choice)) return;
    inFlight.current = true; setBusy(true); setError(''); setRetryable(false);
    const current = () => mounted.current && scope.current === key;
    let request: Request | null = pending;
    try {
      request = pending || { requestId: uuid(), targetBackendId: choice!.backendId, fingerprint: preview.fingerprint, note,
        ...(choice?.peer && { targetSessionId: choice.peer.id, checkpoint: choice.peer.checkpoint }) };
      sessionStorage.setItem(key, JSON.stringify(request));
      setPending(request);
      let result;
      try {
        if (pending && !retry) result = await api.sessionBackendHandoffStatus(sessionId, executor, request.requestId, request.targetSessionId);
        else if (request.targetSessionId) result = await api.sessionBackendHandoffSwitch(sessionId, executor, request.targetSessionId, request);
        else result = await api.sessionBackendHandoffCreate(sessionId, executor, request);
      } catch (e: any) {
        if (e?.notSubmitted && !pending) { sessionStorage.removeItem(key); if (current()) setPending(null); throw e; }
        if (pending && !retry) throw e;
        result = await api.sessionBackendHandoffStatus(sessionId, executor, request.requestId, request.targetSessionId);
      }
      if (result.status === 'succeeded' && result.session?.id) {
        sessionStorage.removeItem(key);
        if (!request.targetSessionId) window.dispatchEvent(new CustomEvent('session-created', { detail: result.session }));
        if (current()) {
          setPending(null); onClose();
          if (live.current.active && live.current.open) live.current.onOpenSession?.(result.session.id);
        }
      } else if (result.status === 'error') {
        sessionStorage.removeItem(key);
        if (current()) { setPending(null); setError(result.message || '未能完成交接'); }
      } else if (current()) {
        setRetryable(['not_found', 'incomplete'].includes(result.status));
        setError('交接结果尚未确认，请核对结果。');
      }
    } catch (e: any) { if (current()) setError(e.message || '连接中断，请核对交接结果。'); }
    finally { inFlight.current = false; if (current()) setBusy(false); }
  };

  if (!open) return null;
  return <AppModalPortal><div onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', zIndex: 4000, display: 'grid', placeItems: 'center', padding: 16 }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="backend-handoff-title" tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
        if (event.key === 'Tab') {
          const items = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary') || []);
          if (!items.length) { event.preventDefault(); return; }
          const first = items[0], last = items[items.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }} style={{ width: 'min(560px, 100%)', maxHeight: '82dvh', overflowY: 'auto', padding: 20, boxSizing: 'border-box', borderRadius: 'var(--ui-radius-lg, 3px)',
        border: '1px solid var(--theme-border)', background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <h2 id="backend-handoff-title" style={{ margin: 0, flex: 1, fontSize: 16 }}>切换任务 Backend</h2>
        <WorkflowButton tone="quiet" icon="close" aria-label="关闭交接" onClick={onClose} />
      </div>
      <p style={{ color: 'var(--theme-text-muted)', fontSize: 12, lineHeight: 1.7 }}>同一任务共用工作目录和侧栏位置。切换时带上最新交接资料；选用过的 Backend 可接回已有对话，首次使用会创建会话。发送下一条消息后继续工作。</p>
      <label style={{ fontSize: 12 }}>目标 Backend<select aria-label="目标 Backend" value={pending ? target : choice?.value || ''} disabled={busy || !!pending}
        onChange={event => setTarget(event.target.value)} style={{ ...fieldStyle, marginTop: 6, marginBottom: 12 }}>
        <option value="">请选择</option>
        {pending && !preview && <option value={target}>{backends.find(b => b.id === pending.targetBackendId)?.label || pending.targetBackendId}</option>}
        {(!pending || preview) && choices.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select></label>
      {preview && !Array.isArray(preview.targets) && <p role="status" style={workflowNoticeStyle}>此节点支持新建交接会话。更新执行节点后即可接回已有 Backend 对话。</p>}
      <label style={{ fontSize: 12 }}>交接补充（可选）<textarea aria-label="交接补充" value={note} maxLength={6000} disabled={busy || !!pending}
        onChange={event => setNote(event.target.value)} rows={3} placeholder="当前目标、必须保留的决定、已验证结果、下一步和关键文件…"
        style={{ ...fieldStyle, resize: 'vertical', marginTop: 6 }} /></label>
      {preview?.packet && <Packet packet={preview.packet} />}
      {error && <p role="alert" style={workflowNoticeStyle}>{error}</p>}
      {running && <p role="status" style={workflowNoticeStyle}>当前会话仍在运行，请结束后再交接。</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        {!pending && <WorkflowButton disabled={busy} icon="refresh" onClick={() => void load()}>刷新预览</WorkflowButton>}
        {retryable && <WorkflowButton disabled={busy || running} onClick={() => void create(true)}>继续切换</WorkflowButton>}
        <WorkflowButton tone="primary" disabled={busy || (!pending && (running || !choice || !preview))} onClick={() => void create()}>
          {busy ? '处理中…' : pending ? '核对结果' : '同步并切换'}</WorkflowButton>
      </div>
    </div>
  </div></AppModalPortal>;
};

export const BackendHandoffNotice: React.FC<{ session: any; onOpenSession?: (id: string) => void }> = ({ session, onOpenSession }) => {
  const [open, setOpen] = useState(false);
  const [packet, setPacket] = useState<any>(null), [error, setError] = useState('');
  const generation = useRef(0), reading = useRef(false);
  useEffect(() => { setPacket(null); setError(''); return () => { generation.current++; reading.current = false; }; }, [session.id, session.execKey]);
  const load = async () => {
    if (packet || reading.current) return;
    reading.current = true; const turn = generation.current;
    try {
      const result = await api.sessionBackendHandoffGet(session.id, session.execKey);
      if (turn === generation.current) { setPacket(result.packet); setError(''); }
    } catch (e: any) { if (turn === generation.current) setError(e.message || '无法读取交接资料'); }
    finally { if (turn === generation.current) reading.current = false; }
  };
  useEffect(() => { if (open) void load(); }, [open, session.id, session.execKey]);
  const name = String(session.handoffIncomingTitle || session.handoffSourceTitle || '其他会话');
  const short = name.length > 20 ? `${name.slice(0, 20)}…` : name;
  // 浮层走 portal，React 事件仍会沿组件树冒泡；拦在这里，避免点入口被当成点聊天区。
  return <div onClick={event => event.stopPropagation()} style={{ display: 'inline-flex', minWidth: 0 }}>
    <WorkflowPopover label="Backend 交接资料" title={`交接自「${short}」`} icon="branch" open={open}
      onOpenChange={setOpen} width={520}>
      <p style={workflowNoticeStyle}>新 Backend 收到的是可见对话摘录，不是原会话内部上下文和工具状态的无损迁移；请以实际文件为准核对，再继续任务。</p>
      {packet ? <Packet packet={packet} /> : error ? <p role="alert">{error}</p> : <p>正在读取交接资料…</p>}
      <WorkflowButton tone="quiet" icon="history" onClick={() => onOpenSession?.(session.handoffIncomingId || session.handoffSourceId)}>回看来源会话</WorkflowButton>
    </WorkflowPopover>
  </div>;
};
