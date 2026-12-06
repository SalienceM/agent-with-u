import type { BrowserPointerEvent, BrowserSurface, BrowserView } from '../types/sessionBrowser';
import { focusDetachedWindow, isDesktopWindow, openDetachedWindow, releaseDetachedWindow, watchDetachedWindowClose } from './detachedWindow';
import { uuid } from './uuid';

export const browserWindowId = new URLSearchParams(location.search).get('sessionBrowserWindow');
const actions = new Set(['open', 'frame', 'take', 'give', 'navigate', 'click', 'scroll', 'type', 'key']);
export interface BrowserWindowHandle { privateSession: boolean; focus(): Promise<void>; dock(): void }
const channelName = (id: string) => 'awu-browser-window-' + id;

// 独立窗口只借用原窗口的网页操作。原节点、Session、view 和写租约始终由原连接确定。
export function detachBrowser(source: BrowserSurface, privateSession: boolean, attached: () => void,
  finished: (error?: string) => void): BrowserWindowHandle {
  const id = uuid(), label = 'browser-' + id;
  const channel = new BroadcastChannel(channelName(id));
  let live = true, shown = false;
  let stopWatching: (() => void) | undefined;
  const off = source.onPointer(event => {
    if (shown) channel.postMessage({ kind: 'pointer', event });
  });
  const dock = (error?: string) => {
    if (!live) return;
    live = false; clearTimeout(timer); off(); stopWatching?.();
    window.removeEventListener('pagehide', leave);
    channel.postMessage({ kind: 'dock' }); channel.close();
    releaseDetachedWindow(label); finished(error);
  };
  const leave = () => dock();
  window.addEventListener('pagehide', leave);
  const timer = window.setTimeout(() => dock('独立窗口连接超时，网页已留在会话中。'), 15000);
  channel.onmessage = async ({ data }) => {
    if (!live) return;
    if (data?.kind === 'ready') {
      clearTimeout(timer);
      const css = getComputedStyle(document.querySelector('.app-root') || document.documentElement);
      const theme = Object.fromEntries(['--theme-bg', '--theme-bg-secondary', '--theme-text', '--theme-border',
        '--theme-accent', '--theme-text-muted'].map(key => [key, css.getPropertyValue(key)]).filter(([, v]) => v.trim()));
      channel.postMessage({ kind: 'init', zoom: source.zoom, privateSession, theme });
    } else if (data?.kind === 'shown' && !shown) {
      shown = true; attached();
    } else if (data?.kind === 'return') dock();
    else if (shown && data?.kind === 'zoom' && [75, 100, 125, 150, 200].includes(data.value)) source.setZoom(data.value);
    else if (shown && data?.kind === 'call' && Number.isSafeInteger(data.id) && actions.has(data.action)) {
      try {
        const result = await source.request(data.action, data.args);
        if (live) channel.postMessage({ kind: 'result', id: data.id, result });
      } catch (error) { if (live) channel.postMessage({ kind: 'result', id: data.id, error: String(error) }); }
    }
  };
  const reveal = async () => {
    if (isDesktopWindow()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_session_browser_window', { id });
    } else {
      await openDetachedWindow({ label, title: '会话浏览器', url: location.pathname + '?sessionBrowserWindow=' + id,
        width: 1040, height: 800, minWidth: 320, minHeight: 280 });
    }
  };
  void reveal().then(async () => {
    if (!live) return;
    const stop = await watchDetachedWindowClose(label, leave);
    if (live) stopWatching = stop; else stop();
  }).catch(error => dock(String(error)));
  return { privateSession, dock: leave, async focus() {
    if (isDesktopWindow()) return reveal();
    if (!await focusDetachedWindow(label)) dock();
  } };
}

export async function closeBrowserWindow() {
  if (isDesktopWindow()) {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().close();
  } else window.close();
}

export function connectBrowserWindow(id: string, initialized: (privateSession: boolean, theme: Record<string, string>) => void,
  ended: (message: string) => void) {
  const channel = new BroadcastChannel(channelName(id));
  const pointers = new Set<(event: BrowserPointerEvent) => void>();
  const pending = new Map<number, { resolve(v: BrowserView): void; reject(e: Error): void; timer: number }>();
  let seq = 0, live = true, ready = false;
  const timer = window.setTimeout(() => finish('原会话窗口未连接。'), 12000);
  function finish(message: string) {
    if (!live) return;
    live = false; clearTimeout(timer);
    window.removeEventListener('pagehide', leave);
    channel.postMessage({ kind: 'return' }); channel.close();
    pending.forEach(item => { clearTimeout(item.timer); item.reject(new Error(message)); });
    pending.clear(); pointers.clear(); ended(message);
  }
  const leave = () => finish('网页已收回原会话。');
  const surface: BrowserSurface = {
    zoom: 100, setZoom(value) { surface.zoom = value; if (live) channel.postMessage({ kind: 'zoom', value }); },
    onPointer(callback) { pointers.add(callback); return () => { pointers.delete(callback); }; },
    request(action, args) {
      if (!live || !ready) return Promise.reject(new Error('原会话窗口未连接'));
      const request = ++seq;
      return new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => { pending.delete(request); reject(new Error('原窗口未响应，请回到会话核对网页。')); }, 22500);
        pending.set(request, { resolve, reject, timer: timeout });
        channel.postMessage({ kind: 'call', id: request, action, args });
      });
    },
  };
  channel.onmessage = ({ data }) => {
    if (!live) return;
    if (data?.kind === 'init' && !ready) {
      clearTimeout(timer); ready = true; surface.zoom = data.zoom; initialized(data.privateSession, data.theme);
    } else if (data?.kind === 'dock') {
      leave(); void closeBrowserWindow().catch(() => {});
    } else if (data?.kind === 'pointer') pointers.forEach(cb => cb(data.event));
    else if (data?.kind === 'result') {
      const item = pending.get(data.id); if (!item) return;
      pending.delete(data.id); clearTimeout(item.timer);
      if (data.error) item.reject(new Error(data.error)); else item.resolve(data.result);
    }
  };
  window.addEventListener('pagehide', leave);
  channel.postMessage({ kind: 'ready' });
  return { surface, show() { if (live && ready) channel.postMessage({ kind: 'shown' }); }, leave };
}
