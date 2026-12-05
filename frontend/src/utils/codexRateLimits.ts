export interface CodexRateWindow {
  kind: 'primary' | 'secondary';
  limitId: string;
  limitName: string;
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export type CodexRateLimits =
  | { status: 'ok'; windows: CodexRateWindow[]; fetchedAt: string }
  | { status: 'error'; code: string };

const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function readCodexRateLimits(value: any, backendId: string): CodexRateLimits {
  if (value?.status === 'error') return { status: 'error', code: String(value.code ?? 'unavailable') };
  if (value?.status !== 'ok' || value.backendId !== backendId || !Array.isArray(value.windows)) {
    return { status: 'error', code: 'unavailable' };
  }
  const windows: CodexRateWindow[] = [];
  for (const item of value.windows) {
    if (!['primary', 'secondary'].includes(item?.kind) || typeof item.usedPercent !== 'number'
      || !Number.isFinite(item.usedPercent) || item.usedPercent < 0 || item.usedPercent > 100) continue;
    windows.push({
      kind: item.kind, usedPercent: item.usedPercent,
      limitId: typeof item.limitId === 'string' ? item.limitId : '',
      limitName: typeof item.limitName === 'string' ? item.limitName : '',
      windowDurationMins: positiveInteger(item.windowDurationMins) ? item.windowDurationMins : null,
      resetsAt: positiveInteger(item.resetsAt) && item.resetsAt <= 8640000000000 ? item.resetsAt : null,
    });
  }
  return windows.length
    ? { status: 'ok', windows, fetchedAt: typeof value.fetchedAt === 'string' ? value.fetchedAt : '' }
    : { status: 'error', code: 'empty' };
}

export function rateWindowLabel(window: CodexRateWindow): string {
  const mins = window.windowDurationMins;
  if (!mins) return window.kind === 'primary' ? '主窗口' : '次窗口';
  if (mins % 1440 === 0) return `${mins / 1440} 天`;
  if (mins % 60 === 0) return `${mins / 60} 小时`;
  return `${mins} 分钟`;
}

export function remainingLabel(window: CodexRateWindow, now: number): string {
  if (window.resetsAt !== null && window.resetsAt * 1000 <= now) return '待更新';
  return `${Number((100 - window.usedPercent).toFixed(2))}%`;
}

/** 会话栏展示一个完整额度组。单独计量的模型或服务窗口在详情中分别列出。 */
export function mainRateWindows(windows: CodexRateWindow[]): CodexRateWindow[] {
  const preferred = windows.find(window => window.limitId === 'codex')
    ?? windows.find(window => !window.limitId && !window.limitName) ?? windows[0];
  return preferred ? windows.filter(window => window.limitId === preferred.limitId && window.limitName === preferred.limitName) : [];
}

export function rateLimitMessage(code: string): string {
  switch (code) {
    case 'forbidden': return '仅执行节点本机或 Relay 主用户可查看账户额度。';
    case 'unsupported': return '此 Codex 连接暂不支持读取账户额度。';
    case 'empty': return 'Codex 尚未返回账户额度窗口。';
    case 'auth': return '请核对执行节点上的 Codex 登录状态。';
    case 'timeout': return '读取 Codex 账户额度超时。';
    case 'offline': return '会话执行节点已离线。';
    case 'stale': return '会话或连接配置已更改，请刷新额度。';
    default: return '无法读取 Codex 账户额度，请检查执行节点连接及版本。';
  }
}
