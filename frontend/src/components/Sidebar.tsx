import { useSessionVisibility } from '../hooks/useSessionVisibility';
import { canShowSession, showPrivateSessions } from '../utils/sessionVisibility';
import React, { useEffect, useState, useCallback, memo, useRef, useMemo, useLayoutEffect } from 'react';
import { api, getCurrentUserProfile, getHomeExecKey, isTauri, onExecStatus, onCurrentUserChanged } from '../api';
import { FileTreePanel } from './FileTreePanel';
import type { AttentionContext } from '../utils/attentionContext';
import { mergeAttention } from '../utils/mergeAttention';
import type { FileFocusRequest } from '../utils/fileFocus';
import { AppModalPortal } from './AppModalPortal';
import { ActivityBar } from './WorkbenchNavigation';
import { workbenchReviewId, type SidebarView, type WorkbenchTab } from '../utils/workbench';
import { ReviewLinks } from './javaReview/ReviewSpace';
import type { SessionViewMetadata, SessionViewMode } from '../utils/sessionWorkbench';
import { WorkbenchIcon } from './WorkbenchChrome';
import type { SessionDeletionResult } from '../utils/sessionDeletion';
import { groupCollapsed, saveGroupCollapsed, NAVIGATION_CHANGED } from '../utils/clientNavigation';
import type { FavoritePhase } from '../utils/sessionFavorites';

import { SkillBindingTree } from './SkillBindingTree';
import { InteractionBadge } from './UserInteractionsPanel';
import { backendTaskSlots, taskSessionTree, projectTaskSessions } from '../utils/taskSessionTree';
import { SessionBranchDialog } from './SessionBranchDialog';
import { SessionBranchStatusDialog } from './SessionBranchStatusDialog';
import { ProjectTransferDialog } from './ProjectTransferDialog';
import { SessionGitDialog } from './SessionGitDialog';

interface Session extends SessionViewMetadata {
  id: string;
  title: string;
  messageCount: number;
  updatedAt: number;
  workingDir: string;
  backendId: string;
  handoffSourceId?: string; handoffSelectedAt?: number; createdAt?: number; ownerId?: string;
  abilities?: { skills: string[]; prompts: string[]; constraints?: string; kitToolsMode?: 'auto' | 'on' | 'off'; workspaceToolsMode?: 'on' | 'off' };
  // ★ session 级执行节点归属（由 api.listSessions 合并时注入）
  execKey?: string;
  execLabel?: string;
  execMode?: 'local' | 'relay';
  execIsHome?: boolean;
  codexConnectionMode?: 'node' | 'ssh';
  codexRemoteHost?: string;
  codexThreadAttached?: boolean;
  sessionType?: 'normal' | 'loop';
  relationKind?: 'review' | 'task' | 'integration';
  parentSessionId?: string;
  workspaceId?: string;
  mergeLink?: import('../types/taskWorkspaces').MergeLink;
  loopExecutionMode?: 'loop' | 'aimein';
  pinned?: boolean;
  isArchived?: boolean;
  isTrashed?: boolean;
  trashRevision?: number;
  trashedAt?: number;
  archivedAt?: number;
  isPrivate?: boolean; privacyKnown?: boolean; privacyStatus?: FavoritePhase; privacyMessage?: string;
  favoriteStatus?: FavoritePhase;
  favoriteMessage?: string;
  sidebarColor?: string;
}

interface Backend {
  id: string;
  label: string;
  type: string;
}

const favoriteStatusLabel = (phase: FavoritePhase): string => ({
  pending: '待同步', unknown: '结果未知', conflict: '收藏冲突', unsupported: '仅本设备', blocked: '同步受阻',
})[phase];
const privacyStatusLabel = (phase: FavoritePhase): string => favoriteStatusLabel(phase).replace('收藏', '私密');

interface Props {
  view?: SidebarView;
  onViewChange?: (view: SidebarView) => void;
  onOpenExtension?: (tab: 'library' | 'market') => void;
  activeWorkbenchTab?: WorkbenchTab;
  reviewHost?: (node: HTMLDivElement | null) => void;
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onSwitchBackend?: (id: string) => void;
  onRequestViewMode?: (id: string, mode: SessionViewMode) => void;
  onNewSession: () => void;
  onDeleteSession?: (id: string) => void;
  onAcknowledgeSession?: (id: string) => void; // ★ 用户明确确认后才消除通知
  streamingSessions: Set<string>;
  completedSessions?: Set<string>;  // ★ 后台完成待查看的 session
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  isMobile?: boolean;
  width?: number;   // ★ 可拖拽的侧栏宽度(展开、非移动端时生效)
  // ★ 当前会话的工作目录 / 执行节点 —— 供「文件」视图（本地⇄远端目录树）使用
  activeWorkingDir?: string;
  activeSessionMetaId?: string;
  activeExecKey?: string;
  activeExecLabel?: string;
  activeExecMode?: 'local' | 'relay';
  activeBackendId?: string;
  activeCodexRemoteHost?: string;
  activeEngineMode?: boolean;
  sessionLimit?: number;
  experimentalProjectTransfers?: boolean;
  fileFocusRequest?: FileFocusRequest | null;
  onAttentionChange?: (context: AttentionContext | null) => void;
}

