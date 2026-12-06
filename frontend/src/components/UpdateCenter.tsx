import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, getExecutors, onExecStatus,
  type ExecutorInfo, type NodeUpdateStatus,
} from '../api';
import { observeNodeUpdate, updateRequestId } from '../utils/nodeUpdateObservation';

const UPDATE_FEED_KEY = 'awu.updateFeed.v1';

interface FeedDraft {
  manifestUrl: string;
  channel: string;
  requireSignature: boolean;
}

type NodeAction = 'checking' | 'updating' | 'cancelling';
type FeedbackTone = 'success' | 'info' | 'warning' | 'error';

interface ActionFeedback {
  tone: FeedbackTone;
  message: string;
}

const emptyFeed: FeedDraft = { manifestUrl: '', channel: 'stable', requireSignature: false };

function loadFeed(): FeedDraft {
  try {
    const value = JSON.parse(localStorage.getItem(UPDATE_FEED_KEY) || '{}');
    return {
      manifestUrl: String(value?.manifestUrl || ''),
      channel: String(value?.channel || 'stable'),
      requireSignature: !!value?.requireSignature,
    };
  } catch {
    return emptyFeed;
  }
}

function saveFeed(value: FeedDraft): void {
  try { localStorage.setItem(UPDATE_FEED_KEY, JSON.stringify(value)); } catch { /* */ }
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 || unit === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

function phaseLabel(status?: NodeUpdateStatus): string {
  switch (status?.phase) {
    case 'checking': return '检查中';
    case 'current': return '已是最新';
    case 'stale': return '远端清单过期';
    case 'available': return '可更新';
    case 'downloading': return '下载中';
    case 'staged': return '已校验，待安装';
    case 'installing': return '安装/重启中';
    case 'installed': return '安装完成';
    case 'cancelled': return '已取消';
    case 'error': return '失败';
    default: return '未检查';
  }
}

function phaseColor(status?: NodeUpdateStatus): string {
  switch (status?.phase) {
    case 'current': case 'installed': return '#3fb950';
    case 'available': case 'staged': return '#58a6ff';
    case 'checking': case 'downloading': case 'installing': return '#d29922';
    case 'stale': return '#f0883e';
    case 'error': return '#f85149';
    default: return 'var(--theme-text-muted)';
  }
}

function feedbackIcon(tone: FeedbackTone): string {
  switch (tone) {
    case 'success': return '✓';
    case 'info': return '↑';
    case 'warning': return '!';
    case 'error': return '×';
  }
}

function feedbackToneStyle(tone: FeedbackTone): React.CSSProperties {
  switch (tone) {
    case 'success': return { color: '#3fb950', borderColor: 'rgba(63,185,80,.42)', background: 'rgba(46,160,67,.12)' };
    case 'info': return { color: '#58a6ff', borderColor: 'rgba(88,166,255,.42)', background: 'rgba(56,139,253,.12)' };
    case 'warning': return { color: '#d29922', borderColor: 'rgba(210,153,34,.45)', background: 'rgba(187,128,9,.13)' };
    case 'error': return { color: '#f85149', borderColor: 'rgba(248,81,73,.45)', background: 'rgba(248,81,73,.12)' };
  }
}

const sleep = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));

const BusySpinner: React.FC = () => <span className="awu-status-spin" aria-hidden="true" style={spinnerStyle} />;

function feedbackForStatus(status: NodeUpdateStatus): ActionFeedback {
  if (status.phase === 'available') {
    return { tone: 'info', message: `发现 ${status.release?.version || '可用更新'}` };
  }
  if (status.phase === 'current') return { tone: 'success', message: '已是最新版本' };
  if (status.phase === 'stale') return { tone: 'warning', message: '远端清单比当前版本旧' };
  if (status.phase === 'error') return { tone: 'error', message: status.error || status.message || '检查失败' };
  return { tone: 'success', message: status.message || '检查已完成' };
}

