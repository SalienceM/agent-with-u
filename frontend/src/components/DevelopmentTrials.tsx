import React, { lazy, Suspense, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { api, getCurrentUserProfile, onCurrentUserChanged, type CurrentUserProfile } from '../api';
import { fileRequest, type TrialDeliveryRequest, type TrialRequest } from '../utils/developmentTrial';
import { AppModalPortal, AppModalVisibilityContext, WorkbenchInteractionContext } from './AppModalPortal';
import { DesktopTrialContext, inSessionDevelopment } from './DesktopTrialContext';
import { ReviewWorkspaceContext } from './javaReview/ReviewWorkspaceContext';
import { WorkflowButton, workflowDialogStyle, workflowFieldStyle, workflowHeaderStyle } from './WorkflowControls';

const JavaReviewTrial = lazy(() => import('./javaReview/JavaReviewTrial'));
const DevelopmentFileTrial = lazy(() => import('./DevelopmentFileTrial'));

type Selection = TrialRequest | { kind: 'menu' };
type Open = (request: Selection, trigger: HTMLElement | null) => void;
export const DevelopmentTrialContext = React.createContext<Open | null>(null);

export const DevelopmentTrialAction: React.FC<{ request: TrialDeliveryRequest }> = ({ request }) => {
  const open = useContext(DevelopmentTrialContext);
  const desktop = useContext(DesktopTrialContext);
  const reviewSpace = useContext(ReviewWorkspaceContext);
  // 沿用会话的可见性和冻结保护，桌面交付只传回焦元素，不走报告或文件读取流程。
  const available = !!open && (request.kind !== 'desktop' || !!desktop);
  return <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 10 }}>
    <WorkflowButton tone="primary" icon="spark" aria-haspopup={request.kind === 'java-review' && reviewSpace ? undefined : 'dialog'} disabled={!available}
      onClick={event => {
        if (!open) return;
        if (request.kind === 'desktop') desktop?.(event.currentTarget);
        else open(request, event.currentTarget);
      }}>试用新版</WorkflowButton>
    <span style={{ fontSize: 12, color: 'var(--theme-text-muted)', overflowWrap: 'anywhere' }}>
      {request.kind === 'desktop' ? available ? '打开开发版切换面板' : inSessionDevelopment ? '已在使用开发版' : '请在新版 AWU 桌面主窗口中使用'
        : !open ? '请在普通项目会话中打开' : request.kind === 'java-review'
        ? 'Java 走查 · 只读' : '离线页面 · ' + request.path.split('/').pop()?.replace(/\.awu-trial\.html$/, '')}
    </span>
  </div>;
};

interface Scope {
  user: CurrentUserProfile;
  session: string;
  executor: string;
  workingDir: string;
}
const identity = (user: CurrentUserProfile) => JSON.stringify([user.mode, user.realm, user.userId]);

export const DevelopmentTrialProvider: React.FC<Scope & { enabled: boolean; children: React.ReactNode }> =
  ({ children, enabled, user, session, executor, workingDir }) => {
    const visible = useContext(AppModalVisibilityContext), frozen = useContext(WorkbenchInteractionContext);
    const openReview = useContext(ReviewWorkspaceContext);
    const scope = enabled && visible && !frozen && user.userId && session && executor && workingDir
      ? JSON.stringify([identity(user), session, executor, workingDir]) : '';
    const [trial, setTrial] = useState<{ scope: string; request: Selection; trigger: HTMLElement | null }>();
    const open = useCallback<Open>((request, trigger) => {
      if (!scope) return;
      if (request.kind === 'java-review' && openReview) {
        openReview({ session, executor, workingDir, trial: true });
        return;
      }
      setTrial({ scope, request, trigger });
    }, [scope, openReview, session, executor, workingDir]);
    const close = useCallback(() => setTrial(undefined), []);
    // 只销毁试用，保留消息、输入草稿和会话页自身的生命周期。
    useLayoutEffect(() => { if (trial && trial.scope !== scope) close(); }, [trial, scope, close]);
    return <DevelopmentTrialContext.Provider value={scope ? open : null}>
      {children}
      {trial && trial.scope === scope && <AppModalPortal>
        <TrialDialog user={user} session={session} executor={executor} workingDir={workingDir}
          initial={trial.request} trigger={trial.trigger} close={close} />
      </AppModalPortal>}
    </DevelopmentTrialContext.Provider>;
  };