// ★ Wrap with React.memo to prevent unnecessary re-renders when parent updates
export const Sidebar: React.FC<Props> = memo(({ activeSessionId, onSelectSession, onSwitchBackend, onRequestViewMode, onNewSession, onDeleteSession, onAcknowledgeSession, streamingSessions, completedSessions = new Set(), collapsed, onToggleCollapse, isMobile, width, activeWorkingDir, activeSessionMetaId, activeExecKey, activeExecLabel, activeExecMode, activeBackendId, activeCodexRemoteHost, activeEngineMode, sessionLimit = 25, experimentalProjectTransfers = false, fileFocusRequest, onAttentionChange, view: controlledView, onViewChange, onOpenExtension, activeWorkbenchTab, reviewHost }) => {
  const [sessions, setSessions] = useState<Session[]>([]);
  const revealPrivate = useSessionVisibility();
  const shownSessions = useMemo(() => sessions.filter(row => canShowSession(row, revealPrivate)), [sessions, revealPrivate]);
  const allowed = (row: Session | null) => !!row && canShowSession(sessions.find(s => s.id === row.id && s.execKey === row.execKey), revealPrivate);
  const [privacyError, setPrivacyError] = useState('');
  const refreshGenerationRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ★ 侧栏视图：会话列表 / 文件目录树（本地 ⇄ 远端），左侧小按钮切换
  const [localView, setLocalView] = useState<SidebarView>('sessions');
  const view = controlledView ?? localView;
  const setView = useCallback((next: SidebarView) => { setLocalView(next); onViewChange?.(next); }, [onViewChange]);
  const [backends, setBackends] = useState<Backend[]>([]);
  const [sessionContextMenu, setSessionContextMenu] = useState<{
    session: Session;
    x: number;
    y: number;
    anchor?: HTMLElement;
  } | null>(null);
  const [sessionToDelete, setSessionToDelete] = useState<Session | null>(null);
  const [branchDialog, setBranchDialog] = useState<{ session: Session; action: 'create' | 'manage' | 'merge'; anchor?: HTMLElement } | null>(null);
  const [branchStatus, setBranchStatus] = useState<{ session: Session; anchor?: HTMLElement } | null>(null);
  const [projectTransfer, setProjectTransfer] = useState<{ session: Session; mode: 'project' | 'return'; anchor?: HTMLElement } | null>(null);
  useEffect(() => { if (!experimentalProjectTransfers) setProjectTransfer(null); }, [experimentalProjectTransfers]);
  const [gitDialog, setGitDialog] = useState<{ session: Session; anchor?: HTMLElement } | null>(null);
  const branchParents = useMemo(() => new Set(sessions.filter(session => session.relationKind === 'task' && session.parentSessionId)
    .map(session => `${session.execKey || 'local'}:${session.parentSessionId}`)), [sessions]);
  const contextHasBranches = !!sessionContextMenu && branchParents.has(`${sessionContextMenu.session.execKey || 'local'}:${sessionContextMenu.session.id}`);
  const canCheckBranchStatus = !!sessionContextMenu?.session.workingDir && !sessionContextMenu.session.parentSessionId;
  const [sessionToDestroy, setSessionToDestroy] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteResult, setDeleteResult] = useState<SessionDeletionResult | null>(null);
  const [destroyResult, setDestroyResult] = useState<SessionDeletionResult | null>(null);
  const [favoriteError, setFavoriteError] = useState('');
  const managementEpoch = useRef(0);
  const completedDeletions = useRef(new Set<string>());
  const deletionBusy = useRef(false);
  const [sessionToConvert, setSessionToConvert] = useState<Session | null>(null);
  const [conversionGoal, setConversionGoal] = useState('');
  const [conversionWorkflow, setConversionWorkflow] = useState('');
  const [conversionChoices, setConversionChoices] = useState<import('../types/loopEnvironment').WorkflowReference[]>([]);
  useEffect(() => {
    let active = true;
    setConversionWorkflow(''); setConversionChoices([]);
    if (sessionToConvert) void api.loopExecutionEnvironmentGet(sessionToConvert.id).then(result => {
      if (active && result.sessionId === sessionToConvert.id) setConversionChoices(result.choices || []);
    }).catch(() => { /* 依赖目录不可用时仍允许通用转换，不猜测选择。 */ });
    return () => { active = false; };
  }, [sessionToConvert]);
  const [conversionError, setConversionError] = useState('');
  const [converting, setConverting] = useState(false);
  const [destroyConfirmValue, setDestroyConfirmValue] = useState('');
  const [destroyError, setDestroyError] = useState('');
  const [destroying, setDestroying] = useState(false);
  const [abilityPickerSession, setAbilityPickerSession] = useState<Session | null>(null);
  const [availablePrompts, setAvailablePrompts] = useState<any[]>([]);
  const [availableSkills, setAvailableSkills] = useState<any[]>([]);
  const [abilityLoading, setAbilityLoading] = useState(false);
  const [abilityReady, setAbilityReady] = useState(false);
  const [abilityError, setAbilityError] = useState('');
  const [abilitySaving, setAbilitySaving] = useState(false);
  const abilityGeneration = useRef(0);
  const abilitySaveBusy = useRef(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [appearancePickerSession, setAppearancePickerSession] = useState<Session | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // ★ 执行节点分组折叠；每组显示数量由应用配置控制。
  const [, refreshNavigation] = useState(0);
  useEffect(() => {
    const changed = () => refreshNavigation(value => value + 1);
    window.addEventListener(NAVIGATION_CHANGED, changed); window.addEventListener('storage', changed);
    const off = onCurrentUserChanged(changed);
    return () => { off(); window.removeEventListener(NAVIGATION_CHANGED, changed); window.removeEventListener('storage', changed); };
  }, []);

  // 聊天气泡请求定位文件时，侧栏自动切到文件视图。Session 尚未切换完成
  // 时先保留请求；activeSessionId 更新后该 effect 会再次命中。
  useEffect(() => {
    if (!fileFocusRequest || fileFocusRequest.sessionId !== activeSessionId) return;
    setView('files');
  }, [fileFocusRequest, activeSessionId, setView]);

  // ★ Memoize refresh function to avoid re-creating it on every render
  const refresh = useCallback(async () => {
    const generation = ++refreshGenerationRef.current;
    try {
      const sessionList = await api.listSessions();
      if (generation !== refreshGenerationRef.current) return;
      sessionList.sort(sortSessionsByPriority);
      setSessions(sessionList);
    } catch (error) {
      console.warn('[Sidebar] failed to refresh sessions', error);
    }
  }, []);

  const scheduleRefresh = useCallback((delay = 80) => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      refresh();
    }, delay);
  }, [refresh]);
  useEffect(() => api.onProjectMergeUpdated(() => scheduleRefresh()), [scheduleRefresh]);

  // ★ 能力绑定
  const loadAbilityPicker = useCallback(async (session: Session) => {
    const generation = ++abilityGeneration.current;
    setAbilityLoading(true);
    setAbilityReady(false);
    setAbilityError('');
    setAvailableSkills([]);
    setAvailablePrompts([]);
    try {
      const execKey = session.execKey || getHomeExecKey();
      const [latestSession, sk, pr] = await Promise.all([
        api.loadSessionMeta(session.id),
        api.listSkills(session.workingDir || '', execKey),
        api.listPrompts(execKey),
      ]);
      if (generation !== abilityGeneration.current) return;
      if (!latestSession) throw new Error('无法读取会话信息，请检查节点连接后重试');
      setAbilityPickerSession({ ...session, ...latestSession, execKey });
      setConstraintsValue(latestSession.abilities?.constraints || '');
      setAvailableSkills(sk);
      setAvailablePrompts(pr);
      setAbilityReady(true);
    } catch (error) {
      if (generation === abilityGeneration.current) setAbilityError(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation === abilityGeneration.current) setAbilityLoading(false);
    }
  }, []);

  const closeAbilityPicker = useCallback(() => {
    ++abilityGeneration.current;
    setAbilityPickerSession(null);
    setPreviewContent(null);
    setItemToDelete(null);
  }, []);

  useEffect(() => () => { ++abilityGeneration.current; }, []);
  useEffect(() => onCurrentUserChanged((_profile, changed) => {
    if (changed) closeAbilityPicker();
  }), [closeAbilityPicker]);

  const openAbilityPicker = useCallback((session: Session, e: React.MouseEvent) => {
    e.stopPropagation();
    setAbilityPickerSession(session);
    setPreviewContent(null);
    setItemToDelete(null);
    void loadAbilityPicker(session);
  }, [loadAbilityPicker]);

  const saveAbilities = useCallback(async (abilities: NonNullable<Session['abilities']>, close = false) => {
    if (!abilityPickerSession || !abilityReady || abilitySaveBusy.current) return;
    const session = abilityPickerSession;
    const generation = abilityGeneration.current;
    abilitySaveBusy.current = true;
    setAbilitySaving(true);
    setAbilityError('');
    try {
      const result = await api.updateSessionAbilities(session.id, abilities, session.execKey || getHomeExecKey());
      if (result.status !== 'ok') throw new Error(result.message || '能力绑定保存失败');
      if (generation !== abilityGeneration.current) return;
      setSessions(prev => prev.map(item => item.id === session.id ? { ...item, abilities } : item));
      setAbilityPickerSession({ ...session, abilities });
      if (close) closeAbilityPicker();
    } catch (error) {
      if (generation === abilityGeneration.current) setAbilityError(error instanceof Error ? error.message : String(error));
    } finally {
      abilitySaveBusy.current = false;
      setAbilitySaving(false);
    }
  }, [abilityPickerSession, abilityReady, closeAbilityPicker]);

  // ★ 删除技能/提示确认
  const [itemToDelete, setItemToDelete] = useState<{ type: 'skills' | 'prompts', name: string } | null>(null);

  const confirmDeleteItem = useCallback(async () => {
    if (!itemToDelete || !abilityPickerSession) return;
    const { type, name } = itemToDelete;
    const current = abilityPickerSession.abilities || { skills: [], prompts: [] };
    const list = [...(current[type] || [])];
    const idx = list.indexOf(name);
    if (idx >= 0) {
      list.splice(idx, 1);
      const newAbilities = { ...current, [type]: list };
      await saveAbilities(newAbilities);
    }
    setItemToDelete(null);
  }, [itemToDelete, abilityPickerSession, saveAbilities]);

  // ★ 预览内容状态
  const [previewContent, setPreviewContent] = useState<string | null>(null);

  // ★ 临时约束本地 state，避免每次 onChange 触发异步 API 导致 IME 组合被打断
  const [constraintsValue, setConstraintsValue] = useState('');

  // 打开 picker 时同步 constraints 到本地 state
  useEffect(() => {
    if (abilityPickerSession) {
      setConstraintsValue((abilityPickerSession.abilities as any)?.constraints || '');
    }
  }, [abilityPickerSession?.id]);

  // ★ 显示 Skill 预览
  const show_preview_skill = useCallback(async (skill: any) => {
    setPreviewContent(skill.content || '');
  }, []);

  // ★ 显示 Prompt 预览
  const show_preview_prompt = useCallback(async (prompt: any) => {
    setPreviewContent(prompt.content || '');
  }, []);

  const toggleAbility = useCallback(async (type: 'skills' | 'prompts', name: string) => {
    if (!abilityPickerSession) return;
    const current = abilityPickerSession.abilities || { skills: [], prompts: [] };
    const list = [...(current[type] || [])];
    const idx = list.indexOf(name);
    if (idx >= 0) list.splice(idx, 1); else list.push(name);
    const newAbilities = { ...current, [type]: list };
    await saveAbilities(newAbilities);
  }, [abilityPickerSession, saveAbilities]);

  useEffect(() => {
    api.getBackends().then(setBackends);
    refresh();
  }, [refresh]);

  const renamingRef = useRef(false);  // 防止 Enter+blur 双触发
  const pickerRef = useRef<HTMLDivElement>(null);
  const sessionContextMenuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!sessionContextMenu || !sessionContextMenuRef.current) return;
    const margin = 8;
    const bounds = sessionContextMenuRef.current.getBoundingClientRect();
    const nextX = Math.max(margin, Math.min(sessionContextMenu.x, window.innerWidth - bounds.width - margin));
    const nextY = Math.max(margin, Math.min(sessionContextMenu.y, window.innerHeight - bounds.height - margin));
    if (nextX !== sessionContextMenu.x || nextY !== sessionContextMenu.y) {
      setSessionContextMenu((current) => current ? { ...current, x: nextX, y: nextY } : null);
    }
  }, [sessionContextMenu]);

  useEffect(() => {
    if (!sessionContextMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (sessionContextMenuRef.current?.contains(event.target as Node)) return;
      setSessionContextMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSessionContextMenu(null);
    };
    const handleViewportChange = () => setSessionContextMenu(null);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [sessionContextMenu]);

  const handleRenameStart = useCallback((s: Session, e: React.MouseEvent) => {
    e.stopPropagation();
    renamingRef.current = false;
    setRenamingSessionId(s.id);
    setRenameValue(s.title);
    setTimeout(() => { renameInputRef.current?.select(); }, 0);
  }, []);

  const handleRenameConfirm = useCallback(async () => {
    if (!renamingSessionId || renamingRef.current) return;
    renamingRef.current = true;
    const title = renameValue.trim();
    setRenamingSessionId(null);
    if (!title) return;
    await api.renameSession(renamingSessionId, title);
    refresh();
    renamingRef.current = false;
  }, [renamingSessionId, renameValue, refresh]);

  const handleRenameKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); handleRenameConfirm(); }
    if (e.key === 'Escape') setRenamingSessionId(null);
    e.stopPropagation();
  }, [handleRenameConfirm]);

  const handleDeleteClick = useCallback((session: Session, e: React.MouseEvent) => {
    e.stopPropagation();
    // ★ Check if session is streaming
    if (streamingSessions.has(session.id)) {
      alert(`会话 "${session.title}" 正在进行中，无法删除。请等待完成或停止后再试。`);
      return;
    }
    setDeleteResult(null);
    setSessionToDelete(session);
  }, [streamingSessions]);

  const handleDestroyClick = useCallback((session: Session, e: React.MouseEvent) => {
    e.stopPropagation();
    if (streamingSessions.has(session.id)) {
      alert(`会话 "${session.title}" 正在运行，请先停止后再销毁。`);
      return;
    }
    setDestroyConfirmValue('');
    setDestroyError('');
    setDestroyResult(null);
    setSessionToDestroy(session);
  }, [streamingSessions]);

  const completeDeletion = useCallback((id: string, execKey?: string) => {
    const key = JSON.stringify([execKey, id]);
    if (completedDeletions.current.has(key)) return;
    completedDeletions.current.add(key);
    if (completedDeletions.current.size > 512) completedDeletions.current.delete(completedDeletions.current.values().next().value!);
    ++refreshGenerationRef.current;
    setSessions(prev => prev.filter(item => item.id !== id || item.execKey !== execKey));
    setSessionToDelete(current => current?.id === id && current.execKey === execKey ? null : current);
    onDeleteSession?.(id);
  }, [onDeleteSession]);

  const confirmDelete = useCallback(async () => {
    if (!sessionToDelete || deletionBusy.current || deleteResult?.status === 'unknown') return;
    const target = sessionToDelete, epoch = managementEpoch.current;
    deletionBusy.current = true; setDeleting(true); setDeleteResult(null);
    try {
      const result = await api.deleteSession(target.id, target.execKey, target.trashRevision || 0);
      if (epoch !== managementEpoch.current) return;
      if (result.status === 'succeeded') { setSessionToDelete(null); scheduleRefresh(0); }
      else setDeleteResult(result);
    } finally {
      if (epoch === managementEpoch.current) { deletionBusy.current = false; setDeleting(false); }
    }
  }, [sessionToDelete, deleteResult, scheduleRefresh]);

  const confirmDestroy = useCallback(async () => {
    if (!sessionToDestroy || destroyConfirmValue !== '销毁' || deletionBusy.current || destroyResult?.status === 'unknown') return;
    const epoch = managementEpoch.current;
    deletionBusy.current = true;
    setDestroying(true);
    setDestroyError('');
    const targetId = sessionToDestroy.id;
    try {
      const result = await api.destroySession(targetId, 'DESTROY', sessionToDestroy.execKey);
      if (epoch !== managementEpoch.current) return;
      setDestroyResult(result);
      if (result.status !== 'succeeded') {
        setDestroyError(result.message || '销毁失败');
        return;
      }
      setSessionToDestroy(null);
      setDestroyConfirmValue('');
      completeDeletion(targetId, sessionToDestroy.execKey);
    } finally {
      if (epoch === managementEpoch.current) { deletionBusy.current = false; setDestroying(false); }
    }
  }, [sessionToDestroy, destroyConfirmValue, destroyResult, completeDeletion]);

  const checkDeletion = useCallback(async (target: Session, destroy = false) => {
    if (deletionBusy.current) return;
    const epoch = managementEpoch.current;
    deletionBusy.current = true;
    destroy ? setDestroying(true) : setDeleting(true);
    try {
      const result = await api.checkSessionDeletion(target.id, target.execKey || '', destroy);
      if (epoch !== managementEpoch.current) return;
      if (destroy) { setDestroyError(result.message); setDestroyResult({ ...result, status: 'unknown' }); }
      else if (result.status === 'succeeded') { setSessionToDelete(null); scheduleRefresh(0); }
      else setDeleteResult(result);
    } finally {
      if (epoch === managementEpoch.current) { deletionBusy.current = false; setDeleting(false); setDestroying(false); }
    }
  }, [scheduleRefresh]);

  useEffect(() => onCurrentUserChanged((_profile, changed) => {
    if (!changed) return;
    ++managementEpoch.current; ++refreshGenerationRef.current;
    setSessions([]); setBackends([]); setSearchQuery(''); setPrivacyError('');
    setSessionToConvert(null); setBranchStatus(null); setProjectTransfer(null); setAppearancePickerSession(null);
    setRenamingSessionId(null);
    completedDeletions.current.clear(); deletionBusy.current = false;
    setSessionToDelete(null); setSessionToDestroy(null); setSessionContextMenu(null);
    setBranchDialog(null);
    setGitDialog(null);
    setExpandedSessionFamilies(new Set());
    setDeleteResult(null); setDestroyResult(null); setDeleting(false); setDestroying(false); setFavoriteError('');
    scheduleRefresh(0);
  }), [scheduleRefresh]);

  // ★ 本窗口新建会话时直接插入。createSession 返回的是完整且带节点归属的
  // 最新对象，不再立即整表重拉，避免旧索引把它短暂刷掉。
  useEffect(() => {
    const handleSessionCreated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.id) {
        // 使已经在途的旧列表结果失效。
        refreshGenerationRef.current += 1;
        // 立即插入新 session 到列表顶部，避免等待 API 往返
        setSessions(prev => {
          const index = prev.findIndex(s => s.id === detail.id);
          const next = [...prev];
          if (index >= 0) next[index] = { ...next[index], ...detail };
          else next.push(detail);
          next.sort(sortSessionsByPriority);
          return next;
        });
      }
    };
    window.addEventListener('session-created', handleSessionCreated);
    return () => window.removeEventListener('session-created', handleSessionCreated);
  }, []);

  // ★ 约束输入框聚焦 ref
  const constraintsRef = useRef<HTMLTextAreaElement>(null);
  const [showConstraintsInput, setShowConstraintsInput] = useState(false);

  // ★ Expose refresh to parent via custom event or ref if needed
  // For now, refresh when window gains focus (user might have created session elsewhere)
  useEffect(() => {
    const handleFocus = () => refresh();
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [refresh]);

  // 会话摘要是服务端的权威增量，直接 upsert，不再用随后的旧列表覆盖它。
  // 只有旧版/异常事件没有 summary 时才补一次列表刷新。
  useEffect(() => {
    const unsubscribeSession = api.onSessionUpdated((data: any) => {
      const sessionId = data?.sessionId;
      if (data?.type === 'privacy_storage_error') { setPrivacyError(data.message); return; }
      if (data?.type === 'favorite_storage_error') { setFavoriteError(data.message); return; }
      // 增量事件比任何更早发起的列表请求都新，旧请求完成后不得覆盖它。
      if (!['favorite_changed', 'privacy_changed'].includes(data?.type)) refreshGenerationRef.current += 1;
      let needsRefresh = false;
      if (data?.type === 'session_deleted' && sessionId) {
        completeDeletion(sessionId, data.execKey);
      } else if (['favorite_changed', 'privacy_changed'].includes(data?.type)) {
        setSessions(prev => prev.map(session => {
          const summary = data.summaries?.find((item: Session) => item.id === session.id && item.execKey === session.execKey);
          return summary ? { ...session, ...summary } : session;
        }).sort(sortSessionsByPriority));
      } else if (data?.summary?.id) {
        setSessions((prev) => {
          const index = prev.findIndex((session) => session.id === data.summary.id);
          const next = [...prev];
          if (index >= 0) next[index] = { ...next[index], ...data.summary };
          else next.push(data.summary);
          next.sort(sortSessionsByPriority);
          return next;
        });
      } else if (data?.type === 'session_renamed' && sessionId) {
        setSessions((prev) => prev.map((session) => (
          session.id === sessionId ? { ...session, title: data.title || session.title } : session
        )));
      } else {
        needsRefresh = true;
      }
      if (needsRefresh) scheduleRefresh(120);
    });
    const unsubscribeExec = onExecStatus(() => scheduleRefresh(0));
    return () => {
      unsubscribeSession();
      unsubscribeExec();
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    };
  }, [scheduleRefresh, completeDeletion]);

  useEffect(() => {
    setSessionContextMenu(current => {
      if (!current) return current;
      const latest = sessions.find(item => item.id === current.session.id && item.execKey === current.session.execKey);
      return latest ? { ...current, session: latest } : null;
    });
  }, [sessions]);

  const getBackendShortLabel = useCallback((backendId: string) => {
    const backend = backends.find((b) => b.id === backendId);
    if (!backend) return backendId;
    const label = backend.label;
    if (label.includes('Sonnet')) return 'Sonnet';
    if (label.includes('Opus')) return 'Opus';
    if (label.includes('Haiku')) return 'Haiku';
    if (label.includes('GPT')) return 'GPT';
    return label.split(' ')[0];
  }, [backends]);

  const updateAppearance = useCallback(async (
    session: Session,
    patch: { pinned?: boolean; sidebarColor?: string },
  ) => {
    if (typeof patch.pinned === 'boolean') {
      const epoch = managementEpoch.current;
      setFavoriteError('');
      try { await api.setSessionFavorite(session.id, patch.pinned, session.execKey); }
      catch (error) { if (epoch === managementEpoch.current) setFavoriteError(`收藏未能保存：${error instanceof Error ? error.message : '本设备存储不可用'}`); }
      return;
    }
    const epoch = managementEpoch.current;
    const previous = { sidebarColor: session.sidebarColor || '' };
    const applyLocal = (value: { pinned?: boolean; sidebarColor?: string }) => {
      setSessions((current) => current.map((item) => (
        item.id === session.id && item.execKey === session.execKey ? { ...item, ...value } : item
      )).sort(sortSessionsByPriority));
    };
    applyLocal(patch);
    const result = await api.updateSessionAppearance(session.id, patch);
    if (epoch !== managementEpoch.current) return;
    if (result.status !== 'ok') {
      applyLocal(previous);
      alert(result.message || '会话外观保存失败');
    }
  }, []);

  const resolveFavorite = useCallback(async (session: Session, choice: 'local' | 'remote' | 'retry') => {
    const epoch = managementEpoch.current;
    setFavoriteError('');
    try { await api.resolveSessionFavorite(session.id, choice, session.execKey); }
    catch (error) { if (epoch === managementEpoch.current) setFavoriteError(error instanceof Error ? error.message : '收藏核对失败'); }
  }, []);

  const openLoopConversion = useCallback((session: Session) => {
    setSessionToConvert(session);
    setConversionGoal('');
    setConversionError('');
    setConverting(false);
  }, []);

  const confirmLoopConversion = useCallback(async () => {
    if (!sessionToConvert || converting) return;
    const goal = conversionGoal.trim();
    if (!goal) {
      setConversionError('请先填写 LOOP 的全局目标');
      return;
    }
    setConverting(true);
    setConversionError('');
    try {
      const choice = conversionChoices.find(item => item.command === conversionWorkflow);
      const result = await api.convertSessionToLoop(sessionToConvert.id, goal, choice?.command, choice?.digest);
      if (result.status !== 'ok') {
        setConversionError(result.message || '转换失败');
        return;
      }
      const convertedId = sessionToConvert.id;
      setSessionToConvert(null);
      setConversionGoal('');
      await refresh();
      onSelectSession(convertedId);
    } catch (error: any) {
      setConversionError(error?.message || '转换失败');
    } finally {
      setConverting(false);
    }
  }, [conversionGoal, conversionChoices, conversionWorkflow, converting, onSelectSession, refresh, sessionToConvert]);

  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
  const slots = useMemo(() => backendTaskSlots(shownSessions, activeSessionId, activeExecKey), [shownSessions, activeSessionId, activeExecKey]);
  const [expandedSessionFamilies, setExpandedSessionFamilies] = useState<Set<string>>(new Set());
  // 子项是普通 Session，默认收在主项下；从标签页等入口切入子项时展开所属主项。
  const activeFamilyKey = useMemo(() => {
    const family = taskSessionTree(slots.rows, new Set(), true).find(row => row.depth === 0 && row.children.some(child =>
      slots.selected.get(child)?.id === activeSessionId && (!activeExecKey || (child.execKey || 'local') === activeExecKey)));
    return family ? `${family.item.execKey || 'local'}:${family.item.id}` : '';
  }, [slots, activeSessionId, activeExecKey]);
  useEffect(() => {
    if (activeFamilyKey) setExpandedSessionFamilies(old => old.has(activeFamilyKey) ? old : new Set(old).add(activeFamilyKey));
  }, [activeFamilyKey, activeSessionId]);
  const visibleSessions = useMemo(() => {
    const filtered = normalizedSearch
      ? slots.rows.filter(anchor => slots.members.get(anchor)!.some((session) => [
          session.title,
          session.workingDir,
          session.backendId,
          session.execLabel,
          session.sessionType,
        ].some((value) => String(value || '').toLocaleLowerCase().includes(normalizedSearch))))
      : [...slots.rows.filter(row => row.isTrashed), ...projectTaskSessions(slots.rows.filter(row => !row.isTrashed), false, `${activeExecKey || 'local'}:${activeSessionId}`).filter(session => session.relationKind !== 'review' || session.pinned || session.id === activeSessionId)];
    if (normalizedSearch) {
      const seen = new Set(filtered.map(row => `${row.execKey || 'local'}:${row.id}`));
      for (let i = 0; i < filtered.length; i++) {
        const child = filtered[i];
        if (!['task', 'integration'].includes(child.relationKind || '') || !child.parentSessionId) continue;
        const parent = shownSessions.find(row => row.id === child.parentSessionId && (row.execKey || 'local') === (child.execKey || 'local'));
        if (parent && !seen.has(`${parent.execKey || 'local'}:${parent.id}`)) {
          seen.add(`${parent.execKey || 'local'}:${parent.id}`); filtered.push(parent);
        }
      }
    }
    return [...filtered].sort(sortSessionsByPriority);
  }, [slots, shownSessions, normalizedSearch, activeSessionId, activeExecKey]);
  const collapsedSessionFamilies = useMemo(() => new Set(visibleSessions
    .map(row => `${row.execKey || 'local'}:${row.id}`).filter(key => !expandedSessionFamilies.has(key))), [visibleSessions, expandedSessionFamilies]);

  const pendingCount = shownSessions.filter(row => completedSessions.has(row.id)).length;

  // ★ 按执行节点分组：每个节点按配置展示最近 N 条；收藏和搜索不受此限制。
  const maxPerNode = Math.max(5, Math.min(500, Math.trunc(Number(sessionLimit) || 25)));
  const groups = useMemo(() => {
    const map = new Map<string, {
      key: string;
      label: string;
      isLocal: boolean;
      isDefault: boolean;
      sessions: Session[];
    }>();
    const trashedSessions = visibleSessions.filter(row => row.isTrashed).sort((a, b) => (b.trashedAt || b.updatedAt) - (a.trashedAt || a.updatedAt));
    if (trashedSessions.length) map.set('__trash__', { key: '__trash__', label: '回收站', isLocal: false, isDefault: false, sessions: trashedSessions });
    const archivedSessions = visibleSessions.filter(row => row.isArchived && !row.isTrashed).sort((a, b) => (b.archivedAt || b.updatedAt) - (a.archivedAt || a.updatedAt));
    if (archivedSessions.length) map.set('__archived__', { key: '__archived__', label: '归档', isLocal: false, isDefault: false, sessions: archivedSessions });
    const privateSessions = visibleSessions.filter(row => row.isPrivate && !row.isArchived && !row.isTrashed);
    if (privateSessions.length) map.set('__private__', { key: '__private__', label: '私密', isLocal: false, isDefault: false, sessions: privateSessions });
    const families = taskSessionTree(visibleSessions.filter(row => !row.isPrivate && !row.isArchived && !row.isTrashed), new Set(), true).filter(row => row.depth === 0);
    const slotPinned = (row: Session) => slots.members.get(row)?.some(member => member.pinned);
    const isFavorite = (row: typeof families[number]) => slotPinned(row.item) || row.children.some(slotPinned);
    const pinnedSessions = families.filter(isFavorite).flatMap(row => [row.item, ...row.children]);
    if (pinnedSessions.length) {
      map.set('__pinned__', {
        key: '__pinned__', label: '收藏', isLocal: false, isDefault: false, sessions: pinnedSessions,
      });
    }
    const familyCounts = new Map<string, number>();
    for (const family of families) {
      if (isFavorite(family)) continue;
      const s = family.item;
      const key = s.execKey || 'local';
      const isLocal = s.execMode === 'local' || key === 'local';
      const label = isLocal ? '本机' : (s.execLabel || key);
      // “默认节点”只是新建 Session 的默认落点，绝不等于物理本机。
      const isDefault = s.execIsHome !== false;
      if (!map.has(key)) {
        map.set(key, { key, label, isLocal, isDefault, sessions: [] });
      }
      const grp = map.get(key)!;
      grp.isDefault = grp.isDefault || isDefault;
      const count = familyCounts.get(key) || 0;
      if (normalizedSearch || count < maxPerNode) {
        grp.sessions.push(s, ...family.children);
        familyCounts.set(key, count + 1);
      }
    }
    // 物理本机在前，其次是默认远端节点，再按节点名排序。
    const arr = Array.from(map.values());
    arr.sort((a, b) => {
      if (a.key === '__trash__') return 1;
      if (b.key === '__trash__') return -1;
      if (a.key === '__archived__') return 1;
      if (b.key === '__archived__') return -1;
      if (a.key === '__pinned__') return -1;
      if (b.key === '__pinned__') return 1;
      if (a.key === '__private__') return -1;
      if (b.key === '__private__') return 1;
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return arr;
  }, [visibleSessions, normalizedSearch, maxPerNode, slots]);

  const toggleGroup = useCallback((key: string) => {
    const profile = getCurrentUserProfile();
    saveGroupCollapsed(profile, key, !groupCollapsed(profile, key));
  }, []);

  // ★ 移动端折叠：完全隐藏，由顶栏的 ☰ 按钮负责唤出抽屉
  if (collapsed && isMobile) {
    return null;
  }

  // 只收起目录，保持同一个挂载点，避免走查退回到主区并挤动两栏代码。
  const directoryHost = !isMobile && <div key="review-directory" ref={reviewHost} hidden={collapsed || view !== 'reviews'}
    style={{ display: !collapsed && view === 'reviews' ? 'flex' : 'none', flex: 1, overflow: 'hidden', minHeight: 0, minWidth: 0 }} />;

  // ★ 折叠状态：只显示窄条 + 展开按钮，有未确认通知时显示角标
  if (collapsed) {
    return (
      <div className="awu-sidebar" style={collapsedSidebarStyle}>
        <ActivityBar view={view} collapsed pendingCount={pendingCount} onSelect={next => { setView(next); onToggleCollapse?.(); }} />
        {directoryHost}
      </div>
    );
  }

  return (
    <div className="awu-sidebar" style={isMobile ? mobileSidebarStyle : { ...sidebarStyle, width: width ?? 260 }}>
      <ActivityBar view={view} pendingCount={pendingCount} onSelect={setView} />
      <style>{`
        @keyframes awuSidebarRunningPulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(1.25); }
        }
        @keyframes badgePulse {
          0%, 100% { transform: scale(1);    opacity: 1; }
          50%       { transform: scale(1.15); opacity: 0.82; }
        }
        @keyframes dialogSlideIn {
          from { opacity: 0; transform: translateY(8px) scale(.985); }
          to   { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes awuSidebarStreamBorderFlow {
          from { transform: translateY(-66%); }
          to   { transform: translateY(66%); }
        }
        .session-streaming-item {
          border-left: 3px solid transparent !important;
          background-clip: padding-box;
          position: relative;
          overflow: hidden;
        }
        .session-streaming-item::before {
          content: '';
          position: absolute;
          left: 0; top: -100%; bottom: -100%;
          width: 3px;
          border-radius: 3px 0 0 3px;
          background: linear-gradient(180deg, transparent, #22c55e 30%, #7aa2f7 70%, transparent);
          will-change: transform;
          animation: awuSidebarStreamBorderFlow 1.6s linear infinite;
        }
        .session-notify-badge {
          position: absolute;
          top: -5px;
          right: -5px;
          min-width: 16px;
          height: 16px;
          border-radius: var(--ui-radius-sm, 2px);
          background: #ef4444;
          color: #fff;
          font-size: 9px;
          font-weight: 700;
          line-height: 16px;
          text-align: center;
          padding: 0 4px;
          cursor: pointer;
          animation: badgePulse 1.8s ease-in-out infinite;
          border: 1.5px solid var(--theme-bg, #1a1a2e);
          z-index: 10;
          transition: background 0.15s, transform 0.1s;
          user-select: none;
        }
        .awu-session-context-menu {
          position: fixed;
          width: 224px;
          max-height: calc(100vh - 16px);
          padding: 6px;
          overflow-y: auto;
          border: 1px solid var(--theme-border, rgba(127,127,127,.24));
          border-radius: var(--ui-radius-lg, 3px);
          background: var(--theme-popover-bg, var(--theme-bg-secondary, #fff));
          opacity: 1;
          backdrop-filter: none;
          box-shadow: 0 18px 48px rgba(0,0,0,.45), 0 0 0 1px rgba(255,255,255,.035);
          z-index: 10060;
          isolation: isolate;
          user-select: none;
          animation: awuSessionContextIn .12s ease-out;
        }
        @keyframes awuSessionContextIn {
          from { opacity: 0; transform: translateY(-3px) scale(.985); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }
        .awu-session-context-title {
          padding: 6px 9px 7px;
          overflow: hidden;
          color: var(--theme-text-muted, #656d76);
          font-size: 10px;
          line-height: 1.35;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .awu-session-context-item {
          width: 100%;
          min-height: 32px;
          padding: 6px 9px;
          display: flex;
          align-items: center;
          gap: 9px;
          border: 0;
          border-radius: var(--ui-radius-sm, 2px);
          background: transparent;
          color: var(--theme-text, #1f2328);
          cursor: pointer;
          font: 12px/1.35 inherit;
          text-align: left;
        }
        .awu-session-context-item:hover:not(:disabled),
        .awu-session-context-item:focus-visible:not(:disabled) {
          outline: none;
          background: var(--theme-accent-bg, rgba(122,162,247,.14));
          color: var(--theme-accent, #7aa2f7);
        }
        .awu-session-context-item:disabled {
          opacity: .42;
          cursor: not-allowed;
        }
        .awu-session-context-icon {
          width: 17px;
          flex: 0 0 17px;
          color: var(--theme-text-muted, #656d76);
          font-size: 14px;
          text-align: center;
        }
        .awu-session-context-item-danger {
          color: var(--theme-error, #ef4444);
        }
        .awu-session-context-separator {
          height: 1px;
          margin: 5px 4px;
          background: var(--theme-border, rgba(127,127,127,.2));
        }
        .session-notify-badge:hover {
          background: #dc2626;
          transform: scale(1.2) !important;
          animation: none;
        }
        .session-notify-badge-wrap {
          position: absolute;
          top: 0; right: 0; bottom: 0; left: 0;
          pointer-events: none;
        }
        .awu-session-group-toggle {
          position: relative;
          background: transparent !important;
          border-color: transparent !important;
        }
        .awu-session-group-toggle[data-collapsed="true"] {
          background: var(--theme-bg-secondary, rgba(255,255,255,.035)) !important;
          border-color: var(--theme-border, rgba(127,127,127,.14)) !important;
          box-shadow: 0 1px 0 rgba(0,0,0,.05);
        }
        .awu-session-group-toggle:hover {
          filter: none !important;
          background: var(--theme-bg-secondary, rgba(255,255,255,.045)) !important;
          border-color: var(--theme-border, rgba(127,127,127,.2)) !important;
        }
        .awu-session-group-toggle:focus-visible {
          outline: 2px solid var(--theme-accent, #7aa2f7);
          outline-offset: 1px;
        }
      `}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: 'var(--ui-sidebar-header-padding, 10px 10px 7px)' }}>
        <button
          onClick={onToggleCollapse}
          style={toggleBtnStyle}
          title="收起侧栏"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <strong style={{ fontSize: 12, color: 'var(--theme-text)' }}>{view === 'sessions' ? 'SESSION' : view === 'files' ? '文件资源管理器' : view === 'reviews' ? '走查空间' : '扩展'}</strong>
        <div style={{ flex: 1 }} />
        {view === 'sessions' && (
          <button onClick={onNewSession} style={newBtnStyle} title="New session">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        )}
      </div>
      {view === 'sessions' && (
        <div style={searchWrapStyle}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <button type="button" role="switch" aria-label="显示私密 Session" aria-checked={revealPrivate}
            onClick={() => showPrivateSessions(!revealPrivate)} style={{ border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', padding: '6px 4px', color: 'var(--theme-text)', background: 'transparent', fontSize: 11, flexShrink: 0 }} title="显示私密 Session（刷新后关闭）">◈ {revealPrivate ? '隐藏私密' : '显示私密'}</button>
          <input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索会话"
            aria-label="搜索会话"
            style={searchInputStyle}
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              title="清空搜索"
              aria-label="清空搜索"
              style={searchClearStyle}
            >
              ×
            </button>
          )}
        </div>
      )}
      {view === 'reviews' && <ReviewLinks sessions={shownSessions} active={workbenchReviewId(activeWorkbenchTab || 'chat')} />}
      {directoryHost}
      {view === 'reviews' ? null : view === 'extensions' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10, overflow: 'auto' }}>
          {([['market', '扩展市场', '查找、比较和安装 Agent Skills'], ['library', 'Skills 与 Prompts', '管理已安装技能、提示词与运行环境']] as const).map(([tab, label, detail]) => (
            <button key={tab} onClick={() => onOpenExtension?.(tab)} style={{ textAlign: 'left', padding: 12,
              border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', cursor: 'pointer', color: 'var(--theme-text)',
              background: activeWorkbenchTab === tab ? 'var(--theme-accent-bg)' : 'transparent' }}>
              <strong>{label}</strong><div style={{ marginTop: 6, fontSize: 11, lineHeight: 1.5, color: 'var(--theme-text-muted)' }}>{detail}</div>
            </button>
          ))}
          <p style={{ color: 'var(--theme-text-muted)', fontSize: 11, lineHeight: 1.7 }}>在右侧标签页打开。切回对话不会关闭市场，也不会停止正在进行的会话。</p>
        </div>
      ) : view === 'files' ? (
        activeEngineMode ? <p style={{ padding: 14, fontSize: 12, color: 'var(--theme-text-muted)' }}>文件目录已在当前 Engine 工作区中打开。</p> : activeCodexRemoteHost ? (
          <div style={{ margin: 12, padding: 14, border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', color: 'var(--theme-text-muted)', fontSize: 12, lineHeight: 1.65 }}>
            <div style={{ color: 'var(--theme-text)', fontWeight: 600, marginBottom: 5 }}>🌐 Codex SSH Remote · {activeCodexRemoteHost}</div>
            当前会话的文件与命令位于 SSH 主机上，由远端 Codex 工具操作。为避免误操作本机同名目录，这里不展示本机文件树。
          </div>
        ) : <FileTreePanel key={JSON.stringify([activeSessionId, activeExecKey, activeWorkingDir])} sessionId={activeSessionId || undefined} workingDir={activeWorkingDir || ''} execKey={activeExecKey} execLabel={activeExecLabel} execMode={activeExecMode} backendId={activeBackendId}
          focusRequest={activeSessionMetaId === activeSessionId && fileFocusRequest?.sessionId === activeSessionId ? fileFocusRequest : null}
          onAttentionChange={onAttentionChange} />
      ) : (
      <div style={{ flex: 1, overflow: 'auto', padding: '4px 7px 10px' }}>
        {sessions.some(row => row.privacyKnown === false) && <div role="status" style={{ padding: 12, fontSize: 12 }}>
          部分 Session 的私密状态未就绪，暂不显示。<button type="button" onClick={() => { void api.retrySessionPrivacyStorage().then(refresh).catch(error => setPrivacyError(error.message)); }}>重新读取</button>
        </div>}
        {groups.map(group => {
          // 多组时显示组头；单组（仅本机）不显示
          const isPrivateGroup = group.key === '__private__';
          const isArchivedGroup = group.key === '__archived__';
          const isTrashGroup = group.key === '__trash__';
          const isPinnedGroup = group.key === '__pinned__';
          const showGroupHeader = true;
          // 只有标题可见时才允许折叠，避免分组数量变化后留下一个无法展开的隐藏组。
          const isCollapsed = showGroupHeader && groupCollapsed(getCurrentUserProfile(), group.key);
          const groupTone = isPinnedGroup
            ? { accent: '#d9ad45', iconBackground: 'rgba(217,173,69,.13)' }
            : { accent: 'var(--theme-accent, #7aa2f7)', iconBackground: 'var(--theme-accent-bg, rgba(122,162,247,.13))' };
          const groupLabel = isTrashGroup ? '回收站' : isArchivedGroup ? '归档' : isPrivateGroup ? '私密' : isPinnedGroup
            ? '收藏'
            : group.isLocal
              ? (isTauri() ? '本机' : '当前 Web 节点')
              : group.label;
          const groupDescription = isTrashGroup ? '聊天和目录保留 · 可恢复' : isArchivedGroup ? '历史会话 · 只读' : isPrivateGroup ? '仅开启时显示' : isPinnedGroup
            ? '置顶会话'
            : group.isLocal
              ? '此设备执行'
              : '远程执行节点';
          return (
            <section key={group.key} style={groupSectionStyle}>
              {showGroupHeader && (
                <button
                  type="button"
                  onClick={() => toggleGroup(group.key)}
                  className="awu-session-group-toggle"
                  data-collapsed={isCollapsed ? 'true' : 'false'}
                  style={{
                    ...groupHeaderStyle,
                  }}
                  title={`${isCollapsed ? '展开' : '收起'}${isPinnedGroup ? '收藏会话' : groupDescription}`}
                  aria-expanded={!isCollapsed}
                >
                  <span style={{
                    ...groupIconStyle,
                    color: groupTone.accent,
                    background: groupTone.iconBackground,
                  }} aria-hidden="true">
                    {isArchivedGroup ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 8h16v12H4zM3 4h18v4H3zM9 12h6" /></svg> : isPrivateGroup ? '◈' : isPinnedGroup ? (
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                        <path d="m12 2.8 2.72 5.52 6.09.88-4.4 4.29 1.04 6.06L12 16.68l-5.45 2.87 1.04-6.06-4.4-4.29 6.09-.88L12 2.8Z" />
                      </svg>
                    ) : group.isLocal ? (
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        {isTauri()
                          ? <><path d="m4.5 11 7.5-6.5 7.5 6.5" /><path d="M6.5 10v9h11v-9" /><path d="M10 19v-5h4v5" /></>
                          : <><rect x="4" y="5" width="16" height="11" rx="2" /><path d="M9 20h6M12 16v4" /></>}
                      </svg>
                    ) : (
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="6" r="2.5" /><circle cx="6" cy="17" r="2.5" /><circle cx="18" cy="17" r="2.5" /><path d="M12 8.5v3M6 14.5v-3h12v3" />
                      </svg>
                    )}
                  </span>
                  <span style={groupTitleWrapStyle}>
                    <span style={groupTitleStyle}>{groupLabel}</span>
                    <span style={groupDescriptionStyle}>{groupDescription}</span>
                  </span>
                  <span style={groupCountStyle}>{group.sessions.length}</span>
                  <span style={groupChevronStyle} aria-hidden="true">
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{ transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)', transition: 'transform .18s ease' }}
                    >
                      <path d="m7 9 5 5 5-5" />
                    </svg>
                  </span>
                </button>
              )}
              {!isCollapsed && (
                <div style={showGroupHeader ? groupSessionsStyle : undefined}>
                {(isTrashGroup ? group.sessions.map(item => ({ item, depth: 0, children: [] as Session[] })) : taskSessionTree(group.sessions, collapsedSessionFamilies, !!normalizedSearch)).map(({ item: s, depth, children }) => {
                const member = slots.selected.get(s) || s;
                const isRunning = streamingSessions.has(member.id);
                const isCompleted = !isRunning && completedSessions.has(member.id);
                const isActive = member.id === activeSessionId;
                const attention = mergeAttention(sessions, s.id, s.execKey || 'local', streamingSessions);
                const isContextTarget = sessionContextMenu?.session.id === s.id;
                const familyKey = `${s.execKey || 'local'}:${s.id}`;
                const familyExpanded = !!normalizedSearch || expandedSessionFamilies.has(familyKey);
                // “接管既有 thread”是来源，“SSH Codex”是执行位置；两者可同时成立。
                const isCodexAttached = member.codexThreadAttached === true
                  || (member.codexThreadAttached === undefined && member.codexConnectionMode === 'node');
                const isCodexSsh = member.codexConnectionMode === 'ssh';
                const rowBackground = getSessionRowBackground(s.sidebarColor || '', isActive);

                return (
                <div
                  key={s.id}
                  tabIndex={-1}
                  onClick={() => {
                    setSessionContextMenu(null);
                    onSelectSession(member.id);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setSessionContextMenu({ session: s, x: event.clientX, y: event.clientY, anchor: event.currentTarget });
                  }}
                  aria-haspopup="menu"
                  className={isRunning ? 'session-streaming-item' : undefined}
                  style={{
                    ...itemStyle,
                    marginLeft: depth ? 16 : 0,
                    background: rowBackground,
                    ...(isContextTarget && !isActive ? { boxShadow: 'inset 0 0 0 1px var(--theme-accent, #7aa2f7)' } : {}),
                    ...(isActive ? { boxShadow: 'inset 2px 0 0 var(--theme-accent, #7aa2f7)' } : {}),
                    ...(isRunning ? { borderColor: '#22c55e55' } : {}),
                    ...(isCompleted ? { borderColor: '#ef444455' } : {}),
                  }}
                  title={[s.title, s.workingDir, getBackendShortLabel(member.backendId)].filter(Boolean).join('\n')}
                >
                  {children.length > 0 && <button type="button" aria-label={`${familyExpanded ? '收起' : '展开'} ${s.title} 的子 Session`}
                    aria-expanded={familyExpanded} disabled={!!normalizedSearch}
                    title={`${children.length} 个子 Session · ${children.filter(row => streamingSessions.has(row.id)).length} 运行 · ${children.filter(row => completedSessions.has(row.id)).length} 完成${normalizedSearch ? ' · 搜索时展开' : ''}`}
                    style={{ border: 0, background: 'transparent', color: 'var(--theme-text-muted, #656d76)', cursor: normalizedSearch ? 'default' : 'pointer', padding: 2, fontSize: 11, minWidth: 24, minHeight: 'min(24px, calc(var(--ui-session-height, 36px) - 8px))', flexShrink: 0 }}
                    onClick={event => { event.stopPropagation(); setExpandedSessionFamilies(old => { const next = new Set(old); if (next.has(familyKey)) next.delete(familyKey); else next.add(familyKey); return next; }); }}>
                    {familyExpanded ? '▾' : '▸'}{children.length}
                  </button>}
                  {depth > 0 && <span title={s.relationKind === 'integration' ? '独立合并空间' : '子 Session · 独立 Git 分支与目录'} style={{ fontSize: 11, color: s.relationKind === 'integration' ? '#d97706' : '#8b5cf6' }}>{s.relationKind === 'integration' ? '⇄' : '⑂'}</span>}
                  {attention && <button type="button" title={`${attention.label} · 点击查看对应合并${attention.count > 1 ? `，另有 ${attention.count - 1} 条` : ''}`} aria-label={`${s.title} 的合并记录`}
                    style={{ border: 0, background: 'transparent', color: 'var(--theme-text-muted)', cursor: 'pointer', fontSize: 11, flexShrink: 0 }}
                    onClick={event => { event.stopPropagation(); setBranchDialog({ session: { ...s, mergeLink: attention.link }, action: 'merge' }); }}>⇄ {attention.label}{attention.count > 1 ? ` · ${attention.count}` : ''}</button>}
                  {s.relationKind === 'integration' && <span style={{ fontSize: 10 }}>{s.mergeLink ? '处理空间' : '整合空间（待关联）'}</span>}
                  {isRunning && (
                    <span className="awu-status-pulse" role="img" aria-label="会话运行中" style={{
                      ...runningDotStyle,
                      animation: 'awuSidebarRunningPulse 1.5s ease-in-out infinite',
                      willChange: 'transform, opacity',
                    }} />
                  )}
                  {isCompleted && (
                    <button
                      title="点击确认已查看"
                      onClick={(e) => {
                        e.stopPropagation();
                        onAcknowledgeSession?.(member.id);
                      }}
                      style={completedDotStyle}
                    >
                      !
                    </button>
                  )}
                  {renamingSessionId === s.id ? (
                    <input
                      ref={renameInputRef}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={handleRenameConfirm}
                      onKeyDown={handleRenameKeyDown}
                      onClick={(e) => e.stopPropagation()}
                      onContextMenu={(e) => e.stopPropagation()}
                      autoFocus
                      style={renameInputStyle}
                    />
                  ) : (
                    <div style={sessionTitleStyle}>
                      {s.sessionType === 'loop' && <span title={s.loopExecutionMode === 'aimein' ? 'AIMEIN 执行模式' : 'LOOP 会话'}>{s.loopExecutionMode === 'aimein' ? '◎' : '🔁'}</span>}
                      {(s.execMode === 'relay' || String(s.execKey || '').startsWith('relay:'))
                        && <span title={`远程执行：${s.execLabel || '执行端'}`}>🌐</span>}
                      {isCodexAttached && <span title="接管已有 Codex thread">🧲</span>}
                      {isCodexSsh && <span title={`SSH Codex：${s.codexRemoteHost || '远端主机'}`}>⌁</span>}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: isActive ? 'var(--theme-accent, #7aa2f7)' : 'var(--theme-text, #e2e3ea)' }}>
                        {s.title}
                      </span>
                    </div>
                  )}
                  <div style={compactActionsStyle}>
                    <InteractionBadge sessionId={member.id} executor={member.execKey} onOpen={() => onSelectSession(member.id)} />
                    {onSwitchBackend && !s.isArchived && !s.isTrashed && s.sessionType !== 'loop' && s.relationKind !== 'review' && s.codexConnectionMode !== 'ssh'
                      ? <button type="button" title={`切换 Backend · ${member.backendId}`} aria-label={`为 ${s.title} 切换 Backend`}
                        style={{ ...compactBackendStyle, background: getBackendBadgeColor(member.backendId), border: 0, cursor: 'pointer' }}
                        onClick={event => { event.stopPropagation(); onSwitchBackend(member.id); }}>{getBackendShortLabel(member.backendId)} ▾</button>
                      : <span style={{ ...compactBackendStyle, background: getBackendBadgeColor(member.backendId) }}>{getBackendShortLabel(member.backendId)}</span>}
                    {s.pinned && <span style={{ color: '#f5c451', fontSize: 13 }} title="已置顶">★</span>}
                    {s.privacyStatus && <button type="button" data-privacy-status={s.privacyStatus}
                      aria-label={`私密状态：${privacyStatusLabel(s.privacyStatus)}`} title={s.privacyMessage}
                      onClick={event => { event.stopPropagation(); setSessionContextMenu({ session: s, x: event.clientX, y: event.clientY, anchor: event.currentTarget }); }}
                      style={{ fontSize: 10, color: 'var(--theme-text-muted)', background: 'transparent', border: 0 }}>◈ {privacyStatusLabel(s.privacyStatus)}</button>}
                    {s.favoriteStatus && <button type="button" data-favorite-status={s.favoriteStatus}
                      aria-label={`收藏状态：${favoriteStatusLabel(s.favoriteStatus)}`}
                      title={s.favoriteMessage || '本设备已保存；等待原节点同步'}
                      style={{ border: 0, background: 'transparent', color: 'var(--theme-warning, #b7791f)', cursor: 'pointer', fontSize: 11, padding: 2 }}
                      onClick={event => { event.stopPropagation(); setSessionContextMenu({ session: s, x: event.clientX, y: event.clientY }); }}>
                      {favoriteStatusLabel(s.favoriteStatus)}
                    </button>}
                  </div>
                </div>
              );
              })}
                </div>
              )}
            </section>
          );
        })}
        {sessions.length === 0 && (
          <div style={{ textAlign: 'center', color: 'var(--theme-text-muted, #656d76)', fontSize: 13, padding: 20 }}>
            还没有会话
          </div>
        )}
        {sessions.length > 0 && visibleSessions.length === 0 && (
          <div style={{ textAlign: 'center', color: 'var(--theme-text-muted, #656d76)', fontSize: 12, padding: 20 }}>
            没有匹配的会话
          </div>
        )}
      </div>
      )}

      {privacyError && <AppModalPortal><div style={overlayStyle}><div role="alertdialog" aria-label="私密保存失败" style={confirmPanelStyle}>
        <p role="alert">{privacyError}</p><button type="button" onClick={() => setPrivacyError('')}>知道了</button>
      </div></div></AppModalPortal>}
      {favoriteError && <AppModalPortal><div style={overlayStyle}><div role="alertdialog" aria-label="收藏保存失败" style={confirmPanelStyle}>
        <p role="alert" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{favoriteError}</p>
        <button style={cancelBtnStyle} onClick={() => setFavoriteError('')}>知道了</button>
      </div></div></AppModalPortal>}

      {branchDialog && allowed(branchDialog.session) && <SessionBranchDialog key={`${branchDialog.session.execKey || 'local'}:${branchDialog.session.id}:${branchDialog.action}`}
        session={branchDialog.session} action={branchDialog.action} focusTarget={branchDialog.anchor} onClose={() => setBranchDialog(null)} onOpenSession={onSelectSession} />}
      {branchStatus && allowed(branchStatus.session) && <SessionBranchStatusDialog key={`${branchStatus.session.execKey || 'local'}:${branchStatus.session.id}`}
        session={branchStatus.session} focusTarget={branchStatus.anchor} onClose={() => setBranchStatus(null)}
        onManage={() => {
          setBranchDialog({ ...branchStatus, action: branchStatus.session.codexConnectionMode === 'ssh' ? 'merge' : 'manage' });
          setBranchStatus(null);
        }} />}
      {experimentalProjectTransfers && projectTransfer && allowed(projectTransfer.session) && <ProjectTransferDialog key={`${projectTransfer.session.execKey || 'local'}:${projectTransfer.session.id}:${projectTransfer.mode}`}
        session={projectTransfer.session} mode={projectTransfer.mode} focusTarget={projectTransfer.anchor} onClose={() => setProjectTransfer(null)} onOpenSession={onSelectSession} />}
      {gitDialog && allowed(gitDialog.session) && <SessionGitDialog key={`${gitDialog.session.execKey}:${gitDialog.session.id}`} session={gitDialog.session}
        focusTarget={gitDialog.anchor} onClose={() => setGitDialog(null)} />}
      {sessionContextMenu && allowed(sessionContextMenu.session) && (
        <AppModalPortal>
        <div
          ref={sessionContextMenuRef}
          className="awu-session-context-menu"
          role="menu"
          aria-label={`${sessionContextMenu.session.title} 的会话操作`}
          style={{ left: sessionContextMenu.x, top: sessionContextMenu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="awu-session-context-title" title={sessionContextMenu.session.title}>
            {sessionContextMenu.session.title}
          </div>
          {sessionContextMenu.session.isTrashed && <button type="button" role="menuitem" className="awu-session-context-item"
            onClick={() => { onSelectSession(sessionContextMenu.session.id); setSessionContextMenu(null); }}>
            <span className="awu-session-context-icon">↩</span><span>查看 / 恢复会话</span>
          </button>}
          {!sessionContextMenu.session.isTrashed && <>
          {!sessionContextMenu.session.parentSessionId && !sessionContextMenu.session.relationKind && !sessionContextMenu.session.workspaceId && sessionContextMenu.session.codexConnectionMode !== 'ssh' && <button type="button" role="menuitem" className="awu-session-context-item"
            onClick={() => { setBranchDialog({ session: sessionContextMenu.session, action: 'create' }); setSessionContextMenu(null); }}><span className="awu-session-context-icon">⑂</span><span>新建分支副本</span></button>}
          {contextHasBranches && !sessionContextMenu.session.relationKind && <button type="button" role="menuitem" className="awu-session-context-item"
            onClick={() => {
              const { session, anchor } = sessionContextMenu;
              if (canCheckBranchStatus) setBranchStatus({ session, anchor });
              else setBranchDialog({ session, anchor, action: session.codexConnectionMode === 'ssh' ? 'merge' : 'manage' });
              setSessionContextMenu(null);
            }}>
            <span aria-hidden="true" className="awu-session-context-icon">⑂</span><span>{canCheckBranchStatus ? '检查分支状态' : '管理分支'}</span>
          </button>}
          {sessionContextMenu.session.relationKind === 'task' && sessionContextMenu.session.parentSessionId && <>
            <button type="button" role="menuitem" aria-label="合并到主 Session" className="awu-session-context-item" onClick={() => { setBranchDialog({ session: sessionContextMenu.session, action: 'merge' }); setSessionContextMenu(null); }}><span aria-hidden="true" className="awu-session-context-icon">⇄</span><span>合并到主 Session</span></button>
            <button type="button" role="menuitem" className="awu-session-context-item" onClick={() => { const parent = sessionContextMenu.session.parentSessionId!; setSessionContextMenu(null); onSelectSession(parent); }}>打开主 Session</button>
          </>}
          {experimentalProjectTransfers && sessionContextMenu.session.workingDir && sessionContextMenu.session.codexConnectionMode !== 'ssh' && !['review', 'integration'].includes(sessionContextMenu.session.relationKind || '') && <>
            {!sessionContextMenu.session.parentSessionId && <button type="button" role="menuitem" className="awu-session-context-item" onClick={() => {
              setProjectTransfer({ session: sessionContextMenu.session, mode: 'project', anchor: sessionContextMenu.anchor }); setSessionContextMenu(null);
            }}><span aria-hidden="true" className="awu-session-context-icon">↗</span><span>发送项目到节点</span></button>}
            <button type="button" role="menuitem" className="awu-session-context-item" onClick={() => {
              setProjectTransfer({ session: sessionContextMenu.session, mode: 'return', anchor: sessionContextMenu.anchor }); setSessionContextMenu(null);
            }}><span aria-hidden="true" className="awu-session-context-icon">↩</span><span>回传项目成果</span></button>
          </>}
          {sessionContextMenu.session.relationKind === 'integration' && <button type="button" role="menuitem" className="awu-session-context-item"
            onClick={() => { setBranchDialog({ session: sessionContextMenu.session, action: 'merge' }); setSessionContextMenu(null); }}>返回合并记录</button>}
          {sessionContextMenu.session.workingDir && sessionContextMenu.session.codexConnectionMode !== 'ssh' && <button type="button" role="menuitem" className="awu-session-context-item"
            onClick={() => { setGitDialog({ session: sessionContextMenu.session, anchor: sessionContextMenu.anchor }); setSessionContextMenu(null); }}>
            <span aria-hidden="true" className="awu-session-context-icon">⑂</span><span>Git 工作区</span>
          </button>}
          {onRequestViewMode && <>
            {(['chat', 'engine'] as const).map(mode => <button key={mode} type="button" className="awu-session-context-item" role="menuitem"
              onClick={() => { const target = sessionContextMenu.session; setSessionContextMenu(null); onRequestViewMode(target.id, mode); }}>
              <span className="awu-session-context-icon"><WorkbenchIcon name={mode === 'chat' ? 'chat' : 'code'} size={15} /></span>
              <span>{mode === 'chat' ? 'Chat · 多会话' : 'Engine · 工程工作区'}</span>
            </button>)}
            <div className="awu-session-context-separator" role="separator" />
          </>}
          <button
            type="button"
            className="awu-session-context-item"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              void updateAppearance(target, { pinned: !target.pinned });
            }}
          >
            <span className="awu-session-context-icon">{sessionContextMenu.session.pinned ? '★' : '☆'}</span>
            <span>{sessionContextMenu.session.pinned ? '取消置顶' : '收藏并置顶'}</span>
          </button>
          <button type="button" role="menuitem" className="awu-session-context-item" onClick={() => {
            const target = sessionContextMenu.session, epoch = managementEpoch.current; setSessionContextMenu(null); setPrivacyError('');
            void api.setSessionPrivacy(target.id, !target.isPrivate, target.execKey).catch(error => { if (epoch === managementEpoch.current) setPrivacyError(`私密未能保存：${error.message}`); });
          }}><span aria-hidden="true" className="awu-session-context-icon">◈</span>{sessionContextMenu.session.isPrivate ? '取消私密' : '设为私密'}</button>
          {sessionContextMenu.session.privacyStatus && <>
            <div style={{ padding: '6px 12px', fontSize: 11, maxWidth: 260, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              私密 · {privacyStatusLabel(sessionContextMenu.session.privacyStatus)}<br />{sessionContextMenu.session.privacyMessage}
            </div>
            {(sessionContextMenu.session.privacyStatus === 'conflict' ? [['remote', '采用远端私密值'], ['local', '保留本设备选择并同步私密']] : [['retry', '只读核对并协调私密']]).map(([choice, label]) =>
              <button key={choice} type="button" role="menuitem" className="awu-session-context-item" onClick={() => {
                const target = sessionContextMenu.session, epoch = managementEpoch.current; setSessionContextMenu(null);
                void api.resolveSessionPrivacy(target.id, choice as 'local' | 'remote' | 'retry', target.execKey).catch(error => { if (epoch === managementEpoch.current) setPrivacyError(error.message); });
              }}>{label}</button>)}
          </>}
          {sessionContextMenu.session.favoriteStatus && <>
            <div style={{ padding: '6px 12px', fontSize: 11, lineHeight: 1.5, whiteSpace: 'normal', overflowWrap: 'anywhere', maxWidth: 260 }}>
              本设备已保存 · {favoriteStatusLabel(sessionContextMenu.session.favoriteStatus)}<br />
              {sessionContextMenu.session.favoriteMessage || '所属节点恢复后同步；退出或切换账号会清除未同步选择。'}
            </div>
            {(sessionContextMenu.session.favoriteStatus === 'conflict' ? [
              ['remote', '采用远端收藏值'], ['local', '保留本设备选择并同步'],
            ] : [['retry', '只读核对并协调收藏']]).map(([choice, label]) => <button type="button" role="menuitem"
              className="awu-session-context-item" key={choice} onClick={() => {
                const target = sessionContextMenu.session; setSessionContextMenu(null);
                void resolveFavorite(target, choice as 'local' | 'remote' | 'retry');
              }}>{label}</button>)}
          </>}
          <button
            type="button"
            className="awu-session-context-item"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              setAppearancePickerSession(target);
            }}
          >
            <span className="awu-session-context-icon">◐</span>
            <span>配置底色</span>
          </button>
          <button
            type="button"
            className="awu-session-context-item"
            role="menuitem"
            onClick={(event) => {
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              handleRenameStart(target, event);
            }}
          >
            <span className="awu-session-context-icon">✎</span>
            <span>重命名</span>
          </button>
          <button
            type="button"
            className="awu-session-context-item"
            role="menuitem"
            onClick={(event) => {
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              void openAbilityPicker(target, event);
            }}
          >
            <span className="awu-session-context-icon">🧩</span>
            <span>绑定能力</span>
          </button>
          {sessionContextMenu.session.sessionType !== 'loop' && (
            <button
              type="button"
              className="awu-session-context-item"
              role="menuitem"
              disabled={streamingSessions.has(sessionContextMenu.session.id)}
              title={streamingSessions.has(sessionContextMenu.session.id)
                ? '会话运行中，结束后才能转换为 LOOP'
                : '保留当前会话、聊天记录和工作目录，制定目标后转为 LOOP'}
              onClick={(event) => {
                event.stopPropagation();
                const target = sessionContextMenu.session;
                setSessionContextMenu(null);
                openLoopConversion(target);
              }}
            >
              <span className="awu-session-context-icon">🔁</span>
              <span>转为 LOOP…</span>
            </button>
          )}
          <div className="awu-session-context-separator" role="separator" />
          <button
            type="button"
            className="awu-session-context-item"
            role="menuitem"
            disabled={sessionContextMenu.session.isTrashed || streamingSessions.has(sessionContextMenu.session.id)}
            title={streamingSessions.has(sessionContextMenu.session.id) ? '会话运行中，暂时无法删除' : '移入回收站，保留聊天和工作目录，可随时恢复'}
            onClick={(event) => {
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              handleDeleteClick(target, event);
            }}
          >
            <span className="awu-session-context-icon">×</span>
            <span>{sessionContextMenu.session.isTrashed ? '已在回收站 · 打开会话可恢复' : '移入回收站'}</span>
          </button>
          </>}
          <button
            type="button"
            className="awu-session-context-item awu-session-context-item-danger"
            role="menuitem"
            disabled={streamingSessions.has(sessionContextMenu.session.id)}
            title={streamingSessions.has(sessionContextMenu.session.id) ? '会话运行中，暂时无法销毁' : '永久删除会话与整个工作目录'}
            onClick={(event) => {
              const target = sessionContextMenu.session;
              setSessionContextMenu(null);
              handleDestroyClick(target, event);
            }}
          >
            <span className="awu-session-context-icon">♨</span>
            <span>销毁会话与工作目录</span>
          </button>
        </div>
        </AppModalPortal>
      )}

      {/* 能力绑定面板 */}
      {abilityPickerSession && allowed(abilityPickerSession) && (
        <AppModalPortal>
        <div ref={pickerRef} style={overlayStyle}>
          <div role="dialog" aria-label="绑定能力" aria-busy={abilityLoading || abilitySaving} style={{
            ...confirmPanelStyle,
            padding: isMobile ? 12 : 20,
            maxWidth: 720,
            width: '90%',
            height: '80vh',
            display: 'flex',
            flexDirection: 'column',
            animation: 'dialogSlideIn 0.28s cubic-bezier(0.22,0.61,0.36,1)'
          }} onClick={(e) => e.stopPropagation()}>
            {/* 头部：显示会话名称和关闭按钮 */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid var(--theme-border, rgba(0,0,0,0.08))' }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--theme-text)' }}>
                编辑会话
                <span style={{ marginLeft: 6, color: 'var(--theme-accent)', fontSize: 13, fontWeight: 500 }}>"{abilityPickerSession.title}"</span>
              </span>
              <button aria-label="关闭绑定能力" onClick={closeAbilityPicker} style={{
                fontSize: 14, padding: '2px 6px', borderRadius: 'var(--ui-radius-sm, 2px)',
                border: '1px solid var(--theme-border)', background: 'transparent',
                color: 'var(--theme-text-muted)', cursor: 'pointer', width: 24, height: 24,
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                ✕
              </button>
            </div>

            <div style={{ fontSize: 12, color: 'var(--theme-text-muted)', marginBottom: 8 }}>
              能力库节点：{abilityPickerSession.execLabel || abilityPickerSession.execKey || '默认执行节点'} · 绑定后在执行前准备 Skill 文件
            </div>
            {abilityLoading && <div role="status">正在加载能力库…</div>}
            {abilitySaving && <div role="status">正在保存绑定…</div>}
            {abilityError && <div role="alert" style={{ color: '#ef4444', marginBottom: 8 }}>
              {abilityError}
              {!abilityReady && <button style={{ ...confirmBtnStyle, marginLeft: 8, padding: '3px 8px', fontSize: 11 }} onClick={() => void loadAbilityPicker(abilityPickerSession)}>重试加载</button>}
            </div>}

            {/* 主体内容：上下布局 */}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 16, minHeight: 0, overflowY: 'auto', pointerEvents: !abilityReady || abilitySaving ? 'none' : undefined, opacity: abilitySaving ? 0.6 : 1 }}>
              {/* 桌面分栏；手机按内容高度排列，避免固定比例让 Prompt 卡片溢出覆盖约束区。 */}
              <div style={{ flex: isMobile ? '0 0 auto' : '0 0 45%', display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: 12, minHeight: isMobile ? undefined : 140 }}>
                {/* Skills 列 */}
                <div style={{ flex: isMobile ? '0 0 auto' : 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--theme-text)', marginBottom: 6, textTransform: 'uppercase' }}>⚡ Skills</div>
                  <div style={{
                    flex: isMobile ? '0 0 auto' : 1, overflowY: 'auto', border: '1px solid var(--theme-border)',
                    borderRadius: 'var(--ui-radius-sm, 2px)', overflowX: 'hidden', padding: '4px'
                  }}>
                    {availableSkills.length > 0 ? (
                      <SkillBindingTree skills={availableSkills} selected={abilityPickerSession.abilities?.skills || []}
                        disabled={!abilityReady || abilitySaving} onPreview={show_preview_skill}
                        onChange={skills => void saveAbilities({ ...(abilityPickerSession.abilities || { prompts: [] }), skills })} />
                    ) : (
                      <div style={{ padding: 12, textAlign: 'center', color: 'var(--theme-text-muted)', fontSize: 12 }}>
                        {abilityLoading ? '正在加载 Skills…' : abilityReady ? '该节点暂无 Skills，请先在此节点的 Repo 中创建或安装' : 'Skills 未加载'}
                      </div>
                    )}
                  </div>
                </div>

                {/* Prompts 列 */}
                <div style={{ flex: isMobile ? '0 0 auto' : 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--theme-text)', marginBottom: 6, textTransform: 'uppercase' }}>📝 Prompts</div>
                  <div style={{
                    flex: isMobile ? '0 0 auto' : 1, overflowY: 'auto', border: '1px solid var(--theme-border)',
                    borderRadius: 'var(--ui-radius-sm, 2px)', overflowX: 'hidden', padding: '4px'
                  }}>
                    <section aria-label="AWU 应用工具" style={{ padding: '8px 10px', borderBottom: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', marginBottom: 4 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 600 }}>
                        🌐 跨节点工作区协作
                        <select aria-label="应用工具激活模式" disabled={!abilityReady || abilitySaving}
                          value={abilityPickerSession.abilities?.workspaceToolsMode || 'on'}
                          onChange={event => void saveAbilities({ ...(abilityPickerSession.abilities || { skills: [], prompts: [] }),
                            constraints: constraintsValue, workspaceToolsMode: event.target.value as 'on' | 'off' })}
                          style={{ color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', padding: 4 }}>
                          <option value="on">启用（按需调用）</option><option value="off">停用</option>
                        </select>
                      </label>
                      <div style={{ fontSize: 11, color: 'var(--theme-text-muted)', lineHeight: 1.6, marginTop: 6 }}>
                        聊天可查找有权限的节点、Session 和文件。新增 Session／文件须逐批确认，不覆盖已有文件。
                        仅使用时读取数据，不预载历史；操作期间须保持发起窗口连接。下一次发送生效。
                      </div>
                    </section>
                    <section aria-label="内置 Kit 调用 Prompt" style={{ padding: '8px 10px', borderBottom: '1px solid var(--theme-border)', background: 'var(--theme-accent-bg)', borderRadius: 'var(--ui-radius-sm, 2px)', marginBottom: 4 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, fontWeight: 600 }}>
                        🧰 Kit 调用 <span style={{ color: 'var(--theme-text-muted)', fontSize: 10 }}>内置 Prompt</span>
                        <select aria-label="Kit 调用 Prompt 激活模式" disabled={!abilityReady || abilitySaving}
                          value={abilityPickerSession.abilities?.kitToolsMode || 'auto'}
                          onChange={event => {
                            const current = abilityPickerSession.abilities || { skills: [], prompts: [] };
                            void saveAbilities({ ...current, constraints: constraintsValue,
                              kitToolsMode: event.target.value as 'auto' | 'on' | 'off' });
                          }} style={{ fontSize: 12, borderRadius: 'var(--ui-radius-sm, 2px)', padding: '4px 6px', color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)' }}>
                          <option value="auto">自动（默认）</option>
                          <option value="on">始终启用</option>
                          <option value="off">停用</option>
                        </select>
                      </label>
                      <div style={{ fontSize: 11, color: 'var(--theme-text-muted)', lineHeight: 1.6, marginTop: 6 }}>
                        {(abilityPickerSession.abilities?.kitToolsMode || 'auto') === 'auto'
                          ? '仅当前 Session 有启用的 Kit 或未结束的 Kit 运行时附加；新会话没有 Kit 时不附加。'
                          : abilityPickerSession.abilities?.kitToolsMode === 'on'
                            ? '每次发送附加 Kit 调用说明，可查询空列表；不会自动创建或执行 Kit。'
                            : '不再附加 Kit 调用说明、API 工具或令牌；仍可从 Kit 面板操作。'}
                        <div>下一次发送生效，不清除历史上下文、不取消已有运行。启用 ≠ 执行授权；发布代确认仍需单独勾选「仅本次」。</div>
                      </div>
                    </section>
                    {availablePrompts.length > 0 ? (
                      availablePrompts.map((p: any) => {
                        const bound = (abilityPickerSession.abilities?.prompts || []).includes(p.name);
                        return (
                          <div
                            key={p.id}
                            onClick={(e) => { e.stopPropagation(); toggleAbility('prompts', p.name); }}
                            style={{
                              padding: '6px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8,
                              background: bound ? 'var(--theme-accent-bg, rgba(122,162,247,0.08))' : 'transparent',
                              borderBottom: '1px solid var(--theme-border, rgba(0,0,0,0.04))',
                            }}
                          >
                            <div style={{
                              width: 14, height: 14, borderRadius: 3, borderWidth: 2, borderStyle: 'solid',
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                              background: bound ? 'var(--theme-accent)' : 'transparent',
                              borderColor: bound ? 'var(--theme-accent)' : 'var(--theme-border)',
                            }}>
                              {bound && <div style={{ width: 6, height: 6, background: '#fff', borderRadius: 1 }} />}
                            </div>
                            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--theme-text)' }} title={p.name}>{p.icon || '📝'} {p.name}</span>
                            <div style={{ display: 'flex', flexShrink: 0, whiteSpace: 'nowrap', gap: 6 }}>
                              <button
                                onClick={(e) => { e.stopPropagation(); show_preview_prompt(p); }}
                                style={{ fontSize: 10, padding: '2px 6px', borderRadius: 'var(--ui-radius-sm, 2px)', border: '1px solid var(--theme-border)', background: 'transparent', color: 'var(--theme-text-muted)', cursor: 'pointer' }}
                              >
                                预览
                              </button>
                              <button
                                onClick={(e) => { e.stopPropagation(); setItemToDelete({ type: 'prompts', name: p.name }); }}
                                style={{ fontSize: 10, padding: '2px 6px', borderRadius: 'var(--ui-radius-sm, 2px)', border: '1px solid #ef4444', background: 'rgba(239,68,68,0.1)', color: '#ef4444', cursor: 'pointer' }}
                                title="取消绑定"
                              >
                                ✕
                              </button>
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div style={{ padding: 12, textAlign: 'center', color: 'var(--theme-text-muted)', fontSize: 12 }}>
                        {abilityLoading ? '正在加载 Prompts…' : abilityReady ? '该节点暂无自定义 Prompts' : 'Prompts 未加载'}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 下方：临时 Session 级约束 - 占 45% */}
              <div style={{ flex: '1 0 auto', display: 'flex', flexDirection: 'column', minHeight: 210 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--theme-text)', marginBottom: 6 }}>
                  临时约束/rule
                  <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 400, color: 'var(--theme-text-muted)', background: 'var(--theme-accent-bg)', padding: '2px 8px', borderRadius: 'var(--ui-radius-sm, 2px)' }}>
                    Session 级临时生效
                  </span>
                </div>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
                  <textarea
                    disabled={!abilityReady || abilitySaving}
                    value={constraintsValue}
                    onChange={(e) => setConstraintsValue(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    placeholder="输入临时约束规则（仅本次会话有效）..."
                    style={{
                      flex: 1, fontSize: 12, resize: 'none',
                      background: 'var(--theme-bg)', border: '1px solid var(--theme-border)',
                      borderRadius: 'var(--ui-radius-sm, 2px)', padding: '10px 12px', color: 'var(--theme-text)',
                      fontFamily: 'inherit', outline: 'none', boxSizing: 'border-box', minHeight: 160,
                    }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8, gap: 8 }}>
                    <button
                      onClick={() => setConstraintsValue('')}
                      style={{ fontSize: 11, padding: '6px 12px', borderRadius: 'var(--ui-radius-sm, 2px)', border: '1px solid var(--theme-border)', background: 'transparent', color: 'var(--theme-text-muted)', cursor: 'pointer' }}
                    >
                      清空约束
                    </button>
                    <button
                      disabled={!abilityReady || abilitySaving}
                      onClick={() => {
                        const current = abilityPickerSession.abilities || { skills: [], prompts: [] };
                        const newAbilities = { ...current, constraints: constraintsValue };
                        void saveAbilities(newAbilities, true);
                      }}
                      style={{ ...confirmBtnStyle, fontSize: 12, padding: '6px 16px' }}
                    >
                      保存并关闭
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 预览对话框 */}
            {previewContent && (
              <div style={overlayStyle} onClick={() => setPreviewContent(null)}>
                <div style={{ ...confirmPanelStyle, maxWidth: 520, animation: 'dialogSlideIn 0.28s cubic-bezier(0.22,0.61,0.36,1)' }} onClick={(e) => e.stopPropagation()}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid var(--theme-border)' }}>
                    <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--theme-text)' }}>预览内容</h3>
                    <button onClick={() => setPreviewContent(null)} style={{
                      fontSize: 14, padding: '2px 6px', borderRadius: 'var(--ui-radius-sm, 2px)',
                      border: '1px solid var(--theme-border)', background: 'transparent',
                      color: 'var(--theme-text-muted)', cursor: 'pointer', width: 24, height: 24
                    }}>
                      ✕
                    </button>
                  </div>
                  <div style={{ background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', padding: 12, maxHeight: 400, overflowY: 'auto' }}>
                    <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: 13, lineHeight: 1.6, color: 'var(--theme-text)' }}>
                      {previewContent}
                    </pre>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                    <button onClick={() => setPreviewContent(null)} style={confirmBtnStyle}>关闭</button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
        </AppModalPortal>
      )}

      {/* 受控渐变色板：只保存 preset id，不把任意 CSS 写入 Session。 */}
      {appearancePickerSession && allowed(appearancePickerSession) && (
        <div style={overlayStyle} onClick={() => setAppearancePickerSession(null)}>
          <div style={{ ...confirmPanelStyle, maxWidth: 360, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 650, color: 'var(--theme-text)' }}>会话底色</div>
                <div style={{ fontSize: 11, color: 'var(--theme-text-muted)', marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {appearancePickerSession.title}
                </div>
              </div>
              <button onClick={() => setAppearancePickerSession(null)} style={actionBtnStyle} aria-label="关闭">×</button>
            </div>
            <div style={colorGridStyle}>
              {SESSION_COLOR_PRESETS.map((preset) => {
                const selected = (appearancePickerSession.sidebarColor || '') === preset.id;
                return (
                  <button
                    key={preset.id || 'none'}
                    onClick={async () => {
                      await updateAppearance(appearancePickerSession, { sidebarColor: preset.id });
                      setAppearancePickerSession(null);
                    }}
                    style={{
                      ...colorPresetStyle,
                      background: preset.background,
                      boxShadow: selected ? '0 0 0 2px var(--theme-accent, #7aa2f7)' : 'none',
                    }}
                    title={preset.label}
                  >
                    <span style={{
                      fontSize: 10,
                      color: preset.id ? '#fff' : 'var(--theme-text-muted)',
                      textShadow: preset.id ? '0 1px 3px rgba(0,0,0,.7)' : 'none',
                    }}>
                      {preset.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 删除确认对话框 */}
      {sessionToDelete && allowed(sessionToDelete) && (
        <div style={overlayStyle}>
          <div role="dialog" aria-label="移入回收站" style={{ ...confirmPanelStyle, animation: 'dialogSlideIn 0.28s cubic-bezier(0.22,0.61,0.36,1)' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 12px 0', fontSize: 16, fontWeight: 600, color: 'var(--theme-text, #1f2328)' }}>
              移入回收站
            </h3>
            <p style={{ fontSize: 13, color: 'var(--theme-text-muted, #656d76)', margin: '0 0 16px 0', lineHeight: 1.5 }}>
              将会话 <strong>{sessionToDelete.title}</strong> 移入回收站？
            </p>
            <p style={{ fontSize: 12, color: 'var(--theme-text-muted, #656d76)', margin: '0 0 16px 0' }}>
              保留 {sessionToDelete.messageCount} 条消息、原生会话和工作目录，可在侧栏回收站恢复。回收站中停止执行，恢复后自动任务保持暂停。
            </p>
            {deleteResult && <p role="alert" data-deletion-status={deleteResult.status} style={{ fontSize: 12, color: 'var(--theme-error, #cf222e)', overflowWrap: 'anywhere' }}>{deleteResult.message}</p>}
            <div style={{ display: 'flex', gap: 8 }}>
              {deleteResult?.status === 'unknown'
                ? <button onClick={() => void checkDeletion(sessionToDelete)} disabled={deleting} style={cancelBtnStyle}>只读核对</button>
                : <button onClick={() => void confirmDelete()} disabled={deleting} style={confirmBtnStyle}>{deleting ? '正在移动…' : '移入回收站'}</button>}
              <button onClick={() => setSessionToDelete(null)} disabled={deleting} style={cancelBtnStyle}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 普通 Session 转 LOOP：转换时必须明确制定目标。 */}
      {sessionToConvert && allowed(sessionToConvert) && (
        <AppModalPortal>
          <div style={overlayStyle} onClick={() => { if (!converting) setSessionToConvert(null); }}>
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="awu-convert-loop-title"
              style={{ ...confirmPanelStyle, width: 'min(520px, calc(100vw - 32px))', maxWidth: 520 }}
              onClick={(event) => event.stopPropagation()}
            >
              <h3 id="awu-convert-loop-title" style={{ margin: '0 0 8px', fontSize: 17, color: 'var(--theme-text)' }}>
                🔁 转为 LOOP
              </h3>
              <p style={{ margin: '0 0 6px', fontSize: 13, lineHeight: 1.6, color: 'var(--theme-text-muted)' }}>
                将 <strong style={{ color: 'var(--theme-text)' }}>{sessionToConvert.title}</strong> 转为 LOOP。
                当前聊天记录、Backend 和工作目录都会保留。
              </p>
              <div style={{ margin: '0 0 14px', fontSize: 12, color: 'var(--theme-text-muted)' }}>
                转换后直接进入 Execute，由你手动开始第一轮；不会自动运行。
              </div>
              <label htmlFor="awu-convert-loop-goal" style={{ display: 'block', marginBottom: 6, fontSize: 12, fontWeight: 700, color: 'var(--theme-text)' }}>
                全局目标 <span style={{ color: 'var(--theme-error, #cf222e)' }}>*</span>
              </label>
              <textarea
                id="awu-convert-loop-goal"
                autoFocus
                value={conversionGoal}
                disabled={converting}
                onChange={(event) => {
                  setConversionGoal(event.target.value);
                  if (conversionError) setConversionError('');
                }}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void confirmLoopConversion();
                  }
                }}
                placeholder="写清最终要交付什么，以及怎样判断完成…"
                style={{
                  width: '100%', minHeight: 118, resize: 'vertical', boxSizing: 'border-box',
                  padding: '10px 12px', borderRadius: 'var(--ui-radius-sm, 2px)', border: '1px solid var(--theme-border)',
                  background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)',
                  font: 'inherit', fontSize: 13, lineHeight: 1.55, outline: 'none',
                }}
              />
              <label style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
                工具环境依赖（可选，不执行工作流）
                <select aria-label="LOOP 工作流依赖" value={conversionWorkflow} disabled={converting}
                  onChange={event => setConversionWorkflow(event.target.value)} style={{ width: '100%', marginTop: 5 }}>
                  <option value="">通用 LOOP · 不从历史猜测依赖</option>
                  {conversionChoices.map(item => <option key={item.command} value={item.command}>{item.command} · {item.skillId}</option>)}
                </select>
              </label>
              {conversionError && (
                <div role="alert" style={{ marginTop: 8, fontSize: 12, color: 'var(--theme-error, #cf222e)' }}>
                  {conversionError}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
                <button
                  type="button"
                  onClick={() => setSessionToConvert(null)}
                  disabled={converting}
                  style={cancelBtnStyle}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void confirmLoopConversion()}
                  disabled={converting || !conversionGoal.trim()}
                  style={{ ...confirmBtnStyle, opacity: converting || !conversionGoal.trim() ? 0.55 : 1 }}
                >
                  {converting ? '转换中…' : '确认转为 LOOP'}
                </button>
              </div>
              <div style={{ marginTop: 9, textAlign: 'right', fontSize: 10.5, color: 'var(--theme-text-muted)' }}>
                Ctrl/⌘ + Enter 确认
              </div>
            </div>
          </div>
        </AppModalPortal>
      )}

      {/* 销毁与普通删除严格分离：必须输入中文“销毁”后才能触发执行端目录删除。 */}
      {sessionToDestroy && allowed(sessionToDestroy) && (
        <div style={overlayStyle}>
          <div role="dialog" aria-label="销毁 Session 与工作目录" style={{ ...confirmPanelStyle, maxWidth: 460, border: '1px solid rgba(239,68,68,.48)' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 10px', fontSize: 16, color: 'var(--theme-error, #ef4444)' }}>
              ♨ 销毁 Session 与工作目录
            </h3>
            <p style={{ margin: '0 0 10px', fontSize: 12, lineHeight: 1.6, color: 'var(--theme-text-muted)' }}>
              这不同于普通删除：执行端会永久删除 <strong>{sessionToDestroy.title}</strong> 的工作目录及其中全部文件，然后删除 Session。此操作不可恢复。
            </p>
            <div style={destroyPathStyle}>{sessionToDestroy.workingDir || '未设置目录'}</div>
            <label style={{ display: 'block', margin: '13px 0 6px', fontSize: 11, color: 'var(--theme-text-muted)' }}>
              输入“销毁”确认
            </label>
            <input
              autoFocus
              value={destroyConfirmValue}
              onChange={(e) => { setDestroyConfirmValue(e.target.value); if (destroyResult?.status !== 'unknown') setDestroyError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void confirmDestroy(); }}
              disabled={destroying}
              style={{ ...renameInputStyle, width: '100%', boxSizing: 'border-box' }}
              placeholder="销毁"
            />
            {destroyError && (
              <div role="alert" style={{ marginTop: 9, padding: '7px 9px', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'rgba(239,68,68,.10)', color: 'var(--theme-error, #ef4444)', fontSize: 11, lineHeight: 1.5 }}>
                {destroyError}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 15 }}>
              {destroyResult?.status === 'unknown' ? <button disabled={destroying} style={cancelBtnStyle} onClick={() => void checkDeletion(sessionToDestroy, true)}>只读核对</button> : <button
                onClick={() => void confirmDestroy()}
                disabled={destroyConfirmValue !== '销毁' || destroying}
                style={{
                  ...confirmBtnStyle,
                  opacity: destroyConfirmValue === '销毁' && !destroying ? 1 : 0.45,
                  cursor: destroyConfirmValue === '销毁' && !destroying ? 'pointer' : 'not-allowed',
                }}
              >
                {destroying ? '正在销毁…' : '永久销毁'}
              </button>}
              <button
                onClick={() => { setSessionToDestroy(null); setDestroyError(''); }}
                disabled={destroying}
                style={cancelBtnStyle}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除技能/提示确认对话框 */}
      {itemToDelete && allowed(abilityPickerSession) && (
        <div style={overlayStyle}>
          <div style={{ ...confirmPanelStyle, animation: 'dialogSlideIn 0.28s cubic-bezier(0.22,0.61,0.36,1)' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 12px 0', fontSize: 16, fontWeight: 600, color: 'var(--theme-text, #1f2328)' }}>
              确认取消绑定
            </h3>
            <p style={{ fontSize: 13, color: 'var(--theme-text-muted, #656d76)', margin: '0 0 16px 0', lineHeight: 1.5 }}>
              确定要取消绑定 <strong style={{ color: 'var(--theme-error, #cf222e)' }}>{itemToDelete.name}</strong> 吗？
            </p>
            <p style={{ fontSize: 12, color: 'var(--theme-text-muted, #656d76)', margin: '0 0 16px 0' }}>
              此操作将在保存后生效。
            </p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={confirmDeleteItem} style={confirmBtnStyle}>
                确认
              </button>
              <button onClick={() => setItemToDelete(null)} style={cancelBtnStyle}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}, (prevProps, nextProps) => {
  return prevProps.activeSessionId === nextProps.activeSessionId
    && prevProps.onRequestViewMode === nextProps.onRequestViewMode
    && prevProps.view === nextProps.view
    && prevProps.onViewChange === nextProps.onViewChange
    && prevProps.onOpenExtension === nextProps.onOpenExtension
    && prevProps.activeWorkbenchTab === nextProps.activeWorkbenchTab
    && prevProps.reviewHost === nextProps.reviewHost
    && prevProps.streamingSessions === nextProps.streamingSessions
    && prevProps.completedSessions === nextProps.completedSessions
    && prevProps.collapsed === nextProps.collapsed
    && prevProps.isMobile === nextProps.isMobile
    && prevProps.width === nextProps.width
    && prevProps.activeWorkingDir === nextProps.activeWorkingDir
    && prevProps.activeSessionMetaId === nextProps.activeSessionMetaId
    && prevProps.activeExecKey === nextProps.activeExecKey
    && prevProps.activeExecLabel === nextProps.activeExecLabel
    && prevProps.activeExecMode === nextProps.activeExecMode
    && prevProps.activeBackendId === nextProps.activeBackendId
    && prevProps.activeCodexRemoteHost === nextProps.activeCodexRemoteHost
    && prevProps.activeEngineMode === nextProps.activeEngineMode
    && prevProps.fileFocusRequest?.requestId === nextProps.fileFocusRequest?.requestId
    && prevProps.sessionLimit === nextProps.sessionLimit;
});

const SESSION_COLOR_PRESETS = [
  { id: '', label: '无', background: 'var(--theme-bg-secondary, #f6f8fa)' },
  { id: 'ocean', label: '海蓝', background: 'linear-gradient(110deg, #0284c7, #2563eb)' },
  { id: 'violet', label: '星紫', background: 'linear-gradient(110deg, #7c3aed, #c026d3)' },
  { id: 'sunset', label: '晚霞', background: 'linear-gradient(110deg, #ea580c, #e11d48)' },
  { id: 'forest', label: '森林', background: 'linear-gradient(110deg, #15803d, #0f766e)' },
  { id: 'amber', label: '琥珀', background: 'linear-gradient(110deg, #b45309, #ca8a04)' },
  { id: 'rose', label: '玫瑰', background: 'linear-gradient(110deg, #be123c, #9333ea)' },
] as const;

const SESSION_ROW_GRADIENTS: Record<string, string> = {
  ocean: 'linear-gradient(105deg, rgba(2,132,199,.24), rgba(37,99,235,.10))',
  violet: 'linear-gradient(105deg, rgba(124,58,237,.25), rgba(192,38,211,.10))',
  sunset: 'linear-gradient(105deg, rgba(234,88,12,.24), rgba(225,29,72,.10))',
  forest: 'linear-gradient(105deg, rgba(21,128,61,.24), rgba(15,118,110,.10))',
  amber: 'linear-gradient(105deg, rgba(180,83,9,.25), rgba(202,138,4,.10))',
  rose: 'linear-gradient(105deg, rgba(190,18,60,.24), rgba(147,51,234,.10))',
};

function sortSessionsByPriority(a: Session, b: Session): number {
  const pinnedOrder = Number(!!b.pinned) - Number(!!a.pinned);
  return pinnedOrder || (Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

function getSessionRowBackground(presetId: string, isActive: boolean): string {
  const gradient = SESSION_ROW_GRADIENTS[presetId];
  if (gradient && isActive) {
    return `linear-gradient(rgba(122,162,247,.13), rgba(122,162,247,.13)), ${gradient}`;
  }
  if (gradient) return gradient;
  return isActive ? 'var(--theme-accent-bg, #7aa2f726)' : 'transparent';
}

// Simple color mapping for backend badges
// Using solid colors that work on both light and dark backgrounds
function getBackendBadgeColor(backendId: string): string {
  if (backendId.includes('opus')) return '#a855f733';  // Purple with alpha
  if (backendId.includes('sonnet')) return '#6366f133'; // Indigo with alpha
  if (backendId.includes('haiku')) return '#22c55e33';  // Green with alpha
  if (backendId.includes('gpt')) return '#ef444433';    // Red with alpha
  return '#94a3b833';                                    // Slate with alpha
}

const sidebarStyle: React.CSSProperties = {
  position: 'relative', paddingLeft: 'var(--ui-activity-width, 46px)', boxSizing: 'border-box', minHeight: 0,
  width: 260,
  borderRight: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--theme-sidebar-bg, #f6f8fa)',
  flexShrink: 0,
  transition: 'width 0.2s ease',
};

// ★ 移动端：侧栏改为覆盖式抽屉，不挤占聊天区
const mobileSidebarStyle: React.CSSProperties = {
  paddingLeft: 46, boxSizing: 'border-box',
  position: 'fixed',
  top: 0,
  bottom: 0,
  left: 0,
  width: 'min(360px, calc(100vw - 32px))',
  zIndex: 1100,
  borderRight: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--theme-sidebar-solid, var(--theme-sidebar-bg, #f6f8fa))',
  boxShadow: '2px 0 16px rgba(0,0,0,0.35)',
};

const collapsedSidebarStyle: React.CSSProperties = {
  position: 'relative', width: 'calc(var(--ui-activity-width, 46px) + 1px)',
  borderRight: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  background: 'var(--theme-sidebar-bg, #f6f8fa)',
  flexShrink: 0,
  paddingTop: 12,
};

const toggleBtnStyle: React.CSSProperties = {
  width: 'var(--ui-control-height, 30px)',
  height: 'var(--ui-control-height, 30px)',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  background: 'transparent',
  color: 'var(--theme-text-muted, #656d76)',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  transition: 'all 0.15s ease',
};

const runningDotStyle: React.CSSProperties = {
  width: 6,
  height: 6,
  borderRadius: '50%',
  background: 'var(--theme-success, #2da44e)',
};

const viewTabStyle: React.CSSProperties = {
  minWidth: 32, height: 28, padding: '3px 9px', fontSize: 13, cursor: 'pointer', border: 'none',
  background: 'transparent', color: 'var(--theme-text-muted, #656d76)',
};
const viewTabActive: React.CSSProperties = {
  background: 'var(--theme-accent-bg, #0969da1a)', color: 'var(--theme-accent, #0969da)',
};

const newBtnStyle: React.CSSProperties = {
  width: 'var(--ui-control-height, 30px)',
  height: 'var(--ui-control-height, 30px)',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  background: 'transparent',
  color: 'var(--theme-text-muted, #656d76)',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  transition: 'all 0.15s ease',
};

const searchWrapStyle: React.CSSProperties = {
  height: 'var(--ui-search-height, 32px)',
  margin: '0 9px 7px',
  padding: '0 9px',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  border: '1px solid var(--theme-border, rgba(0,0,0,.12))',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-input-bg, rgba(255,255,255,.04))',
  color: 'var(--theme-text-muted, #656d76)',
};

const searchInputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: 'var(--theme-text, #e2e3ea)',
  fontSize: 12,
  fontFamily: 'inherit',
};

const searchClearStyle: React.CSSProperties = {
  width: 18,
  height: 18,
  padding: 0,
  border: 'none',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'transparent',
  color: 'var(--theme-text-muted, #656d76)',
  cursor: 'pointer',
  lineHeight: '16px',
};

const itemStyle: React.CSSProperties = {
  minHeight: 'var(--ui-session-height, 36px)',
  padding: 'var(--ui-session-padding, 5px 8px)',
  border: '1px solid transparent',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  cursor: 'pointer',
  marginBottom: 1,
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  transition: 'background 0.14s, box-shadow 0.14s, border-color 0.14s',
};

const sessionTitleStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 12.5,
  lineHeight: 1,
};

const compactActionsStyle: React.CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: 1,
};

const compactBackendStyle: React.CSSProperties = {
  maxWidth: 58,
  padding: '2px 5px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--theme-text, #1f2328)',
  fontSize: 9,
  lineHeight: '14px',
};

const completedDotStyle: React.CSSProperties = {
  width: 16,
  height: 16,
  padding: 0,
  border: 'none',
  borderRadius: '50%',
  background: '#ef4444',
  color: '#fff',
  cursor: 'pointer',
  fontSize: 9,
  fontWeight: 700,
  flexShrink: 0,
};

const groupSectionStyle: React.CSSProperties = {
  margin: '2px 0 5px',
};

const groupHeaderStyle: React.CSSProperties = {
  width: '100%',
  minHeight: 'var(--ui-group-height, 44px)',
  display: 'flex',
  alignItems: 'center',
  gap: 9,
  padding: '5px 7px 5px 6px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  border: '1px solid transparent',
  cursor: 'pointer',
  color: 'var(--theme-text, #e2e3ea)',
  background: 'transparent',
  fontFamily: 'inherit',
  textAlign: 'left',
  userSelect: 'none',
  transition: 'background .15s ease, border-color .15s ease, box-shadow .15s ease',
};

const groupChevronStyle: React.CSSProperties = {
  width: 20,
  height: 24,
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'var(--theme-text-muted, #656d76)',
};

const groupIconStyle: React.CSSProperties = {
  width: 28,
  height: 28,
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 'var(--ui-radius-sm, 2px)',
};

const groupTitleWrapStyle: React.CSSProperties = {
  minWidth: 0,
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 1,
};

const groupTitleStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--theme-text, #e2e3ea)',
  fontSize: 12.5,
  fontWeight: 650,
  lineHeight: 1.2,
};

const groupDescriptionStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--theme-text-muted, #656d76)',
  fontSize: 9.5,
  lineHeight: 1.15,
};

const groupCountStyle: React.CSSProperties = {
  minWidth: 18,
  padding: '0 2px',
  flexShrink: 0,
  textAlign: 'right',
  color: 'var(--theme-text-muted, #656d76)',
  fontSize: 10,
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
};

const groupSessionsStyle: React.CSSProperties = {
  margin: '2px 0 7px 20px',
  paddingLeft: 8,
  borderLeft: '1px solid var(--theme-border, rgba(127,127,127,.16))',
};

const showMoreBtnStyle: React.CSSProperties = {
  display: 'block',
  width: '100%',
  padding: '4px 0',
  fontSize: 10.5,
  color: 'var(--theme-accent, #7aa2f7)',
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  textAlign: 'center',
  marginBottom: 6,
};

const actionBtnStyle: React.CSSProperties = {
  width: 21,
  height: 21,
  borderRadius: 'var(--ui-radius-sm, 2px)',
  border: 'none',
  background: 'transparent',
  color: 'var(--theme-text-muted, #656d76)',
  fontSize: 13,
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
};

const renameInputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  fontSize: 13,
  fontFamily: 'inherit',
  background: 'var(--theme-input-bg, #ffffff)',
  border: '1px solid var(--theme-accent, #7aa2f7)',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  color: 'var(--theme-text, #e2e3ea)',
  padding: '2px 6px',
  outline: 'none',
  boxShadow: '0 0 0 2px var(--theme-accent-bg, rgba(122,162,247,0.15))',
};

const execBadgeStyle: React.CSSProperties = {
  fontSize: 9,
  padding: '2px 6px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  fontWeight: 600,
  color: 'var(--theme-accent, #0969da)',
  background: 'var(--theme-accent-bg, #0969da1a)',
  border: '1px solid var(--theme-accent, #0969da)',
  maxWidth: 96,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const backendBadgeStyle: React.CSSProperties = {
  fontSize: 9,
  padding: '2px 6px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  fontWeight: 500,
  color: 'var(--theme-text, #1f2328)',
  background: 'var(--theme-bg-tertiary, #eaeef2)',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
};

const codexAttachedBadgeStyle: React.CSSProperties = {
  ...backendBadgeStyle,
  color: '#d8b4fe',
  background: 'rgba(168, 85, 247, 0.14)',
  border: '1px solid rgba(168, 85, 247, 0.48)',
};

const codexSshBadgeStyle: React.CSSProperties = {
  ...backendBadgeStyle,
  color: '#67e8f9',
  background: 'rgba(6, 182, 212, 0.14)',
  border: '1px solid rgba(6, 182, 212, 0.48)',
};

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
  display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1400,
  padding: 'max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom))',
  boxSizing: 'border-box',
};

const confirmPanelStyle: React.CSSProperties = {
  boxSizing: 'border-box',
  maxHeight: 'calc(100dvh - 32px)',
  overflowY: 'auto',
  background: 'var(--theme-panel-solid, var(--theme-bg-secondary, #ffffff))',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.15))',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  padding: 24, width: '90%', maxWidth: 400,
  boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
};

const confirmBtnStyle: React.CSSProperties = {
  flex: 1, padding: 10, borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-error, #cf222e)', border: 'none',
  color: '#fff', fontSize: 14, fontWeight: 500, cursor: 'pointer',
};

const cancelBtnStyle: React.CSSProperties = {
  flex: 1, padding: 10, borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-bg-secondary, #f6f8fa)', border: '1px solid var(--theme-border, rgba(0,0,0,0.15))',
  color: 'var(--theme-text, #1f2328)', fontSize: 14, cursor: 'pointer',
};

const colorGridStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
  gap: 9,
};

const colorPresetStyle: React.CSSProperties = {
  height: 44,
  border: '1px solid var(--theme-border, rgba(0,0,0,.15))',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  cursor: 'pointer',
};

const destroyPathStyle: React.CSSProperties = {
  padding: '9px 10px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  border: '1px solid rgba(239,68,68,.28)',
  background: 'rgba(239,68,68,.07)',
  color: 'var(--theme-text, #e2e3ea)',
  fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
  fontSize: 11,
  lineHeight: 1.45,
  overflowWrap: 'anywhere',
};
