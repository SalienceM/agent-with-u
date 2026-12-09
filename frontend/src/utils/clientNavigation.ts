import { uuid } from './uuid';

export interface NavigationIdentity { mode: 'local' | 'relay'; userId: string; realm?: string }
export const NAVIGATION_CHANGED = 'awu:client-navigation';
export const NAVIGATION_ERROR = 'awu:client-navigation-error';

/** 导航写入失败的实际原因；toast 文案与排查都依赖它，不能只报“未能保存”。 */
export type NavigationFailureKind = 'quota' | 'blocked' | 'size' | 'unknown';
export interface NavigationFailure {
  kind: NavigationFailureKind;
  key: string;
  bytes: number;
  detail: string;
  at: number;
}

const memory = new Map<string, string>();
const temporaryClients = new WeakMap<Storage, Map<string, string>>();
let failure: NavigationFailure | null = null;
export const navigationSaveFailed = (): boolean => failure !== null;
export const navigationFailure = (): NavigationFailure | null => failure;
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);

/** 同源存储被这些可重建的缓存占满时，导航快照应该优先保住。 */
const REBUILDABLE_KEYS = ['awu.sessionListCache.v1'];

function storage(): Storage | undefined { try { return window.localStorage; } catch { return undefined; } }

function classify(error: unknown): NavigationFailureKind {
  const name = String((error as { name?: unknown } | null)?.name || '');
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return 'quota';
  if (name === 'SecurityError') return 'blocked';
  return 'unknown';
}

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error ?? '');
}
function discardRebuildableCache(targetKey: string): boolean {
  if (REBUILDABLE_KEYS.includes(targetKey)) return false;
  try {
    const local = storage();
    if (!local) return false;
    for (const key of REBUILDABLE_KEYS) local.removeItem(key);
    return true;
  } catch { return false; }
}

export function navigationError(next?: Partial<NavigationFailure>): void {
  const value: NavigationFailure = { kind: 'unknown', key: '', bytes: 0, detail: '', at: Date.now(), ...next };
  // 同一类失败在恢复前只提示一次：导航每次变化都会重试写入，不能反复弹同一个 toast。
  const repeated = failure?.kind === value.kind;
  failure = value;
  try { console.warn('[awu] 导航状态保存失败', value); } catch { /* 非浏览器 */ }
  if (repeated) return;
  try { window.dispatchEvent(new CustomEvent(NAVIGATION_ERROR)); } catch { /* 非浏览器或存储被禁用 */ }
}
export function navigationScope(identity: NavigationIdentity): string {
  const clientKey = `awu-window-client-v1:${identity.userId}`;
  let client = memory.get(clientKey);
  const local = storage();
  try { if (local) client = local.getItem(clientKey) || temporaryClients.get(local)?.get(clientKey); } catch { /* 内存回退 */ }
  if (!validId(client)) {
    client = uuid(); memory.set(clientKey, client);
    try {
      if (!local) throw new DOMException('localStorage 不可用', 'SecurityError');
      local.setItem(clientKey, client);
    } catch (error) {
      if (local) { const entries = temporaryClients.get(local) || new Map<string, string>(); entries.set(clientKey, client); temporaryClients.set(local, entries); }
      navigationError({ kind: classify(error), key: clientKey, bytes: client.length, detail: describe(error) });
    }
  }
  let realm = identity.realm || '';
  if (!realm) { try { realm = window.location?.origin || ''; } catch { /* 单测 */ } }
  return `awu:navigation:v2:${encodeURIComponent(JSON.stringify([identity.mode, realm, identity.userId, client]))}`;
}
export function readNavigation(key: string): string | null {
  try { return memory.get(key) ?? storage()?.getItem(key) ?? null; } catch { return memory.get(key) ?? null; }
}
export function writeNavigation(key: string, value: string): boolean {
  if (value.length > 262144) {
    navigationError({ kind: 'size', key, bytes: value.length, detail: '导航快照超过单键上限 262144 字符' });
    return false;
  }
  const local = storage();
  try {
    if (!local) throw new DOMException('localStorage 不可用', 'SecurityError');
    local.setItem(key, value);
    memory.delete(key);
    failure = null;
    return true;
  } catch (first) {
    // 常见的“某个节点老是报”：该来源下会话列表缓存等可重建数据把配额占满。
    // 先清一次可重建缓存并重试；成功时只记日志，不再把用户吓一跳。
    if (local && discardRebuildableCache(key)) {
      try {
        local.setItem(key, value);
        memory.delete(key);
        failure = null;
        try { console.warn('[awu] 导航状态在清理可重建缓存后保存成功', { key, bytes: value.length }); } catch { /* 非浏览器 */ }
        return true;
      } catch (second) {
        memory.set(key, value);
        navigationError({ kind: classify(second), key, bytes: value.length, detail: describe(second) });
        return false;
      }
    }
    memory.set(key, value);
    navigationError({ kind: classify(first), key, bytes: value.length, detail: describe(first) });
    return false;
  }
}
// 每个分组单独写键，两个窗口同时操作不同节点不会以整表读改写覆盖彼此。
export function groupCollapsed(identity: NavigationIdentity, group: string): boolean {
  try { const row = JSON.parse(readNavigation(`${navigationScope(identity)}:group:${encodeURIComponent(group)}`) || 'null');
    return row?.version === 1 && row.collapsed === true;
  } catch { return false; }
}
export function saveGroupCollapsed(identity: NavigationIdentity, group: string, collapsed: boolean): boolean {
  if (!group || group.length > 1024) return false;
  const result = writeNavigation(`${navigationScope(identity)}:group:${encodeURIComponent(group)}`, JSON.stringify({ version: 1, collapsed }));
  try { window.dispatchEvent(new CustomEvent(NAVIGATION_CHANGED)); } catch { /* 单测 */ }
  return result;
}

export function navigationWindowId(identity: NavigationIdentity): string {
  let current = '';
  try {
    current = new URLSearchParams(window.location?.search || '').get('workbenchWindow')
      || window.sessionStorage.getItem(`awu-window-id-v1:${identity.userId}`) || '';
    if (!validId(current)) { current = uuid(); window.sessionStorage.setItem(`awu-window-id-v1:${identity.userId}`, current); }
  } catch { current = memory.get(`window:${navigationScope(identity)}`) || uuid(); memory.set(`window:${navigationScope(identity)}`, current); }
  return current;
}
export function isDetachedNavigation(): boolean {
  try { return new URLSearchParams(window.location?.search || '').get('sessionWindow') === '1'; } catch { return false; }
}
