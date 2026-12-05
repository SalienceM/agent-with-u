import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getCurrentUserProfile, getExecutors, onCurrentUserChanged, onExecStatus, type ExecutorInfo } from '../api';
import { notificationVisible, type NotificationCategory, type NotificationPage, type NotificationSummary } from '../types/notifications';

export interface NotificationNode extends ExecutorInfo {
  sessionFilter: string; generation: number;
  pages: Partial<Record<NotificationCategory, NotificationPage>>; loading: boolean; error: string; unsupported?: boolean;
  counts: Record<NotificationCategory, number>; unread: number; readThrough?: string;
}
let jobs = 0;
const queue: Array<() => void> = [];
async function bounded<T>(work: () => Promise<T>): Promise<T> {
  if (jobs >= 2) await new Promise<void>(resolve => queue.push(resolve));
  else jobs++;
  try { return await work(); }
  finally { const next = queue.shift(); if (next) next(); else jobs--; }
}
const emptyCounts = () => ({ action: 0, running: 0, result: 0 });

// 离线时保留原页。窗口改变可见范围后，只能对已缓存且仍可见的条目计数。
function projectOfflineNode(node: NotificationNode, sessionFilter: string): NotificationNode {
  const sessions = new Set<string>(JSON.parse(sessionFilter));
  const counts = emptyCounts(), pages: NotificationNode['pages'] = {};
  let unread = 0;
  for (const category of ['action', 'running', 'result'] as const) {
    const page = node.pages[category];
    if (!page) continue;
    const items = page.items.filter(row => notificationVisible(row, sessions));
    counts[category] = items.length;
    unread += items.filter(row => row.unread).length;
    pages[category] = { ...page, items, nextCursor: null };
  }
  return { ...node, pages, counts, unread, loading: false };
}
// 主窗口依赖边界；隔离浏览器可使用内存节点，不连接用户 Backend。
export const notificationRuntime = { getExecutors, getCurrentUserProfile, onCurrentUserChanged, onExecStatus };

