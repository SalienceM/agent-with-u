// 只在当前窗口暂存一次性随机票据。版本来源和草稿均由主窗口原生内存提供。
export const desktopTicketKey = 'awu:desktop-switch:ticket';
export const desktopId = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
