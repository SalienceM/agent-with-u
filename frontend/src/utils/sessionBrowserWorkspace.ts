import { useSyncExternalStore } from 'react';
import { api, onCurrentUserChanged, type CurrentUserProfile } from '../api';
import type { BrowserSurface, BrowserView } from '../types/sessionBrowser';
import { uuid } from './uuid';
import { canShowSession, privateSessionsShown, sessionVisibility, subscribeSessionVisibility } from './sessionVisibility';
import { detachBrowser, type BrowserWindowHandle } from './sessionBrowserWindow';

// 活页只绑定发起窗口的连接。面板可反复卸载，地址、Cookie、网页正文均不用落盘。
const pages = new Map<string, BrowserWorkspace>();
const listeners = new Set<() => void>();
let revision = 0;
const changed = () => { revision++; listeners.forEach(fn => fn()); };
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export function browserWorkspaceKey(user: CurrentUserProfile, executor?: string, session?: string | null): string {
  return session && executor ? JSON.stringify([user.mode, user.realm, user.userId, executor, session]) : '';
}

export function useBrowserWorkspace(key: string): BrowserWorkspace | undefined {
  useSyncExternalStore(subscribe, () => revision);
  return pages.get(key);
}

export function openBrowserWorkspace(key: string, executor: string, session: string): BrowserWorkspace {
  const existing = pages.get(key);
  if (existing) return existing;
  const workspace = new BrowserWorkspace(key, executor, session);
  pages.set(key, workspace); changed();
  return workspace;
}

export class BrowserWorkspace implements BrowserSurface {
  readonly view = uuid();
  zoom = 100;
  popup?: BrowserWindowHandle;
  detached = false;
  windowError = '';
  private opened = false;
  private opening?: Promise<BrowserView>;
  private closing?: Promise<void>;
  private cleanup: (() => void)[] = [];

  constructor(private key: string, private executor: string, private session: string) {
    const check = () => {
      const meta = api.peekSessionMeta(session);
      if (meta?.execKey !== executor) { this.dock(); return; }
      if (meta.isArchived || meta.isTrashed) this.forget();
      else if (!canShowSession(meta, privateSessionsShown()) || this.popup && this.popup.privateSession !== !!meta.isPrivate) this.dock();
    };
    this.cleanup.push(subscribeSessionVisibility(check), api.onSessionMetaChanged(session, check),
      api.onSessionUpdated(event => {
        if (event.execKey && event.execKey !== executor) return;
        if (event.type === 'session_deleted' && event.sessionId === session) this.forget();
        else if (event.sessionId === session || event.type === 'privacy_changed') check();
      }),
      onCurrentUserChanged((_profile, identityChanged) => { if (identityChanged) this.forget(); }));
  }

  request = (action: string, args?: Record<string, unknown>): Promise<BrowserView> => {
    if (pages.get(this.key) !== this || this.closing) return Promise.reject(new Error('会话浏览器已关闭'));
    if (action !== 'open') return api.sessionBrowser(this.session, this.executor, this.view, action, args);
    if (!this.opening) {
      this.opening = api.sessionBrowser(this.session, this.executor, this.view, this.opened ? 'resume' : 'open', { keepOnSwitch: true })
        .then(state => { this.opened = true; return state; }).finally(() => { this.opening = undefined; });
    }
    return this.opening;
  };

  setZoom = (value: number) => { this.zoom = value; };
  onPointer: BrowserSurface['onPointer'] = callback => api.onSessionBrowserPointer((event, executor) => {
    if (executor === this.executor && event.view === this.view && event.sessionId === this.session) callback(event);
  });

  detach = () => {
    if (this.popup) { void this.popup.focus().catch(this.showWindowError); return; }
    const meta = api.peekSessionMeta(this.session);
    if (meta?.execKey !== this.executor || !canShowSession(meta, privateSessionsShown()) || meta.isArchived || meta.isTrashed) {
      this.showWindowError(new Error('当前窗口无法显示此会话')); return;
    }
    try {
      this.windowError = '';
      this.popup = detachBrowser(this, sessionVisibility(meta) === 'private', () => {
        this.detached = true; changed();
      }, error => { this.popup = undefined; this.detached = false; this.windowError = error || ''; changed(); });
      changed();
    } catch (error) { this.showWindowError(error); }
  };
  dock = () => { this.popup?.dock(); };
  private showWindowError = (error: unknown) => { this.windowError = String(error); changed(); };
  private forget() {
    if (pages.get(this.key) !== this) return;
    this.dock(); this.cleanup.splice(0).forEach(off => off());
    pages.delete(this.key); changed();
  }
  close = (): Promise<void> => {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (this.opening) await this.opening.catch(() => {});
      if (pages.get(this.key) !== this) return;
      await api.sessionBrowser(this.session, this.executor, this.view, 'close');
      this.forget();
    })().finally(() => { this.closing = undefined; });
    return this.closing;
  };
}
