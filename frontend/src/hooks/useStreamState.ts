/**
 * StreamStateManager: 全局流式状态管理器
 *
 * 问题：当用户切换 session 时，正在流式输出的 session 的中间状态会丢失。
 *
 * 解决方案：
 * - 创建全局单例，存储每个 session 的流式累积状态
 * - 收到 streamDelta 时，更新对应 session 的状态
 * - 切换 session 时，从全局状态恢复流式状态
 */

import type { ChatMessage, ToolCall, ContentBlock } from './useChat';
import { ScopedStreamStates } from '../utils/scopedStreamStates';

// 流式状态
export interface StreamState {
  messageId: string | null;
  text: string;
  error?: string;
  thinking: string;
  toolCalls: ToolCall[];
  contentBlocks: ContentBlock[];
  streamStart: number;
  isStreaming: boolean;
}

// 创建空的流式状态
function createEmptyState(): StreamState {
  return {
    messageId: null,
    text: '',
    error: '',
    thinking: '',
    toolCalls: [],
    contentBlocks: [],
    streamStart: 0,
    isStreaming: false,
  };
}

// 全局流式状态存储
const streamStates = new ScopedStreamStates<StreamState>();
export const configureStreamIdentity = (key: (session: string, executor?: string) => string) => streamStates.configure(key);

export function clearAllStreamStates(): void { streamStates.clear(); }
export function restoreStreamState(session: string, value: unknown, executor?: string): StreamState {
  const row = value as StreamState;
  if (!row || typeof row !== 'object' || Object.keys(row).some(key => !Object.keys(createEmptyState()).includes(key))
    || !(row.messageId === null || typeof row.messageId === 'string') || typeof row.text !== 'string'
    || typeof row.thinking !== 'string' || !Array.isArray(row.toolCalls) || !Array.isArray(row.contentBlocks)
    || (row.error !== undefined && typeof row.error !== 'string')
    || typeof row.isStreaming !== 'boolean' || !Number.isFinite(row.streamStart)
    || JSON.stringify(row).length > 4 * 1024 * 1024) throw new Error('无效的流恢复状态');
  const restored = structuredClone(row); streamStates.set(session, restored, executor); return restored;
}

// 获取或创建 session 的流式状态
export function getStreamState(sessionId: string, executor?: string): StreamState {
  let state = streamStates.get(sessionId, executor);
  if (!state) {
    state = createEmptyState();
    streamStates.set(sessionId, state, executor);
  }
  return state;
}

// 清除 session 的流式状态
export function clearStreamState(sessionId: string, executor?: string): void {
  streamStates.delete(sessionId, executor);
}

/**
 * 全局 stream 路由：把所有 streamDelta 无差别灌进 streamStates Map。
 *
 * 这是「多 session 并发流」能工作的前提——之前只有当前活动 session 的
 * useChat hook 在订阅,非活动 session 的 text_delta/tool_* 全被丢弃,
 * 切回去就只剩个空壳。装一个全局订阅者后:无论 UI 显示的是哪个 session,
 * 后台所有 session 的流都会持续累积进 Map,切回去能从 Map 水合恢复。
 *
 * 注意调用时机:必须在任何 useChat hook 挂载之前注册(在 main.tsx 里 createRoot 之前调用),
 * 否则 useChat 的订阅者先注册,callback 先被调用,会读到尚未更新的旧状态。
 *
 * 传 api 进来是为了避免 useStreamState ← api ← useChat ← useStreamState 的循环 import。
 */
let _routerInstalled = false;
export function installGlobalStreamRouter(
  api: { onStreamDelta: (cb: (delta: any) => void) => () => void },
): void {
  if (_routerInstalled) return;
  _routerInstalled = true;
  api.onStreamDelta((delta: any) => {
    if (delta && delta.type !== 'workbench_snapshot' && typeof delta.sessionId === 'string' && delta.sessionId) {
      processStreamDelta(delta.sessionId, delta);
    }
  });
}

// 重置流式累积器（消息完成时调用）
// 注意：此函数已弃用，不再调用。状态会在下一次 initStreamMessage 时自动覆盖。
// 保留此函数仅用于 session 清理等特殊场景。
export function resetStreamAccumulators(sessionId: string): void {
  const state = streamStates.get(sessionId);
  if (state) {
    state.text = '';
    state.error = '';
    state.thinking = '';
    state.toolCalls = [];
    state.contentBlocks = [];
    state.messageId = null;
    state.isStreaming = false;
  }
}

// 清除 session 的流式状态（用于 session 删除等场景）
export function clearStreamStateForSession(sessionId: string): void {
  clearStreamState(sessionId);
}

