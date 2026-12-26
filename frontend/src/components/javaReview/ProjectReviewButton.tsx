import React, { useContext, useEffect, useState } from 'react';
import { api, getCurrentUserProfile, getSessionExecKey, onCurrentUserChanged } from '../../api';
import { AppModalVisibilityContext, WorkbenchInteractionContext } from '../AppModalPortal';
import { WorkflowButton } from '../WorkflowControls';
import { ReviewWorkspaceContext, reviewTarget } from './ReviewWorkspaceContext';

const commit = (id?: string): id is string => !!id && /^[a-f\d]{40}([a-f\d]{24})?$/i.test(id);
interface Props {
  session: string; executor: string; head?: string; base?: string;
  origin: string; merge?: boolean; disabled: boolean; online?: boolean;
}

// 仅把项目记录中的完整提交填入选择器。使用入口会话的目录和权限，不借用来源或目标会话。
export const ProjectReviewButton: React.FC<Props> = ({ session, executor, head, base, origin, merge, disabled, online }) => {
  const openReview = useContext(ReviewWorkspaceContext);
  const visible = useContext(AppModalVisibilityContext), frozen = useContext(WorkbenchInteractionContext);
  const [owner, setOwner] = useState(getCurrentUserProfile().userId);
  const [connected, setConnected] = useState(false);
  const [, refresh] = useState(0);
  useEffect(() => onCurrentUserChanged(profile => setOwner(profile.userId)), []);
  useEffect(() => api.onSessionMetaChanged(session, () => refresh(n => n + 1)), [session]);
  useEffect(() => {
    if (online === undefined) return api.onExecutorConnectionStatus(executor, setConnected);
  }, [executor, online]);
  const directory = (): string => {
    const meta = api.peekSessionMeta(session);
    const target = reviewTarget(meta);
    if (!owner || owner !== getCurrentUserProfile().userId || target?.session !== session
      || getSessionExecKey(session) !== executor || target.executor !== executor
      || (meta.ownerId && meta.ownerId !== owner)) return '';
    return target.workingDir;
  };
  const workingDir = directory();
  const available = online ?? connected;
  const reason = !available ? '执行节点离线' : !workingDir ? '无法核对入口会话的工作区'
    : disabled || !commit(head) || (merge && !commit(base)) ? '请先核对分支的完整提交'
    : !openReview ? '此窗口无法打开走查空间' : '';
  return <WorkflowButton disabled={!!reason || frozen || !visible}
    title={reason || (merge ? '从共同祖先查看来源分支的已提交变化' : '查看所选分支当前提交的架构')}
    onClick={() => {
      if (reason || frozen || !visible || workingDir !== directory()) return;
      openReview?.({ session, executor, workingDir, initialBase: merge ? base : head, initialHead: head,
        initialMergeBase: !!merge, initialOrigin: origin });
    }}>Java 走查</WorkflowButton>;
};