/** 一个主窗口控制器，节点级摘要查询；不挂载业务详情或轮询 Session。 */
export function useNotifications(filters: ReadonlyMap<string, string>) {
  const [nodes, setNodes] = useState<NotificationNode[]>([]);
  const [owner, setOwner] = useState(notificationRuntime.getCurrentUserProfile().userId);
  const epoch = useRef(0), current = useRef(nodes); current.current = nodes;
  const visible = useRef(filters); visible.current = filters;
  const generation = useRef(0), refreshFilters = useRef<() => void>();
  const pending = useRef(new Map<string, Promise<void>>());
  const dirty = useRef(new Set<string>()), capabilities = useRef(new Set<string>());
  const update = useCallback((key: string, fn: (row: NotificationNode) => NotificationNode) => {
    setNodes(old => { const next = old.map(row => row.key === key ? fn(row) : row); current.current = next; return next; });
  }, []);
  const readRef = useRef<(key: string, category?: NotificationCategory, more?: boolean, refresh?: boolean) => Promise<void>>();
  const read = useCallback(async (key: string, category: NotificationCategory = 'action', more = false, refresh = false) => {
    const identity = epoch.current, user = notificationRuntime.getCurrentUserProfile().userId;
    const node = current.current.find(row => row.key === key);
    if (!node?.connected || node.sessionFilter !== (visible.current.get(key) || '[]')) return;
    const requestKey = `${node.generation}:${identity}:${category}`;
    if (pending.current.has(requestKey)) { if (!more) dirty.current.add(requestKey); return pending.current.get(requestKey); }
    const cursor = more ? node.pages[category]?.nextCursor : '';
    if (more && !cursor) return;
    update(key, row => ({ ...row, loading: true, error: '' }));
    const valid = () => epoch.current === identity && notificationRuntime.getCurrentUserProfile().userId === user
      && node.sessionFilter === (visible.current.get(key) || '[]') && current.current.some(row => row.generation === node.generation);
    const work = bounded(async () => {
      if (!valid()) return;
      try {
        if (!capabilities.current.has(key)) {
          const caps = await api.notificationCapabilities(key);
          if (!valid()) return;
          if (caps.version !== 1 || !caps.sessionFilter) throw new Error('此节点通知未汇总');
          capabilities.current.add(key);
        }
        const page = await api.notificationList(key, category, cursor || '', refresh, JSON.parse(node.sessionFilter));
        if (!valid()) return;
        update(key, row => {
          const items = more ? [...(row.pages[category]?.items || []), ...page.items] : page.items;
          const merged = [...new Map(items.map(item => [item.id, item])).values()];
          const readWindow = new Set(merged.filter(item => !item.unread).slice(-200).map(item => item.id));
          return { ...row, error: '', unsupported: false, counts: page.counts, unread: page.unread, readThrough: page.readThrough,
            pages: { ...row.pages, [category]: { ...page, items: category === 'result' ? merged.filter(item => item.unread || readWindow.has(item.id)) : merged } } };
        });
      } catch (cause) {
        if (!valid()) return;
        const error = String(cause);
        update(key, row => ({ ...row, error: /Unknown method|未汇总|not found/i.test(error) ? '此节点通知未汇总，请从原会话处理' : `通知读取失败：${error}`,
          unsupported: /Unknown method|未汇总|not found/i.test(error) }));
      }
    }).finally(() => {
      pending.current.delete(requestKey);
      const reread = dirty.current.delete(requestKey);
      if (!valid()) return;
      update(key, row => ({ ...row, loading: [...pending.current.keys()].some(value => value.startsWith(`${node.generation}:`)) }));
      if (reread) void readRef.current?.(key, category);
    });
    pending.current.set(requestKey, work);
    return work;
  }, [update]);
  readRef.current = read;
  useEffect(() => {
    epoch.current++; pending.current.clear(); dirty.current.clear(); capabilities.current.clear();
    const refreshRoster = () => {
      const before = current.current;
      const next = notificationRuntime.getExecutors().map(info => {
        const sessionFilter = visible.current.get(info.key) || '[]';
        const old = before.find(row => row.key === info.key && (!info.connected || row.sessionFilter === sessionFilter));
        return { ...(old || { sessionFilter, generation: ++generation.current, pages: {}, loading: false, error: '', counts: emptyCounts(), unread: 0 }), ...info };
      });
      current.current = next; setNodes(next);
      for (const node of next) if (node.connected && !before.find(old => old.generation === node.generation)?.connected) void read(node.key);
    };
    refreshFilters.current = refreshRoster;
    current.current = []; setNodes([]); refreshRoster();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const invalidate = (executor: string) => {
      if (timers.has(executor)) return;
      timers.set(executor, setTimeout(() => {
        timers.delete(executor);
        const categories = Object.keys(current.current.find(row => row.key === executor)?.pages || {}) as NotificationCategory[];
        for (const category of categories.length ? categories : ['action'] as NotificationCategory[]) void read(executor, category);
      }, 100));
    };
    const off = api.onNotificationUpdated(invalidate), offExec = notificationRuntime.onExecStatus(refreshRoster);
    const offUser = notificationRuntime.onCurrentUserChanged(profile => { epoch.current++; current.current = []; setNodes([]); setOwner(profile.userId); });
    const visibility = () => { if (!document.hidden) current.current.forEach(node => invalidate(node.key)); };
    document.addEventListener('visibilitychange', visibility);
    const offSession = api.onSessionUpdated(value => {
      if (/deleted|destroyed|access|owner/.test(value.type || '')) {
        epoch.current++; pending.current.clear(); dirty.current.clear();
        for (const node of current.current) {
          update(node.key, row => ({ ...row, pages: {}, loading: false, counts: emptyCounts(), unread: 0 })); invalidate(node.key);
        }
      }
    });
    return () => { epoch.current++; off(); offExec(); offUser(); offSession(); timers.forEach(clearTimeout); document.removeEventListener('visibilitychange', visibility); };
  }, [owner, read, update]);
  useEffect(() => { refreshFilters.current?.(); }, [filters]);
  const markRead = async (key: string, rows: NotificationSummary[]) => {
    const identity = epoch.current, user = notificationRuntime.getCurrentUserProfile().userId;
    const sessionFilter = current.current.find(node => node.key === key)?.sessionFilter;
    const items = rows.flatMap(row => [{ id: row.id, revision: row.attentionRevision }, ...(row.relatedNotifications || [])]);
    // 每个批次绑定看到的修订，过程中收到新状态也不能一并标记。
    for (let offset = 0; offset < items.length; offset += 100) {
      if (epoch.current !== identity || notificationRuntime.getCurrentUserProfile().userId !== user) throw new Error('通知身份已变化');
      if (sessionFilter !== (visible.current.get(key) || '[]')) throw new Error('通知可见范围已变化');
      await api.notificationMarkRead(key, items.slice(offset, offset + 100));
    }
  };
  const projected = nodes.flatMap(node => {
    const filter = filters.get(node.key) || '[]';
    if (node.sessionFilter === filter) return [node];
    return node.connected ? [] : [projectOfflineNode(node, filter)];
  });
  const markAllRead = async (node: NotificationNode) => {
    const identity = epoch.current;
    const valid = () => epoch.current === identity && owner === notificationRuntime.getCurrentUserProfile().userId
      && node.sessionFilter === (visible.current.get(node.key) || '[]')
      && current.current.some(row => row.generation === node.generation && row.connected);
    await bounded(async () => {
      if (!valid() || !node.readThrough) throw new Error('通知范围已变化，请刷新');
      await api.notificationMarkAllRead(node.key, node.readThrough, JSON.parse(node.sessionFilter));
    });
    if (valid()) {
      const categories = Object.keys(current.current.find(row => row.key === node.key)?.pages || {}) as NotificationCategory[];
      await Promise.all(categories.map(category => read(node.key, category)));
    }
  };
  return { nodes: projected, read, markRead, markAllRead, owner };
}