// 初始化新的流式消息
export function initStreamMessage(sessionId: string, messageId: string): void {
  const state = getStreamState(sessionId);
  state.messageId = messageId;
  state.text = '';
  state.error = '';
  state.thinking = '';
  state.toolCalls = [];
  state.contentBlocks = [];
  state.streamStart = Date.now();
  state.isStreaming = true;
}

// 处理 streamDelta，更新流式状态
export function processStreamDelta(sessionId: string, delta: any): {
  messagesUpdated: boolean;
  state: StreamState;
} {
  const state = getStreamState(sessionId, delta.executor);
  const mid = delta.messageId;

  // 如果是新消息，初始化状态
  if (state.messageId !== mid && delta.type !== 'done') {
    state.messageId = mid;
    state.text = '';
    state.error = '';
    state.thinking = '';
    state.toolCalls = [];
    state.contentBlocks = [];
    state.streamStart = Date.now();
    state.isStreaming = true;
  }

  // 辅助：将所有 running 工具标记为 done
  const finishRunningTools = () => {
    const now = Date.now();
    let changed = false;
    const updated = state.toolCalls.map((tc) => {
      if (tc.status === 'running' && !tc.subagent?.codexRole) {
        changed = true;
        return { ...tc, status: 'done', duration: tc.startTime ? now - tc.startTime : undefined };
      }
      return tc;
    });
    if (changed) state.toolCalls = updated;
    return changed ? updated : null;
  };

  // 保留“文本 → 工具 → 文本”的真实到达顺序。message.content 继续维护
  // 完整正文（用于持久化/复制），每个 text block 则只保存自己的片段。
  const appendText = (text: string) => {
    if (!text) return;
    state.text += text;
    const last = state.contentBlocks[state.contentBlocks.length - 1];
    if (last?.type === 'text') {
      state.contentBlocks = [
        ...state.contentBlocks.slice(0, -1),
        { ...last, text: (last.text || '') + text },
      ];
    } else {
      state.contentBlocks = [...state.contentBlocks, { type: 'text', text }];
    }
  };

  switch (delta.type) {
    case 'text_delta': {
      appendText(delta.text || '');
      finishRunningTools();
      break;
    }

    case 'thinking': {
      state.thinking += delta.text || '';
      if (!state.contentBlocks.some(b => b.type === 'thinking')) {
        state.contentBlocks = [...state.contentBlocks, { type: 'thinking' }];
      }
      break;
    }

    case 'tool_start': {
      // ★ 仅把"顶层"工具（无 parentToolUseId）计入 finishRunningTools 的判断；
      // 子 agent 内部工具不会阻塞父工具显示，因为父 Task 工具仍然 running。
      finishRunningTools();
      const parentToolUseId = delta.toolCall?.parentToolUseId || undefined;
      const tc: ToolCall = {
        id: delta.toolCall?.id || '',
        name: delta.toolCall?.name || 'unknown',
        input: delta.toolCall?.input || '',
        status: 'running',
        startTime: Date.now(),
        ...(delta.toolCall?.subagent ? { subagent: delta.toolCall.subagent } : {}),
        ...(parentToolUseId ? { parentToolUseId } : {}),
      };
      const exists = tc.id && state.toolCalls.some((t) => t.id === tc.id);
      state.toolCalls = exists
        ? state.toolCalls.map((t) =>
            t.id === tc.id ? { ...t, input: tc.input || t.input } : t
          )
        : [...state.toolCalls, tc];
      // ★ 只有顶层工具才进 contentBlocks；子 agent 内部工具通过 parentToolUseId 挂到父 Task 节点下
      if (!exists && !parentToolUseId) {
        state.contentBlocks = [
          ...state.contentBlocks,
          { type: 'tool', toolIndex: state.toolCalls.length - 1 },
        ];
      }
      break;
    }

    case 'tool_input': {
      const inputDelta = delta.toolCall?.inputDelta || '';
      const tid = delta.toolCall?.id || '';
      if (inputDelta) {
        // ★ 按 id 精确定位；父/子 agent 交织时不能用数组末尾
        let index = tid ? state.toolCalls.findIndex(tool => tool.id === tid) : -1;
        if (index < 0) index = state.toolCalls.length - 1;
        if (index >= 0) {
          const updated = state.toolCalls.slice();
          const tool = updated[index];
          updated[index] = { ...tool, input: (tool.input || '') + inputDelta };
          state.toolCalls = updated;
        }
      }
      break;
    }

    case 'subagent_start':
    case 'subagent_progress':
    case 'subagent_done': {
      const sub = delta.subagent || {};
      const parentId = sub.parentToolUseId;
      if (parentId && sub.codexRole === 'agent') {
        const { parentToolUseId, ...snapshot } = sub;
        const index = state.toolCalls.findIndex(tc => tc.id === parentToolUseId && tc.subagent?.codexRole === 'agent');
        const card: ToolCall = { id: parentToolUseId, name: '子代理', status: snapshot.status, subagent: snapshot };
        if (index < 0) {
          // 异步子线程通知不切断主回答中正在流式输出的 Markdown 段落。
          const blocks = [...state.contentBlocks];
          const insertAt = blocks.length && blocks[blocks.length - 1].type === 'text' ? blocks.length - 1 : blocks.length;
          blocks.splice(insertAt, 0, { type: 'tool', toolIndex: state.toolCalls.length });
          state.contentBlocks = blocks;
          state.toolCalls = [...state.toolCalls, card];
        } else {
          state.toolCalls = state.toolCalls.map((tc, i) => i === index ? card : tc);
        }
        break;
      }
      if (parentId) {
        state.toolCalls = state.toolCalls.map((tc) => {
          if (tc.id !== parentId) return tc;
          const merged = { ...(tc.subagent || {}), ...sub };
          // 从 payload 中剥离 parentToolUseId，它已经在 ToolCall 本身用不到
          delete (merged as any).parentToolUseId;
          let next: ToolCall = { ...tc, subagent: merged };
          if (delta.type === 'subagent_done') {
            const subStatus = sub.status || 'completed';
            next.status = subStatus === 'failed' ? 'error' : 'done';
            if (tc.startTime && next.duration === undefined) {
              next.duration = Date.now() - tc.startTime;
            }
          }
          return next;
        });
      }
      break;
    }

    case 'tool_result': {
      const resultId = delta.toolCall?.id || '';
      const output = delta.toolCall?.output || '';
      const status = delta.toolCall?.status || 'done';
      const durationFromBackend = delta.toolCall?.duration;
      const diffData = delta.toolCall?.diff;
      const images = delta.toolCall?.images;

      let matched = false;
      state.toolCalls = state.toolCalls.map((tc) => {
        if (resultId && tc.id === resultId) {
          matched = true;
          const duration = durationFromBackend ?? (tc.startTime ? Date.now() - tc.startTime : undefined);
          return { ...tc, output, status, duration, ...(images ? { images } : {}), ...(diffData ? { diff: diffData } : {}) };
        }
        return tc;
      });

      // Fallback: 更新最后一个 running 工具
      if (!matched) {
        const lastRunningIdx = state.toolCalls.reduceRight(
          (found, tc, i) => (found === -1 && tc.status === 'running' && !tc.subagent?.codexRole ? i : found),
          -1
        );
        if (lastRunningIdx >= 0) {
          const tc = state.toolCalls[lastRunningIdx];
          const duration = durationFromBackend ?? (tc.startTime ? Date.now() - tc.startTime : undefined);
          state.toolCalls = [
            ...state.toolCalls.slice(0, lastRunningIdx),
            { ...tc, output, status, duration, ...(images ? { images } : {}), ...(diffData ? { diff: diffData } : {}) },
            ...state.toolCalls.slice(lastRunningIdx + 1),
          ];
        }
      }
      break;
    }

    case 'done': {
      if (state.messageId === mid && typeof delta.error === 'string' && delta.error) state.error = delta.error;
      const now = Date.now();
      state.toolCalls = state.toolCalls.map((tc) => {
        if (tc.status === 'running' && tc.startTime && !tc.subagent?.codexRole) {
          return {
            ...tc,
            status: 'done',
            duration: now - tc.startTime,
            output: tc.output || '(completed)',
          };
        }
        return tc;
      });
      state.isStreaming = false;
      break;
    }

    case 'error': {
      // error 是诊断帧，不是生命周期终态。CLI / app-server 可能先报告一次
      // 可恢复的网络错误，随后仍在同一 turn 中继续输出；只有显式 done 才能
      // 释放主链路并触发下一条序列任务。
      state.isStreaming = true;
      // 诊断不能拼进模型的 Markdown，未闭合代码块/表格会吞掉提示。
      state.error = typeof delta.error === 'string' && delta.error ? delta.error : '未知错误';
      break;
    }
  }

  return { messagesUpdated: true, state };
}

// 构建流式消息（用于更新 UI）
export function buildStreamingMessage(state: StreamState, baseMessage: ChatMessage): ChatMessage {
  return {
    ...baseMessage,
    content: state.text,
    error: state.error || undefined,
    thinking: state.thinking || undefined,
    toolCalls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
    contentBlocks: state.contentBlocks.length > 0 ? state.contentBlocks : undefined,
    streaming: state.isStreaming,
    waitingForFirstDelta: false,
    elapsed: state.streamStart ? Date.now() - state.streamStart : undefined,
  };
}
