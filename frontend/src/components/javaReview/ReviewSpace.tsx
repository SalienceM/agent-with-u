import React, { lazy, Suspense, useContext, useEffect, useState } from 'react';
import { api, getCurrentUserProfile, getSessionExecKey } from '../../api';
import { useWindowWriteBlocked } from '../../hooks/useWindowWriteBlocked';
import { AppModalVisibilityContext, WorkbenchInteractionContext } from '../AppModalPortal';
import { ReviewDirectoryHost, ReviewWorkspaceContext, reviewTarget, type ReviewSession, type ReviewTarget } from './ReviewWorkspaceContext';
import { reviewWorkbenchTab } from '../../utils/workbench';
import type { ReviewAttentionSink } from '../../utils/javaReviewAttention';

const JavaReview = lazy(() => import('./JavaReview'));
const JavaReviewTrial = lazy(() => import('./JavaReviewTrial'));
const hint: React.CSSProperties = { padding: '10px 12px', lineHeight: 1.6, color: 'var(--theme-text-muted)', fontSize: 12 };

interface LinksProps {
  sessions: ReviewSession[];
  active: string | null;
}

export const ReviewLinks: React.FC<LinksProps> = ({ sessions, active }) => {
  const open = useContext(ReviewWorkspaceContext);
  const owner = getCurrentUserProfile().userId;
  const available = sessions.filter(s => (!s.ownerId || s.ownerId === owner) && reviewTarget(s) && getSessionExecKey(s.id) === s.execKey);
  const current = available.find(s => s.id === active);
  return <>
    <div style={{ ...hint, padding: '2px 8px 5px', fontSize: 11, lineHeight: '15px' }}>
      <label>关联会话
        <select value={current?.id || ''} disabled={!open || !available.length} title={current?.workingDir}
          style={{ display: 'block', marginTop: 3, padding: '3px 4px', color: 'var(--theme-text)', background: 'var(--theme-bg)',
            border: '1px solid var(--theme-border)', borderRadius: 4, fontSize: 12, width: '100%', minWidth: 0, textOverflow: 'ellipsis' }}
          onChange={event => {
            const target = reviewTarget(available.find(s => s.id === event.target.value));
            if (target) open?.(target);
          }}>
          <option value="" disabled>{available.length ? '选择会话' : '暂无可关联的会话'}</option>
          {available.map(s => <option key={s.id} value={s.id} title={s.workingDir}>{s.title || s.id} · {s.execLabel || s.execKey}</option>)}
        </select>
      </label>
      {current ? <div style={{ marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' }}
        title={current.workingDir}><bdi>{current.workingDir}</bdi></div>
        : <p style={{ margin: '10px 0' }}>{available.length ? '选择会话，打开对应工程的走查。' : '请先打开一个有工程目录的会话。'}</p>}
    </div>
  </>;
};

interface Props {
  session: string;
  target?: ReviewTarget;
  active: boolean;
  owner: string;
  directoryHost: HTMLElement | null;
  onAttentionChange?: ReviewAttentionSink;
  close: () => void;
}

// 后台标签保留视图，但冷启动恢复的标签在首次选中前不读报告。账号或工作区改变时销毁旧实例。
export const ReviewSpace: React.FC<Props> = ({ session, target, active, owner, directoryHost, close, onAttentionChange }) => {
  const [visited, visit] = useState(active && !target?.trial);
  const openReview = useContext(ReviewWorkspaceContext);
  const [online, setOnline] = useState(false);
  const executor = target?.executor || '';
  const frozen = useWindowWriteBlocked(executor, session);
  const tab = reviewWorkbenchTab(session);
  useEffect(() => { if (active && !target?.trial) visit(true); }, [active, target?.trial]);
  useEffect(() => {
    if (executor && (visited || target?.trial)) return api.onExecutorConnectionStatus(executor, setOnline);
  }, [visited, executor, target?.trial]);
  return <section id={'workbench-panel-' + tab} role="tabpanel" aria-labelledby={'workbench-tab-' + tab}
    hidden={!active} style={{ display: active ? 'flex' : 'none', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
    {!target ? <div role="status" style={hint}>无法核对走查关联的工作区，请重新选择会话。</div>
      : <AppModalVisibilityContext.Provider value={active}>
        <WorkbenchInteractionContext.Provider value={frozen}>
          <ReviewDirectoryHost.Provider value={directoryHost}>
            <Suspense fallback={<div role="status" style={hint}>正在打开走查…</div>}>
              {frozen && <div role="status" style={hint}>窗口正在交接或会话属于其他窗口。</div>}
              <div {...(frozen ? { inert: '' } : {})} style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
                {visited && <AppModalVisibilityContext.Provider value={active && !target.trial}>
                  <div hidden={target.trial} style={{ display: target.trial ? 'none' : 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
                    <JavaReview {...target} online={online} onAttentionChange={onAttentionChange} />
                  </div>
                </AppModalVisibilityContext.Provider>}
                {target.trial && (online
                  ? <JavaReviewTrial {...target} owner={owner} close={close}>
                      <button style={{ ...hint, cursor: 'pointer', color: 'var(--theme-accent)', border: 0, background: 'transparent', paddingLeft: 0 }}
                        onClick={() => openReview?.({ session, executor, workingDir: target.workingDir })}>打开完整走查</button>
                    </JavaReviewTrial>
                  : <div role="status" style={hint}>执行节点离线。</div>)}
              </div>
            </Suspense>
          </ReviewDirectoryHost.Provider>
        </WorkbenchInteractionContext.Provider>
      </AppModalVisibilityContext.Provider>}
  </section>;
};