export const UpdateCenter: React.FC = () => {
  const [executors, setExecutors] = useState<ExecutorInfo[]>(() => getExecutors());
  const [statuses, setStatuses] = useState<Record<string, NodeUpdateStatus>>({});
  const [feed, setFeed] = useState<FeedDraft>(() => loadFeed());
  const [signatureKey, setSignatureKey] = useState('');
  const [busyNodes, setBusyNodes] = useState<Set<string>>(new Set());
  const [nodeActions, setNodeActions] = useState<Record<string, NodeAction | undefined>>({});
  const [nodeFeedback, setNodeFeedback] = useState<Record<string, ActionFeedback | undefined>>({});
  const [globalBusy, setGlobalBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState<ActionFeedback | null>(null);
  const [notice, setNotice] = useState('');
  const mountedRef = useRef(true);
  const actionLocks = useRef(new Set<string>());
  const batchLock = useRef(false);
  const feedSeededRef = useRef(Boolean(feed.manifestUrl.trim()));

  const updateStatus = useCallback((key: string, value: NodeUpdateStatus) => {
    if (!mountedRef.current) return;
    setStatuses((current) => ({ ...current, [key]: value }));
  }, []);

  const updateStatusError = useCallback((key: string, error: unknown) => {
    if (!mountedRef.current) return;
    // 连接错误不是节点任务失败；保留最后一次可信状态。
    setNodeFeedback(current => ({ ...current, [key]: {
      tone: 'warning', message: `暂未确认：${error instanceof Error ? error.message : String(error)}`,
    } }));
  }, []);

  const markInstalling = useCallback((key: string) => {
    if (!mountedRef.current) return;
    setStatuses((current) => {
      const status = current[key];
      if (!status) return current;
      return {
        ...current,
        [key]: { ...status, phase: 'installing', busy: true, message: '安装并重启中' },
      };
    });
  }, []);

  const updateBusy = useCallback((key: string, value: boolean) => {
    if (!mountedRef.current) return;
    if (!value && actionLocks.current.has(key)) return;
    setBusyNodes((current) => {
      const next = new Set(current);
      if (value) next.add(key); else next.delete(key);
      return next;
    });
  }, []);

  const updateNodeAction = useCallback((key: string, value?: NodeAction) => {
    if (!mountedRef.current) return;
    setNodeActions((current) => ({ ...current, [key]: value }));
  }, []);

  const updateNodeFeedback = useCallback((key: string, value?: ActionFeedback) => {
    if (!mountedRef.current) return;
    setNodeFeedback((current) => ({ ...current, [key]: value }));
  }, []);

  const refresh = useCallback(async (nodes = getExecutors()) => {
    const online = nodes.filter((node) => node.connected);
    const resolved = await Promise.all(online.map(async (node) => {
      try {
        const status = await api.nodeUpdateStatus(node.key);
        updateStatus(node.key, status);
        return { node, status };
      } catch (error) {
        updateStatusError(node.key, error);
        return null;
      }
    }));
    if (!feedSeededRef.current) {
      const available = resolved.filter((item): item is NonNullable<typeof item> => !!item);
      const preferred = available.find((item) => item.node.isHome && item.status.config.manifestUrl)
        || available.find((item) => item.node.key === 'local' && item.status.config.manifestUrl)
        || available.find((item) => item.status.config.manifestUrl);
      if (preferred) {
        feedSeededRef.current = true;
        setFeed((current) => current.manifestUrl.trim() ? current : {
          manifestUrl: preferred.status.config.manifestUrl,
          channel: preferred.status.config.channel || 'stable',
          requireSignature: preferred.status.config.requireSignature,
        });
      }
    }
    return {
      online: online.length,
      succeeded: resolved.filter(Boolean).length,
      failed: resolved.filter((item) => !item).length,
    };
  }, [updateStatus, updateStatusError]);

  const refreshFromButton = async () => {
    if (refreshing || globalBusy) return;
    setRefreshing(true);
    setRefreshFeedback(null);
    try {
      const result = await refresh();
      setRefreshFeedback(result.failed
        ? { tone: 'warning', message: `已刷新 ${result.succeeded} 个，${result.failed} 个失败` }
        : { tone: 'success', message: `已刷新 ${result.succeeded} 个在线节点` });
    } catch (error) {
      setRefreshFeedback({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const initial = getExecutors();
    setExecutors(initial);
    void refresh(initial);
    const unsubscribe = onExecStatus(() => {
      const next = getExecutors();
      setExecutors(next);
      void refresh(next);
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    saveFeed(feed);
  }, [feed]);

  const onlineNodes = useMemo(() => executors.filter((node) => node.connected), [executors]);

  const manifestUrl = feed.manifestUrl.trim();
  const requireFeed = () => {
    if (!manifestUrl) throw new Error('请先填写版本清单 URL（可使用七牛云/CDN HTTPS 地址）');
  };

  const configureNode = async (node: ExecutorInfo) => {
    requireFeed();
    const result = await api.nodeUpdateConfigure(node.key, {
      manifestUrl,
      channel: feed.channel.trim() || 'stable',
      requireSignature: feed.requireSignature,
      ...(feed.requireSignature && signatureKey ? { signatureKey } : {}),
      ...(!feed.requireSignature ? { clearSignatureKey: true } : {}),
    });
    if (result.status !== 'ok') throw new Error(result.message || '保存更新源失败');
  };

  const configureAll = async () => {
    if (batchLock.current || actionLocks.current.size) return;
    batchLock.current = true;
    setGlobalBusy(true);
    setNotice('');
    try {
      requireFeed();
      const results = await Promise.allSettled(onlineNodes.map(configureNode));
      const failures = results.filter((item) => item.status === 'rejected');
      if (failures.length) {
        throw new Error(`${onlineNodes.length - failures.length} 个节点已保存，${failures.length} 个失败；失败节点可能不是当前 Relay 用户的主节点`);
      }
      setSignatureKey('');
      setNotice(`更新源已保存到 ${onlineNodes.length} 个在线节点。`);
      await refresh(onlineNodes);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      batchLock.current = false;
      setGlobalBusy(false);
    }
  };

  const checkNode = async (node: ExecutorInfo): Promise<NodeUpdateStatus> => {
    requireFeed();
    updateBusy(node.key, true);
    updateNodeAction(node.key, 'checking');
    updateNodeFeedback(node.key, undefined);
    try {
      // “一键更新”同时把当前控制端的 feed 写入目标节点；以后人在目标机上
      // 打开同一页面时无需重新配置，也避免 beta/stable 通道不一致。
      await configureNode(node);
      const status = await api.nodeUpdateCheck(node.key, manifestUrl);
      updateStatus(node.key, status);
      updateNodeFeedback(node.key, feedbackForStatus(status));
      return status;
    } catch (error) {
      updateStatusError(node.key, error);
      updateNodeFeedback(node.key, {
        tone: 'error', message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      updateBusy(node.key, false);
      updateNodeAction(node.key, undefined);
    }
  };

  const observe = (node: ExecutorInfo, kind: 'stage' | 'apply', requestId: string) => observeNodeUpdate({
    read: () => api.nodeUpdateStatus(node.key), kind, requestId,
    receive: status => updateStatus(node.key, status),
    waiting: message => updateNodeFeedback(node.key, { tone: 'warning', message }),
    active: () => mountedRef.current,
  });

  const stageNode = async (node: ExecutorInfo, checked: NodeUpdateStatus): Promise<NodeUpdateStatus> => {
    updateBusy(node.key, true);
    updateNodeAction(node.key, 'updating');
    try {
      const requestId = (checked.updateProtocol || 0) >= 2 ? updateRequestId() : '';
      let started: NodeUpdateStatus;
      try {
        started = await api.nodeUpdateStage(node.key, manifestUrl, checked.artifact?.id || '', false,
          requestId, checked.selectionFingerprint || '');
      } catch (error) {
        updateNodeFeedback(node.key, { tone: 'warning', message: '提交回复未收到，正在核对原下载。' });
        if (!requestId) throw new Error('旧节点无法核对下载请求，请刷新状态；没有自动重发。');
        started = await observe(node, 'stage', requestId);
      }
      updateStatus(node.key, started);
      const staged = ['checking', 'downloading'].includes(started.phase)
        ? await observe(node, 'stage', requestId) : started;
      if (staged.phase !== 'staged') throw new Error(staged.error || staged.message || '下载尚未完成');
      return staged;
    } finally {
      updateBusy(node.key, false);
      updateNodeAction(node.key, undefined);
    }
  };

  const applyNode = async (node: ExecutorInfo, staged: NodeUpdateStatus) => {
    updateBusy(node.key, true);
    updateNodeAction(node.key, 'updating');
    try {
      if (staged.phase !== 'staged') throw new Error('请先完成下载校验');
      const requestId = (staged.updateProtocol || 0) >= 2 ? updateRequestId() : '';
      let result;
      try {
        result = await api.nodeUpdateApply(node.key, requestId, staged.stageRequestId || '');
      } catch {
        if (!requestId) throw new Error('安装回复未收到，请刷新状态核对；没有重复安装。');
        const reconciled = await observe(node, 'apply', requestId);
        if (!['installing', 'installed'].includes(reconciled.phase) || reconciled.applyFailed) {
          throw new Error(reconciled.error || reconciled.message || '安装未完成');
        }
        return;
      }
      if (result.status !== 'restarting') throw new Error(result.message || '节点未进入重启流程');
      markInstalling(node.key);
    } finally {
      updateBusy(node.key, false);
      updateNodeAction(node.key, undefined);
    }
  };

  const oneClickNode = async (node: ExecutorInfo) => {
    if (batchLock.current || actionLocks.current.has(node.key)) return;
    actionLocks.current.add(node.key);
    updateBusy(node.key, true);
    setNotice('');
    try {
      const current = await api.nodeUpdateStatus(node.key);
      updateStatus(node.key, current);
      if (current.phase === 'installing') {
        setNotice('原安装正在交接或等待结果，请刷新状态核对。');
        return;
      }
      if (current.phase === 'downloading' && current.busy) {
        const staged = await observe(node, 'stage', current.stageRequestId || '');
        if (staged.phase !== 'staged') throw new Error(staged.error || staged.message || '下载尚未完成');
        if (window.confirm(`${node.label} 的 ${staged.release?.version || '更新'} 已校验，是否安装并重启？`)) await applyNode(node, staged);
        return;
      }
      if (current.phase === 'staged') {
        if (window.confirm(`${node.label} 的 ${current.release?.version || '更新'} 已校验，是否安装并重启？`)) await applyNode(node, current);
        return;
      }
      const checked = await checkNode(node);
      if (!checked.available) {
        setNotice(checked.phase === 'stale'
          ? `${node.label} 的远端清单比本机版本更旧；请先刷新 CDN 或重新切换发布清单。`
          : `${node.label} 已是最新版本。`);
        return;
      }
      const target = checked.release?.version || '新版本';
      if (!window.confirm(`将 ${node.label} 更新到 ${target}。节点会短暂离线并自动重启，是否继续？`)) return;
      const staged = await stageNode(node, checked);
      if (!mountedRef.current) return;
      await applyNode(node, staged);
      setNotice(`${node.label} 已进入安装重启流程。`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      actionLocks.current.delete(node.key);
      updateBusy(node.key, false);
    }
  };

  const checkOnlyNode = async (node: ExecutorInfo) => {
    if (batchLock.current || actionLocks.current.has(node.key)) return;
    actionLocks.current.add(node.key);
    try { await checkNode(node); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { actionLocks.current.delete(node.key); updateBusy(node.key, false); }
  };

  const updateAll = async () => {
    if (batchLock.current || actionLocks.current.size) return;
    batchLock.current = true;
    setGlobalBusy(true);
    setNotice('');
    try {
      requireFeed();
      if (!onlineNodes.length) throw new Error('当前没有在线执行节点');
      const checks = await Promise.allSettled(onlineNodes.map(async (node) => ({ node, status: await checkNode(node) })));
      const dockerWithoutUpdater = checks.flatMap((item) => (
        item.status === 'fulfilled'
          && item.value.status.runtime === 'docker'
          && item.value.status.dockerUpdaterAvailable === false
          ? [item.value]
          : []
      ));
      const available = checks.flatMap((item) => (
        item.status === 'fulfilled'
          && item.value.status.available
          && !(item.value.status.runtime === 'docker' && item.value.status.dockerUpdaterAvailable === false)
          ? [item.value]
          : []
      ));
      const staleNodes = checks.flatMap((item) => (
        item.status === 'fulfilled' && item.value.status.phase === 'stale'
          ? [item.value.node]
          : []
      ));
      const checkFailures = checks.filter((item) => item.status === 'rejected').length;
      if (!available.length) {
        if (dockerWithoutUpdater.length) {
          throw new Error(`${dockerWithoutUpdater.length} 个 Docker 节点尚未启动升级器；请先用新版 Compose 手动重建一次`);
        }
        if (staleNodes.length) {
          throw new Error(
            `${staleNodes.length} 个节点发现远端清单比本机更旧；这通常表示 CDN 缓存未刷新或 stable manifest 没有切换成功`,
          );
        }
        if (checkFailures) throw new Error(`${checkFailures} 个节点检查失败，其余节点已是最新版本`);
        setNotice('所有在线节点都已是最新版本。');
        return;
      }
      if (!window.confirm(
        `将先并行下载并校验 ${available.length} 个节点的更新，再逐个安装重启。控制端所在的本机最后更新。是否继续？`,
      )) return;

      const stages = await Promise.allSettled(available.map(async ({ node, status }) => ({ node, status: await stageNode(node, status) })));
      const staged = stages.flatMap((item) => (
        item.status === 'fulfilled' && item.value.status.phase === 'staged' ? [item.value] : []
      ));
      const stageFailures = stages.length - staged.length;
      // 控制端本机必须最后退出，否则尚未下发的远端安装命令会丢失。
      staged.sort((left, right) => Number(left.node.key === 'local') - Number(right.node.key === 'local'));
      let applied = 0;
      for (const { node, status } of staged) {
        try {
          if (!mountedRef.current) break;
          await applyNode(node, status);
          applied += 1;
          await sleep(350);
        } catch (error) {
          updateStatusError(node.key, error);
        }
      }
      setNotice(
        `${applied} 个节点已进入安装重启流程`
        + (stageFailures ? `，${stageFailures} 个节点下载/校验失败` : '')
        + (dockerWithoutUpdater.length ? `，跳过 ${dockerWithoutUpdater.length} 个升级器离线的 Docker 节点` : '')
        + '。',
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      batchLock.current = false;
      setGlobalBusy(false);
    }
  };

  const cancelNode = async (node: ExecutorInfo) => {
    updateBusy(node.key, true);
    updateNodeAction(node.key, 'cancelling');
    try {
      updateStatus(node.key, await api.nodeUpdateCancel(node.key));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      updateBusy(node.key, false);
      updateNodeAction(node.key, undefined);
    }
  };

  return (
    <div style={cardStyle}>
      <style>{`@keyframes awu-update-spin { to { transform: rotate(360deg); } }`}</style>
      <div style={headingRowStyle}>
        <div>
          <div style={titleStyle}>节点在线更新</div>
          <div style={descriptionStyle}>
            单节点一键更新；也可从当前控制端并行暂存、逐台重启全部节点。制品直接由目标节点从对象存储下载。
          </div>
        </div>
        <div style={refreshActionsStyle}>
          {refreshFeedback && (
            <span role="status" style={{ ...feedbackBadgeStyle, ...feedbackToneStyle(refreshFeedback.tone) }}>
              {feedbackIcon(refreshFeedback.tone)} {refreshFeedback.message}
            </span>
          )}
          <button type="button" aria-busy={refreshing} style={{
            ...smallButtonStyle, ...(refreshing ? activeBusyButtonStyle : {}),
          }} disabled={globalBusy || refreshing} onClick={() => void refreshFromButton()}>
            {refreshing ? <><BusySpinner /> 正在刷新…</> : refreshFeedback ? '再次刷新' : '刷新状态'}
          </button>
        </div>
      </div>

      <div style={feedGridStyle}>
        <label style={fieldStyle}>
          <span>版本清单 URL</span>
          <input
            value={feed.manifestUrl}
            onChange={(event) => setFeed({ ...feed, manifestUrl: event.target.value })}
            placeholder="https://cdn.example.com/agentwithu/stable/manifest.json"
            style={inputStyle}
          />
        </label>
        <label style={{ ...fieldStyle, flex: '0 1 120px' }}>
          <span>通道</span>
          <input
            value={feed.channel}
            onChange={(event) => setFeed({ ...feed, channel: event.target.value })}
            placeholder="stable"
            style={inputStyle}
          />
        </label>
      </div>
      <div style={securityRowStyle}>
        <label style={checkStyle}>
          <input
            type="checkbox"
            checked={feed.requireSignature}
            onChange={(event) => setFeed({ ...feed, requireSignature: event.target.checked })}
          />
          强制校验 HMAC-SHA256 清单签名
        </label>
        {feed.requireSignature && (
          <input
            type="password"
            value={signatureKey}
            onChange={(event) => setSignatureKey(event.target.value)}
            placeholder="签名密钥（留空保留节点原密钥）"
            autoComplete="off"
            style={{ ...inputStyle, flex: '1 1 220px' }}
          />
        )}
      </div>
      <div style={buttonRowStyle}>
        <button type="button" style={smallButtonStyle} disabled={globalBusy || !onlineNodes.length} onClick={() => void configureAll()}>
          保存更新源到在线节点
        </button>
        <button type="button" style={primaryButtonStyle} disabled={globalBusy || !onlineNodes.length} onClick={() => void updateAll()}>
          {globalBusy ? '批量处理中…' : `更新全部在线节点（${onlineNodes.length}）`}
        </button>
      </div>

      <div style={nodeListStyle}>
        {executors.map((node) => {
          const status = statuses[node.key];
          const nodeAction = nodeActions[node.key];
          const feedback = nodeFeedback[node.key];
          const checkInProgress = nodeAction === 'checking' || status?.phase === 'checking' && !!status.busy;
          const updateInProgress = nodeAction === 'updating' || status?.phase === 'installing';
          const cancelInProgress = nodeAction === 'cancelling';
          const nodeBusy = globalBusy || busyNodes.has(node.key) || !!status?.busy || !!nodeAction;
          const downloaded = Number(status?.downloadedBytes || 0);
          const total = Number(status?.totalBytes || 0);
          const progress = total > 0 ? Math.min(100, Math.round(downloaded / total * 100)) : 0;
          const dockerUpdaterMissing = status?.runtime === 'docker' && status.dockerUpdaterAvailable === false;
          return (
            <div key={node.key} style={nodeRowStyle}>
              <div style={nodeMainStyle}>
                <div style={nodeTitleRowStyle}>
                  <strong style={{ color: 'var(--theme-text)', fontSize: 12 }}>{node.label}</strong>
                  {node.key === 'local' && <span style={tagStyle}>当前设备</span>}
                  {node.isHome && <span style={tagStyle}>默认</span>}
                  <span style={{ ...tagStyle, color: node.connected ? '#3fb950' : '#8b949e' }}>
                    {node.connected ? '在线' : '离线'}
                  </span>
                  {status?.runtime === 'docker' && (
                    <span style={{
                      ...tagStyle,
                      color: status.dockerUpdaterAvailable ? '#3fb950' : '#f85149',
                    }}>
                      Docker · {status.dockerUpdaterAvailable ? '升级器在线' : '升级器离线'}
                    </span>
                  )}
                </div>
                <div style={metaStyle}>
                  {status ? `${status.platform}/${status.arch} · 当前 ${status.current?.version || 'unknown'}` : '尚未读取版本'}
                  {status?.release?.version ? ` · 目标 ${status.release.version}` : ''}
                  {status?.artifact ? ` · ${status.artifact.target}/${status.artifact.kind}` : ''}
                </div>
                <div style={{ ...metaStyle, color: phaseColor(status) }}>
                  {phaseLabel(status)}{status?.message ? ` · ${status.message}` : ''}
                  {status?.error ? ` · ${status.error}` : ''}
                </div>
                {status?.phase === 'downloading' && (
                  <div style={progressTrackStyle} title={`${formatBytes(downloaded)} / ${formatBytes(total)}`}>
                    <div style={{ ...progressBarStyle, width: `${progress}%` }} />
                  </div>
                )}
              </div>
              <div style={nodeActionsStyle}>
                {feedback && (
                  <span role="status" style={{ ...feedbackBadgeStyle, ...feedbackToneStyle(feedback.tone) }} title={feedback.message}>
                    {feedbackIcon(feedback.tone)} {feedback.message}
                  </span>
                )}
                {status?.artifact?.url && (
                  <a href={status.artifact.url} target="_blank" rel="noopener noreferrer" style={linkStyle}>
                    下载安装包
                  </a>
                )}
                {status?.phase === 'downloading' ? (
                  <>
                  <button type="button" style={nodePrimaryButtonStyle}
                    disabled={!node.connected || globalBusy || busyNodes.has(node.key)} onClick={() => void oneClickNode(node)}>
                    {busyNodes.has(node.key) ? '正在跟进更新…' : status.busy ? '继续跟进更新' : '继续下载'}
                  </button>
                  <button type="button" style={{ ...smallButtonStyle, ...(cancelInProgress ? activeBusyButtonStyle : {}) }}
                    disabled={!node.connected || cancelInProgress} onClick={() => void cancelNode(node)}>
                    {cancelInProgress ? <><BusySpinner /> 暂停中…</> : '暂停下载'}
                  </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button" aria-busy={checkInProgress} style={{
                        ...smallButtonStyle, ...(checkInProgress ? activeBusyButtonStyle : {}),
                      }}
                      disabled={!node.connected || nodeBusy || !manifestUrl}
                      onClick={() => void checkOnlyNode(node)}
                    >{checkInProgress
                        ? <><BusySpinner /> 检查中…</>
                        : feedback ? '再次检查' : '检查'}</button>
                    <button
                      type="button" aria-busy={updateInProgress} style={{
                        ...nodePrimaryButtonStyle, ...(updateInProgress ? activeBusyButtonStyle : {}),
                      }}
                      disabled={!node.connected || nodeBusy || !manifestUrl || dockerUpdaterMissing}
                      title={dockerUpdaterMissing
                        ? '该 Docker 节点尚未启动 awu-updater；先在宿主机用新版 Compose 手动重建一次'
                        : undefined}
                      onClick={() => void oneClickNode(node)}
                    >{updateInProgress ? <><BusySpinner /> 更新中…</> : status?.phase === 'staged' ? '安装已下载更新'
                      : ['error', 'cancelled'].includes(status?.phase || '') ? '继续 / 重新更新' : '一键更新'}</button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {notice && <div style={noticeStyle}>{notice}</div>}
      <div style={footnoteStyle}>
        更新清单和安装命令由发布者生成；每个制品必须带 SHA-256。任意格式通过 install.program + args 安装，参数不会经过 Shell。
        Docker 节点只接受 target=docker、kind=docker-bundle 的镜像包，由隔离的 awu-updater 健康检查并在失败时回滚。
        共享执行节点只有本机或 Relay 主用户可发起更新。七牛云只需提供可访问的 HTTPS/CDN URL；安装包链接仍可手工下载。
      </div>
    </div>
  );
};

const cardStyle: React.CSSProperties = {
  marginBottom: 12, padding: 14, border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'color-mix(in srgb, var(--theme-bg-secondary) 74%, transparent)',
};
const headingRowStyle: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 };
const refreshActionsStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 7, flexWrap: 'wrap' };
const titleStyle: React.CSSProperties = { color: 'var(--theme-text)', fontSize: 13, fontWeight: 650 };
const descriptionStyle: React.CSSProperties = { marginTop: 4, color: 'var(--theme-text-muted)', fontSize: 10.5, lineHeight: 1.5 };
const feedGridStyle: React.CSSProperties = { display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 12 };
const fieldStyle: React.CSSProperties = { flex: '1 1 300px', display: 'grid', gap: 5, color: 'var(--theme-text-muted)', fontSize: 10.5 };
const inputStyle: React.CSSProperties = {
  minWidth: 0, padding: '7px 9px', boxSizing: 'border-box', borderRadius: 'var(--ui-radius-sm, 2px)',
  border: '1px solid var(--theme-border)', background: 'var(--theme-input-bg)', color: 'var(--theme-text)',
  fontSize: 11, outline: 'none', fontFamily: 'inherit',
};
const securityRowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 9 };
const checkStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 7, color: 'var(--theme-text-muted)', fontSize: 10.5 };
const buttonRowStyle: React.CSSProperties = { display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', marginTop: 10 };
const smallButtonStyle: React.CSSProperties = {
  minHeight: 29, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  padding: '6px 9px', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-input-bg)', color: 'var(--theme-text)', fontSize: 10.5, cursor: 'pointer', fontFamily: 'inherit',
};
const activeBusyButtonStyle: React.CSSProperties = {
  color: 'var(--theme-accent)', borderColor: 'var(--theme-accent)', background: 'var(--theme-accent-bg)', cursor: 'wait',
};
const spinnerStyle: React.CSSProperties = {
  width: 12, height: 12, flex: '0 0 auto', display: 'inline-block', boxSizing: 'border-box',
  border: '2px solid currentColor', borderRightColor: 'transparent', borderRadius: '50%',
  animation: 'awu-update-spin .72s linear infinite',
};
const feedbackBadgeStyle: React.CSSProperties = {
  maxWidth: 230, minHeight: 24, display: 'inline-flex', alignItems: 'center', gap: 5,
  boxSizing: 'border-box', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  padding: '4px 8px', border: '1px solid', borderRadius: 'var(--ui-radius-sm, 2px)', fontSize: 9.5, fontWeight: 650,
};
const primaryButtonStyle: React.CSSProperties = {
  ...smallButtonStyle, background: 'var(--theme-accent-bg)', borderColor: 'var(--theme-accent)', color: 'var(--theme-accent)', fontWeight: 650,
};
const nodePrimaryButtonStyle: React.CSSProperties = { ...primaryButtonStyle, whiteSpace: 'nowrap' };
const nodeListStyle: React.CSSProperties = { marginTop: 12, border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', overflow: 'hidden' };
const nodeRowStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap',
  padding: '10px 11px', borderBottom: '1px solid var(--theme-border)', background: 'var(--theme-input-bg)',
};
const nodeMainStyle: React.CSSProperties = { flex: '1 1 320px', minWidth: 0 };
const nodeTitleRowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' };
const tagStyle: React.CSSProperties = { padding: '1px 5px', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', color: 'var(--theme-text-muted)', fontSize: 8.5 };
const metaStyle: React.CSSProperties = { marginTop: 4, color: 'var(--theme-text-muted)', fontSize: 9.5, lineHeight: 1.4, overflowWrap: 'anywhere' };
const nodeActionsStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' };
const linkStyle: React.CSSProperties = { color: 'var(--theme-accent)', fontSize: 10, textDecoration: 'none', padding: '5px 2px' };
const progressTrackStyle: React.CSSProperties = { height: 4, marginTop: 7, overflow: 'hidden', borderRadius: 2, background: 'color-mix(in srgb, var(--theme-border) 70%, transparent)' };
const progressBarStyle: React.CSSProperties = { height: '100%', borderRadius: 2, background: 'var(--theme-accent)', transition: 'width .2s ease' };
const noticeStyle: React.CSSProperties = { marginTop: 10, padding: '8px 9px', borderLeft: '2px solid var(--theme-accent)', background: 'var(--theme-accent-bg)', color: 'var(--theme-text)', fontSize: 10.5, lineHeight: 1.5 };
const footnoteStyle: React.CSSProperties = { marginTop: 10, color: 'var(--theme-text-muted)', fontSize: 9.5, lineHeight: 1.55 };

export default UpdateCenter;
