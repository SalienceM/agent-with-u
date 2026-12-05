import { useEffect, useState } from 'react';
import { api, getCurrentUserProfile } from '../api';
import { useSessionVisibility } from './useSessionVisibility';

type Candidate = Awaited<ReturnType<typeof api.listCodexSessionRefs>>[number];

export function useCodexSessionReferences(active: boolean, session: string | null | undefined, executor: string | undefined, query: string) {
  const reveal = useSessionVisibility();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; rows: Candidate[] }>();
  const user = getCurrentUserProfile();
  const key = active && session && executor ? JSON.stringify([user.mode, user.realm, user.userId, executor, session, query, reveal, revision]) : '';
  useEffect(() => {
    if (!active) return;
    return api.onSessionUpdated(event => {
      if ((!event.execKey || event.execKey === executor) && (event.type === 'privacy_changed' || event.type === 'session_deleted'
        || event.summary?.isTrashed !== undefined)) setRevision(n => n + 1);
    });
  }, [active, executor]);
  useEffect(() => {
    setResult(undefined);
    if (!key || !session || !executor) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      const rows = await api.listCodexSessionRefs(session, executor, query, reveal).catch(() => []);
      if (current) setResult({ key, rows });
    }, 220);
    return () => { current = false; clearTimeout(timer); };
  }, [key, session, executor, query, reveal]);
  return { rows: result?.key === key ? result.rows : [], loading: !!key && result?.key !== key };
}