const OtherTrialFile: React.FC<{ choose: (request: TrialRequest) => void }> = ({ choose }) => {
  const [path, setPath] = useState(''), [previous, setPrevious] = useState('');
  const request = fileRequest(path.trim(), previous.trim() || undefined);
  return <details style={{ borderTop: '1px solid var(--theme-border)', marginTop: 14, paddingTop: 12 }}>
    <summary style={{ cursor: 'pointer', color: 'var(--theme-text-muted)' }}>打开其他试用文件</summary>
    <form style={{ display: 'grid', gap: 12, marginTop: 12 }}
      onSubmit={event => { event.preventDefault(); if (request) choose(request); }}>
      <label>新版文件 · 当前工作区相对路径<input style={workflowFieldStyle} value={path}
        placeholder="trial-previews/demo.awu-trial.html" onChange={event => setPath(event.target.value)} /></label>
      <label>原版文件（选填）<input style={workflowFieldStyle} value={previous}
        placeholder="trial-previews/before.awu-trial.html" onChange={event => setPrevious(event.target.value)} /></label>
      {path && !request && <span role="alert">请使用不同的 .awu-trial.html 文件。路径用 / 分隔，不能含空格或隐藏目录。</span>}
      <WorkflowButton type="submit" disabled={!request}>打开试用文件</WorkflowButton>
    </form>
  </details>;
};

class TrialBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <div role="alert" style={{ padding: 20 }}>试用页面加载失败，请退出后重试。</div> : this.props.children;
  }
}

const TrialDialog: React.FC<Scope & { initial: Selection; trigger: HTMLElement | null; close: () => void }> =
  ({ initial, trigger, user, session, executor, workingDir, close }) => {
    const dialog = useRef<HTMLDialogElement>(null);
    const openDesktopTrial = useContext(DesktopTrialContext);
    const openReview = useContext(ReviewWorkspaceContext);
    const [selection, choose] = useState(initial);
    const [reading, setReading] = useState(false);
    const [online, setOnline] = useState<boolean>();
    const account = identity(user);
    useLayoutEffect(() => {
      if (identity(getCurrentUserProfile()) !== account) { close(); return; }
      const element = dialog.current!;
      element.showModal();
      const offUser = onCurrentUserChanged((profile, changed) => {
        if (changed || identity(profile) !== account) close();
      });
      // 断开后丢弃报告和脚本，即使立即重连也需手动再次打开。
      const offNode = api.onExecutorConnectionStatus(executor, connected =>
        setOnline(previous => previous === false ? false : connected));
      return () => {
        offNode(); offUser(); element.close();
        if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
      };
    }, [account, executor, trigger, close]);
    const compact = (selection.kind !== 'file' && !reading) || online === false;
    const props = { session, executor, workingDir, owner: user.userId, close };
    return <dialog ref={dialog} aria-label="开发版试用" onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      style={{ ...workflowDialogStyle, boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
        width: compact ? 'min(490px, 94vw)' : '96vw', height: compact ? 'fit-content' : '94dvh',
        maxWidth: '100vw', maxHeight: '96dvh',
        margin: 'auto', padding: 0, overflow: 'hidden', background: 'var(--theme-bg, #fff)', color: 'var(--theme-text, #273244)' }}>
      <header style={{ ...workflowHeaderStyle, padding: '9px 14px', flexWrap: 'nowrap' }}>
        <strong>开发版试用</strong>
        <span title={executor + ' · ' + workingDir} style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          color: 'var(--theme-text-muted)', fontSize: 12 }}>{workingDir.split(/[\\/]/).filter(Boolean).pop()}</span>
        <WorkflowButton icon="close" onClick={close}>退出试用</WorkflowButton>
      </header>
      {openDesktopTrial && selection.kind === 'menu' && !reading && online === true && <div
        style={{ ...workflowHeaderStyle, padding: '12px 16px', justifyContent: 'space-between' }}>
        <strong>在当前窗口切换，保留会话</strong>
        <WorkflowButton onClick={event => { close(); openDesktopTrial(trigger || event.currentTarget); }}>试用开发版</WorkflowButton>
      </div>}
      {online === false ? <div role="alert" style={{ padding: 20 }}>当前执行节点已离线，试用已停止。请在重连后重新打开。</div>
        : online && <TrialBoundary><Suspense fallback={<div role="status" style={{ padding: 20 }}>正在打开试用…</div>}>
          {selection.kind === 'file'
            ? <DevelopmentFileTrial {...props} path={selection.path} previousPath={selection.previousPath} />
            : openReview ? <div style={{ padding: '12px 16px', overflow: 'auto' }}>
              <WorkflowButton onClick={() => { close(); openReview({ session, executor, workingDir, trial: true }); }}>只读试用走查</WorkflowButton>
              <OtherTrialFile choose={choose} />
            </div>
            : <JavaReviewTrial {...props} onReadingChange={setReading}>
              {selection.kind === 'menu' && <OtherTrialFile choose={choose} />}
            </JavaReviewTrial>}
        </Suspense></TrialBoundary>}
    </dialog>;
  };
