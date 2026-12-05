import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { CodexRateLimits } from '../utils/codexRateLimits';

const REFRESH_MS = 5 * 60_000;

export function useCodexRateLimits(sessionId: string, executor: string | undefined, backendId: string | undefined, scope: string, visible: boolean) {
  const [snapshot, setSnapshot] = useState<{ scope: string; limits: CodexRateLimits } | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!visible || !backendId || !executor) { setSnapshot(null); setBusy(false); return; }
    let connected = false, active = true, inFlight = false, connectionRevision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (!active || !connected || document.hidden || inFlight) return;
      clearTimeout(timer);
      inFlight = true;
      setBusy(true);
      const revision = connectionRevision;
      let result: CodexRateLimits;
      try { result = await api.codexSessionRateLimits(sessionId, executor, backendId, scope); }
      catch { result = { status: 'error', code: 'unavailable' }; }
      if (!active) return;
      inFlight = false;
      setBusy(false);
      if (revision !== connectionRevision) {
        if (connected) void read();
        return;
      }
      setSnapshot({ scope, limits: result });
      if (result.status === 'ok') {
        const now = Date.now();
        const resets = result.windows.map(w => (w.resetsAt ?? 0) * 1000).filter(time => time > now);
        timer = setTimeout(read, Math.min(REFRESH_MS, ...resets.map(time => time - now + 200)));
      }
    };
    const unsubscribe = api.onExecutorConnectionStatus(executor, value => {
      connected = value;
      connectionRevision++;
      clearTimeout(timer);
      setSnapshot(value ? null : { scope, limits: { status: 'error', code: 'offline' } });
      if (value) void read();
    });
    const visibilityChange = () => {
      if (document.hidden) clearTimeout(timer);
      else void read();
    };
    document.addEventListener('visibilitychange', visibilityChange);
    refresh.current = read;
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = () => {};
      document.removeEventListener('visibilitychange', visibilityChange);
      unsubscribe();
    };
  }, [sessionId, executor, backendId, scope, visible]);
  return { limits: visible && snapshot?.scope === scope ? snapshot.limits : null, busy, refresh: () => refresh.current() };
}
