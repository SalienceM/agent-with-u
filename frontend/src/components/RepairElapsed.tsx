import React, { useEffect, useRef, useState } from 'react';
import type { MergeRepairState } from '../types/taskWorkspaces';

export function repairDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}时${Math.floor(seconds % 3600 / 60)}分${seconds % 60}秒`
    : seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
}

/** 只有服务端核对过的当前尝试才走本地时钟；每秒不读取业务状态。 */
export const RepairElapsed: React.FC<{ repair?: Partial<MergeRepairState>; live: boolean }> = ({ repair, live }) => {
  const base = repair?.durationMs ?? repair?.elapsedMs;
  const [elapsed, setElapsed] = useState(base);
  const latest = useRef(base), snapshotKey = useRef('');
  useEffect(() => {
    const key = JSON.stringify([base, repair?.requestId, repair?.lastObservedAt]);
    if (key !== snapshotKey.current) { snapshotKey.current = key; latest.current = base; setElapsed(base); }
    if (base == null || !live || repair?.timingState !== 'live') return;
    const anchor = performance.now();
    const start = latest.current ?? base;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => { clearInterval(timer); timer = undefined; };
    const visibility = () => { if (document.hidden) stop(); };
    if (!document.hidden) timer = setInterval(() => { latest.current = start + Math.max(0, performance.now() - anchor); setElapsed(latest.current); }, 1000);
    document.addEventListener('visibilitychange', visibility);
    return () => { stop(); document.removeEventListener('visibilitychange', visibility); };
  }, [base, live, repair?.timingState, repair?.requestId, repair?.lastObservedAt]);
  return <span aria-label="修复耗时" style={{ fontSize: 12, color: 'var(--theme-text-muted)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
    {base == null || !Number.isFinite(base) || base < 0 ? '耗时未记录' : `用时 ${repairDuration(elapsed ?? base)}${repair?.clockUnreliable ? '（系统时间变化）' : repair?.timingState === 'unknown' || (!live && repair?.timingState === 'live') ? '（截至上次核对）' : ''}`}
  </span>;
};
