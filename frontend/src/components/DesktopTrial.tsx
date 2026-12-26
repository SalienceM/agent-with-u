import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentUserProfile, isTauri } from '../api';
import { desktopId, desktopTicketKey } from '../utils/desktopSwitch';
import { desktopSwitchBlocker, takeDesktopDrafts } from '../utils/desktopTrialGuard';
import { WorkflowButton, workflowDialogStyle, workflowHeaderStyle } from './WorkflowControls';

type Operation = 'status' | 'choose' | 'prepare';
interface Status {
  sameWindow: true;
  phase: 'idle' | 'building' | 'ready' | 'failed';
  root: string;
  message: string;
  revision: string;
}
const updateHint = '请先更新 AWU 桌面端，再在主窗口切换版本。';
const muted: React.CSSProperties = { color: 'var(--theme-text-muted, #687487)', fontSize: 12 };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' };

function reason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || '无法切换版本，请重试。');
  return /desktop_trial_\w+.*not found|unknown command.*desktop_trial_/i.test(message) ? updateHint : message;
}

function owner() {
  const { mode, realm, userId } = getCurrentUserProfile();
  return JSON.stringify([mode, realm, userId]);
}

async function switchWindow(revision: string, current: () => boolean) {
  const drafts = takeDesktopDrafts();
  const ticket = await invoke<string>('desktop_trial_switch', { revision, drafts });
  if (!desktopId(ticket)) throw Error('未能准备好当前窗口，未切换版本。');
  // 回执到达时账号、编辑状态或面板可能已经变化。没有写入票据就不会触发切换。
  let reloading = false;
  try {
    if (!current()) return;
    if (takeDesktopDrafts() !== drafts) throw Error('草稿刚刚变化，请重新切换。');
    try { sessionStorage.setItem(desktopTicketKey, ticket); }
    catch { throw Error('当前窗口存储不可用，未切换版本。'); }
    location.reload();
    reloading = true;
  } catch (error) {
    try { sessionStorage.removeItem(desktopTicketKey); } catch { /* 无法使用存储 */ }
    throw error;
  } finally {
    if (!reloading) void invoke('desktop_trial_done', { ticket }).catch(() => {});
  }
}

export const ReturnToStable: React.FC<{ onError: (message: string) => void }> = ({ onError }) => {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const back = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    const account = owner();
    try { await switchWindow('', () => account === owner()); }
    catch (error) { onError(reason(error)); }
    finally { pending.current = false; setBusy(false); }
  };
  return <button type="button" onClick={() => void back()} disabled={busy}
    style={{ fontSize: 12, flexShrink: 0, cursor: 'pointer', padding: '4px 8px', borderRadius: 4, border: 0,
      color: 'var(--theme-accent, #68a0ff)', background: 'var(--theme-accent-bg, #4b82f022)' }}>
    {busy ? '正在切回…' : '开发版 · 切回正式版'}
  </button>;
};

const DesktopLauncher: React.FC = () => {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Operation>();
  const sequence = useRef(0);
  const writing = useRef(false);

  const run = useCallback(async (op: Operation) => {
    if (writing.current) return;
    const id = ++sequence.current;
    const account = owner();
    const current = () => sequence.current === id && account === owner();
    if (op !== 'status') { writing.current = true; setBusy(op); }
    setError('');
    try {
      if (op === 'prepare') {
        const blocker = desktopSwitchBlocker();
        if (blocker) { setError(blocker); return; }
      }
      const value = await invoke<Status>('desktop_trial_' + op);
      if (!current()) return;
      if (value?.sameWindow !== true || !['idle', 'building', 'ready', 'failed'].includes(value.phase)
          || typeof value.root !== 'string' || typeof value.message !== 'string'
          || (value.phase === 'ready' && !desktopId(value.revision))) throw Error(updateHint);
      setStatus(value);
      // 关掉面板或只读查询状态都不应导致迟到的自动切换。
      if (op === 'prepare' && value.phase === 'ready') {
        try { await switchWindow(value.revision, current); }
        catch (error) { if (current()) setError(reason(error)); }
      }
    } catch (error) {
      if (!current()) return;
      setStatus(undefined);
      setError(reason(error));
    } finally {
      if (id === sequence.current) { writing.current = false; setBusy(undefined); }
    }
  }, []);
  useEffect(() => {
    void run('status');
    return () => { ++sequence.current; };
  }, [run]);
  useEffect(() => {
    if (busy || status?.phase !== 'building') return;
    const timer = window.setTimeout(() => void run('status'), 1000);
    return () => window.clearTimeout(timer);
  }, [busy, status, run]);

  const compiling = busy === 'prepare' || status?.phase === 'building';
  return <>
    <div>在当前窗口切换界面，保留账号、会话和聊天草稿。后端保持不变。</div>
    {status?.root && <div style={row}>
      <span style={{ ...muted, flex: '1 1 180px' }}>{status.root}</span>
      {!compiling && <WorkflowButton tone="quiet" disabled={!!busy} onClick={() => void run('choose')}>更换目录</WorkflowButton>}
    </div>}
    {(error || status?.phase === 'failed') && <div role="alert">{error || status?.message}</div>}
    {!status ? error
      ? <WorkflowButton style={{ justifySelf: 'end' }} icon="refresh" onClick={() => void run('status')}>重新检查</WorkflowButton>
      : <div role="status">正在检查桌面端…</div>
      : compiling ? <div role="status">正在编译开发版…{busy === 'prepare' && ' 关闭面板将留在正式版。'}</div> : <>
        {!status.root && <div style={muted}>请选择可信的本机 AWU 源码。开发版能访问真实会话和文件。</div>}
        <WorkflowButton style={{ justifySelf: 'end' }} tone="primary" disabled={!!busy}
          onClick={() => void run(status.root ? 'prepare' : 'choose')}>
          {status.root ? '切到开发版' : '选择 AWU 源码目录'}
        </WorkflowButton>
      </>}
  </>;
};

export const DesktopTrialDialog: React.FC<{ origin: HTMLElement; close: () => void }> = ({ origin, close }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => {
      node.close();
      if (origin.isConnected) origin.focus({ preventScroll: true });
    };
  }, [origin]);
  return <dialog ref={dialog} aria-label="试用开发版" onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => event.stopPropagation()}
    style={{ ...workflowDialogStyle, margin: 'auto', padding: 0, boxSizing: 'border-box', width: 'min(440px, 94vw)',
      maxHeight: '92dvh', background: 'var(--theme-panel-solid, #fff)', color: 'var(--theme-text, #273244)', overflowWrap: 'anywhere' }}>
    <header style={{ ...workflowHeaderStyle, padding: '10px 16px', justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 15 }}>试用开发版</strong>
      <WorkflowButton tone="quiet" icon="close" aria-label="关闭面板" title="关闭面板" onClick={close} style={{ padding: 5 }} />
    </header>
    <div style={{ display: 'grid', gap: 16, padding: 18 }}>
      {!isTauri() ? '请在新版 AWU 桌面主窗口的「更多功能」中选择「试用开发版」。' : <DesktopLauncher />}
    </div>
  </dialog>;
};
