import type { ToolCall } from '../hooks/useChat';

const actionNames: Record<string, string> = {
  spawnAgent: '派发子代理', wait: '等待子代理', listAgents: '查询子代理',
  resumeAgent: '恢复子代理', closeAgent: '关闭子代理', interruptAgent: '中断子代理',
  sendInput: '发送输入', sendMessage: '发送消息', followupTask: '派发后续任务',
};
const childLabels: Record<string, string> = {
  pendingInit: '等待启动', running: '运行中', interrupted: '已中断', completed: '已完成',
  errored: '失败', shutdown: '已关闭', notFound: '未找到',
};
const actionLabels: Record<string, string> = {
  running: '进行中', inProgress: '进行中', done: '已完成', completed: '已完成',
  error: '失败', failed: '失败', interrupted: '已中断',
};
const activityStates: Record<string, string> = { started: 'running', interrupted: 'interrupted', completed: 'completed' };

function lookup(labels: Record<string, string>, key: unknown): string | undefined {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : undefined;
}

// 早期版本只保存了活动条目的白名单 JSON 和通用工具状态。
function oldObservation(tc: ToolCall) {
  if (tc.name !== '子代理活动') return;
  for (const value of [tc.output, tc.input]) {
    if (!value) continue;
    try {
      const item = JSON.parse(value);
      if (typeof item?.tool === 'string' || typeof item?.agentThreadId === 'string') return item;
    } catch { /* 部分旧记录缺少结构化数据。 */ }
  }
}

export function codexCollaborationCard(tc: ToolCall, live: boolean) {
  const old = tc.subagent ? undefined : oldObservation(tc);
  if (!old && !tc.subagent?.codexRole) return;
  const action = tc.subagent?.codexRole === 'action' || !!old?.tool;
  const agent = tc.subagent;
  const status = old ? (action ? old.status : lookup(activityStates, old.kind)) : tc.status;
  const pending = ['running', 'pendingInit', 'inProgress'].includes(status);
  let label = lookup(action ? actionLabels : childLabels, status) || '状态未知';
  if (pending && !live) label = action ? '未收到操作结果' : `最后观测为${label}`;
  const tool = old?.tool || tc.name;
  const path = agent?.agentPath || old?.agentPath;
  const id = agent?.taskId || old?.agentThreadId;
  const name = action ? lookup(actionNames, tool) || `子代理协作 · ${tool}` : `子代理 · ${path || id}`;
  const color = ['done', 'completed'].includes(status) ? '#3fb950'
    : ['error', 'failed', 'errored'].includes(status) ? '#f85149'
    : pending && live ? '#58a6ff' : '#888';
  let detail: string;
  if (!action) {
    detail = [id, agent?.model || old?.model, agent?.reasoningEffort || old?.reasoningEffort].filter(Boolean).join(' · ');
  } else if (old) {
    const targets = new Set<string>([...(Array.isArray(old.receiverThreadIds) ? old.receiverThreadIds : []),
      ...Object.keys(old.agentsStates || {})]);
    detail = [...targets].map(target => `${target} · ${lookup(childLabels, old.agentsStates?.[target]?.status) || '状态未知'}`).join('\n');
  } else {
    detail = tc.output || tc.input || '';
  }
  const prefix = 'codex-agent:';
  const suffix = ':' + id;
  const rootTurn = !action && tc.id?.startsWith(prefix) && tc.id.endsWith(suffix)
    ? tc.id.slice(prefix.length, -suffix.length) : '';
  return { name, label, color, running: pending && live, detail, rootTurn,
    child: !action && typeof id === 'string' ? id : '', path: typeof path === 'string' ? path : '' };
}

export type ChildCard = NonNullable<ReturnType<typeof codexCollaborationCard>>;
export interface ChildActivity { id: string; name: string; status?: string; detail?: string; at?: number }
export interface ChildDetail {
  status: string; message?: string; note?: string; task?: string; result?: string;
  actions?: ChildActivity[]; timeline?: ChildActivity[]; controlTurn?: string;
  turnStatus?: string; canSend?: boolean; canInterrupt?: boolean; relayPath?: string;
}
export function childActivityLabel(name: string): string {
  return lookup(actionNames, name) || lookup({
    commandExecution: '执行命令', fileChange: '修改文件', webSearch: '网页搜索', imageView: '查看图片',
    mcpToolCall: 'MCP 工具', dynamicToolCall: '工具调用', functionCallOutput: '工具结果', collabAgentToolCall: '代理协作',
    agentMessage: '进度消息', subAgentActivity: '子代理状态', imageGeneration: '生成图片', contextCompaction: '压缩上下文', sleep: '等待',
  }, name) || name;
}
export function childStatusLabel(status?: string): string {
  return lookup(actionLabels, status) || lookup(childLabels, status) || status || '';
}
