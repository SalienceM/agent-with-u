import React, { useEffect, useRef, useState } from 'react';
import { api, loopControlTarget } from '../api';
import { uuid } from '../utils/uuid';
import { AppModalPortal } from './AppModalPortal';
import { WorkflowButton, WorkflowPopover, workflowNoticeStyle } from './WorkflowControls';

const fieldStyle: React.CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '8px 10px',
  color: 'var(--theme-text)', background: 'var(--theme-bg)', border: '1px solid var(--theme-border)', borderRadius: 6, font: 'inherit' };

const Packet: React.FC<{ packet: any }> = ({ packet }) => <div style={{ fontSize: 12, lineHeight: 1.65 }}>
  <p style={workflowNoticeStyle}>包含 {packet.includedMessages} / {packet.messageCount} 条可见对话摘录
    {packet.truncated ? ' · 有省略或截断' : ' · 对话正文已纳入'}
    {packet.redacted ? ' · 已过滤凭据或内联二进制' : ''}
    {packet.omittedAttachments > 0 ? ` · ${packet.omittedAttachments} 个附件未转交正文` : ''}。{packet.notice}</p>
  <div style={{ overflowWrap: 'anywhere', color: 'var(--theme-text-muted)' }}>目录：{packet.workingDir}</div>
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

interface Request { requestId: string; targetBackendId: string; fingerprint: string; note: string }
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
    setTarget(saved?.targetBackendId || ''); setNote(saved?.note || '');
    if (!saved) void load();
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => { generation.current++; if (previous?.isConnected) previous.focus(); };
  }, [open, key]);

  const create = async (retry = false) => {
    if (inFlight.current || busy) return;
    inFlight.current = true; setBusy(true); setError(''); setRetryable(false);
    const current = () => mounted.current && scope.current === key;
    let request: Request | null = pending;
    try {
      request = pending || { requestId: uuid(), targetBackendId: target, fingerprint: preview.fingerprint, note };
      sessionStorage.setItem(key, JSON.stringify(request));
      setPending(request);
      let result;
      try {
        result = pending && !retry
          ? await api.sessionBackendHandoffStatus(sessionId, executor, request.requestId)
          : await api.sessionBackendHandoffCreate(sessionId, executor, request);
      } catch (e: any) {
        if (e?.notSubmitted && !pending) { sessionStorage.removeItem(key); if (current()) setPending(null); throw e; }
        if (pending && !retry) throw e;
        result = await api.sessionBackendHandoffStatus(sessionId, executor, request.requestId);
      }
      if (result.status === 'succeeded' && result.session?.id) {
        sessionStorage.removeItem(key);
        window.dispatchEvent(new CustomEvent('session-created', { detail: result.session }));
        if (current()) {
          setPending(null); onClose();
          if (live.current.active && live.current.open) live.current.onOpenSession?.(result.session.id);
        }
      } else if (result.status === 'error') {
        sessionStorage.removeItem(key);
        if (current()) { setPending(null); setError(result.message || '未创建目标会话'); }
      } else if (current()) {
        setRetryable(['not_found', 'incomplete'].includes(result.status));
        setError('创建结果尚未确认，请核对结果。不会自动重复创建会话。');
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
      }} style={{ width: 'min(560px, 100%)', maxHeight: '82dvh', overflowY: 'auto', padding: 20, boxSizing: 'border-box', borderRadius: 12,
        border: '1px solid var(--theme-border)', background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <h2 id="backend-handoff-title" style={{ margin: 0, flex: 1, fontSize: 16 }}>交接到其他 Backend</h2>
        <WorkflowButton tone="quiet" icon="close" aria-label="关闭交接" onClick={onClose} />
      </div>
      <p style={{ color: 'var(--theme-text-muted)', fontSize: 12, lineHeight: 1.7 }}>创建同目录的新 Session，原会话保留。两边共享实际文件，请避免同时修改。转交可见资料，不等同于原生上下文的无损迁移；创建后由你发送消息开始。模型及工具能力使用目标 Backend 的配置。</p>
      <label style={{ fontSize: 12 }}>目标 Backend<select aria-label="目标 Backend" value={target} disabled={busy || !!pending}
        onChange={event => setTarget(event.target.value)} style={{ ...fieldStyle, marginTop: 6, marginBottom: 12 }}>
        <option value="">请选择</option>
        {backends.filter(b => b.id !== backendId && b.enabled !== false && b.type !== 'dashscope-image').map(b => <option key={b.id} value={b.id}>{b.label || b.id} · {b.type}</option>)}
      </select></label>
      <label style={{ fontSize: 12 }}>交接补充（可选）<textarea aria-label="交接补充" value={note} maxLength={6000} disabled={busy || !!pending}
        onChange={event => setNote(event.target.value)} rows={3} placeholder="当前目标、必须保留的决定、已验证结果、下一步和关键文件…"
        style={{ ...fieldStyle, resize: 'vertical', marginTop: 6 }} /></label>
      {preview?.packet && <Packet packet={preview.packet} />}
      {error && <p role="alert" style={workflowNoticeStyle}>{error}</p>}
      {running && <p role="status" style={workflowNoticeStyle}>当前会话仍在运行，请结束后再交接。</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        {!pending && <WorkflowButton disabled={busy} icon="refresh" onClick={() => void load()}>刷新预览</WorkflowButton>}
        {retryable && <WorkflowButton disabled={busy || running} onClick={() => void create(true)}>继续创建</WorkflowButton>}
        <WorkflowButton tone="primary" disabled={busy || (!pending && (running || !target || !preview))} onClick={() => void create()}>
          {busy ? '处理中…' : pending ? '核对结果' : '创建并打开新会话'}</WorkflowButton>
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
  useEffect(() => { if (open) void load(); }, [open, session.id]);
  const name = String(session.handoffSourceTitle || '其他会话');
  const short = name.length > 20 ? `${name.slice(0, 20)}…` : name;
  // 浮层走 portal，React 事件仍会沿组件树冒泡；拦在这里，避免点入口被当成点聊天区。
  return <div onClick={event => event.stopPropagation()} style={{ display: 'inline-flex', minWidth: 0 }}>
    <WorkflowPopover label="Backend 交接资料" title={`交接自「${short}」`} icon="branch" open={open}
      onOpenChange={setOpen} width={520}>
      <p style={workflowNoticeStyle}>新 Backend 收到的是可见对话摘录，不是原会话内部上下文和工具状态的无损迁移；请以实际文件为准核对，再继续任务。</p>
      {packet ? <Packet packet={packet} /> : error ? <p role="alert">{error}</p> : <p>正在读取交接资料…</p>}
      <WorkflowButton tone="quiet" icon="history" onClick={() => onOpenSession?.(session.handoffSourceId)}>回看来源会话</WorkflowButton>
    </WorkflowPopover>
  </div>;
};
