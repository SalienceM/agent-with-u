import React, { useState, useCallback, useEffect, useRef, memo, useMemo } from 'react';
import { formatCodexFileCitations, markdownToHtml } from '../utils/markdown';
import { observeInlineDiagrams } from '../utils/inlineDiagrams';
import { parseWorkspaceSessionLink } from '../utils/workspaceTools';
import { suggestedSlashCommand } from '../utils/skillCommands';
import { api, getSessionExecKey, loadSkillImageDataUrl } from '../api';
import type { CurrentUserProfile } from '../api';
import type { ChatMessage, ToolCall, ContentBlock, SubagentInfo } from '../hooks/useChat';
import { shouldKeepChatMessage } from '../utils/chatMessageVisibility';
import { codexCollaborationCard } from '../utils/codexCollaboration';
import type { ChildCard } from '../utils/codexCollaboration';
import { CodexChildPanel } from './CodexChildPanel';
import { DiffView, type DiffData } from './DiffView';
import { TextAttachmentPreview } from './TextAttachmentPreview';
import { KitDelegationBadge } from './KitDelegationFeedback';
import { OpinionReferencePreview } from './OpinionReferencePreview';
import { ImageLightbox } from './ImageLightbox';
import { AppModalPortal } from './AppModalPortal';
import { citationRelativePath, resolveFileLink, type FileCitationLocation, type ResolvedFileLink } from '../utils/fileFocus';
import { loadWorkspaceImageDataUrl, workspaceImageTarget } from '../utils/workspaceImages';
import { VisualizeCard } from './VisualizeCard';
import { trialDelivery } from '../utils/developmentTrial';
import { DevelopmentTrialAction } from './DevelopmentTrials';
import {
  TTS_STATE_EVENT,
  toggleSpeech,
  type SpeechState,
  type SpeechStatus,
} from '../utils/tts';

function formatMessageTime(timestamp: number): string {
  const epoch = timestamp > 100_000_000_000 ? timestamp : timestamp * 1000;
  return new Date(epoch).toLocaleTimeString('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function formatMessageDateTime(timestamp: number): string {
  const epoch = timestamp > 100_000_000_000 ? timestamp : timestamp * 1000;
  return new Date(epoch).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

// ── 注入全局动画样式 ──
if (typeof document !== 'undefined' && !document.getElementById('msg-bubble-css')) {
  const style = document.createElement('style');
  style.id = 'msg-bubble-css';
  style.textContent = `
    @keyframes cursor-blink { 0%,100%{opacity:1} 50%{opacity:0} }
    @keyframes spin { to{transform:rotate(360deg)} }
    @keyframes pulse { 0%,100%{opacity:0.6} 50%{opacity:0.3} }
    @keyframes dots {
      0%, 20% { content: '.'; }
      40% { content: '..'; }
      60%, 100% { content: '...'; }
    }
    @keyframes msgSlideIn {
      from { opacity: 0; transform: translateY(10px) scale(0.98); }
      to   { opacity: 1; transform: translateY(0)    scale(1); }
    }
    @keyframes cursorGlow {
      0%,100% { opacity: 1; }
      50%     { opacity: 0.15; }
    }
    /* ── 气泡内图片约束 ── */
    .msg-content img {
      max-width: 100%;
      height: auto;
      border-radius: var(--ui-radius-sm, 2px);
      display: block;
      cursor: zoom-in;
      margin: 4px 0;
    }
    /* ── 懒加载图片样式 ── */
    .msg-content img.lazy,
    .msg-content img[loading="lazy"] {
      opacity: 0;
      transition: opacity 0.3s ease;
    }
    .msg-content img.lazy.loaded,
    .msg-content img[loading="lazy"].loaded {
      opacity: 1;
    }
    .md-image-loading,
    .md-image-error {
      min-width: 160px;
      min-height: 54px;
      width: fit-content;
      max-width: 100%;
      margin: 6px 0;
      padding: 10px 12px;
      border: 1px solid var(--theme-border, rgba(128,128,128,0.25));
      border-radius: var(--ui-radius-sm, 2px);
      background: var(--theme-bg-tertiary, rgba(128,128,128,0.08));
      color: var(--theme-text-muted, #656d76);
      font-size: 12px;
      line-height: 1.45;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
    }
    .md-image-loading {
      display: inline-flex;
      animation: pulse 1.4s ease-in-out infinite;
    }
    .md-image-error {
      display: inline-flex;
    }
    .md-image-error a {
      color: var(--theme-accent, #0969da);
      text-decoration: none;
    }
    .md-image-error a:hover {
      text-decoration: underline;
    }
    /* 文件定位提示由 Portal 浮层渲染，不参与行内排版，避免换行时 hover 抖动。 */
    .msg-content a.md-file-link {
      cursor: pointer;
      text-decoration-style: dotted;
      text-underline-offset: 2px;
      border-radius: 3px;
      transition: color .12s ease, background .12s ease, text-decoration-color .12s ease;
    }
    .msg-content a.md-file-link:hover,
    .msg-content a.md-file-link:focus-visible {
      background: var(--theme-accent-bg, rgba(9,105,218,.12));
      text-decoration-style: solid;
    }
    .file-link-menu-item:hover {
      background: var(--theme-hover-bg, rgba(128,128,128,.12)) !important;
    }
    .file-link-menu-item:focus-visible {
      outline: 2px solid var(--theme-accent, #0969da);
      outline-offset: -2px;
      background: var(--theme-accent-bg, rgba(9,105,218,.12)) !important;
    }
    .file-link-menu-icon {
      width: 34px;
      height: 34px;
      flex: 0 0 34px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--theme-border, rgba(128,128,128,.24));
      border-radius: var(--ui-radius-sm, 2px);
      color: var(--theme-accent, #0969da);
      background: var(--theme-accent-bg, rgba(9,105,218,.10));
      transition: transform .14s ease, border-color .14s ease, background .14s ease;
    }
    .file-link-menu-item:hover .file-link-menu-icon,
    .file-link-menu-item:focus-visible .file-link-menu-icon {
      transform: scale(1.06);
      border-color: var(--theme-accent, #0969da);
      background: color-mix(in srgb, var(--theme-accent, #0969da) 16%, transparent);
    }
    /* ── 气泡操作按钮 ── */
    .bubble-action-btn {
      opacity: 0;
      transition: opacity 0.15s ease;
    }
    .message-bubble-wrapper:hover .bubble-action-btn, .message-bubble-wrapper:focus-within .bubble-action-btn {
      opacity: 1;
    }
    .message-view-controls {
      display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin: 0 0 6px;
    }
    .message-view-controls button {
      padding: 2px 7px; border: 1px solid transparent; border-radius: var(--ui-radius-sm, 2px);
      background: transparent; color: var(--theme-text-muted);
      font-family: inherit; font-size: 12px; line-height: 1.5; cursor: pointer;
    }
    .message-view-controls button[aria-pressed="true"] {
      background: var(--theme-bg-tertiary); border-color: var(--theme-border); color: var(--theme-text);
    }
    .message-view-controls button:hover { color: var(--theme-accent); }
    .message-view-controls button:focus-visible { outline: 2px solid var(--theme-accent); outline-offset: 1px; }
    .message-source {
      margin: 0; padding: .5em 0; min-width: 0; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere;
      font: .92em/1.55 Consolas, monospace; user-select: text;
    }
    /* ── 代码块复制按钮 ── */
    .command-draft-btn {
      display: inline-flex; align-items: center; vertical-align: baseline;
      margin: 2px 0 2px 6px; padding: 3px 7px; min-height: 28px;
      border: 1px solid var(--theme-border); border-radius: var(--ui-radius-sm, 2px);
      background: var(--theme-accent-bg, rgba(9,105,218,.1));
      color: var(--theme-accent, #0969da); cursor: pointer;
      font: 12px/1.4 system-ui, sans-serif; white-space: nowrap;
    }
    .command-draft-btn:hover { filter: brightness(1.15); }
    .command-draft-btn:focus-visible { outline: 2px solid var(--theme-accent); outline-offset: 2px; }
    pre.md-pre > .command-draft-btn { display: flex; margin: 10px 64px 0 0; width: fit-content; }
    pre.md-pre {
      position: relative;
    }
    .code-copy-btn {
      position: absolute;
      bottom: 6px;
      right: 6px;
      padding: 2px 8px;
      font-size: 11px;
      line-height: 1.6;
      border-radius: var(--ui-radius-sm, 2px);
      border: 1px solid rgba(128,128,128,0.35);
      background: var(--md-panel, var(--theme-bg-secondary, #161b22));
      color: var(--theme-text, #c9d1d9);
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;
      font-family: inherit;
      user-select: none;
    }
    pre.md-pre:hover .code-copy-btn, pre.md-pre:focus-within .code-copy-btn {
      opacity: 1;
    }
    .code-copy-btn:focus-visible { outline: 2px solid var(--theme-accent); outline-offset: 2px; }
    @media (hover: none) { .code-copy-btn { opacity: 1; } }
    .code-copy-btn.copied {
      color: #3fb950;
      border-color: #3fb95066;
      background: rgba(63,185,80,0.12);
      opacity: 1;
    }
    /* ── 图片懒加载占位符 ── */
    .img-lazy-placeholder {
      background: linear-gradient(135deg, rgba(128,128,128,0.1) 25%, transparent 25%, transparent 50%, rgba(128,128,128,0.1) 50%, rgba(128,128,128,0.1) 75%, transparent 75%, transparent);
      background-size: 20px 20px;
      min-height: 80px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: rgba(128,128,128,0.5);
      font-size: 12px;
    }
    .img-lazy-placeholder img {
      max-height: 200px;
      border-radius: var(--ui-radius-sm, 2px);
      display: none; /* 隐藏真实图片，等加载后再显示 */
    }
    .img-lazy-placeholder.loaded img {
      display: block;
      animation: msgSlideIn 0.2s ease-out;
    }
    .img-lazy-placeholder img.lazy {
      display: block;
    }
  `;
  document.head.appendChild(style);
}

// ═══════════════════════════════════════
//  ThinkingBlock
// ═══════════════════════════════════════
const ThinkingBlock: React.FC<{ content: string; isThinking?: boolean }> = memo(function ThinkingBlock({
  content,
  isThinking,
}) {
  const [expanded, setExpanded] = useState(false);
  if (!content && !isThinking) return null;
  return (
    <div style={sectionBox}>
      <div onClick={() => setExpanded(!expanded)} style={sectionHeader}>
        <span style={{ ...chevron, transform: expanded ? 'rotate(90deg)' : 'none' }}>▶</span>
        <span style={{ opacity: 0.7 }}>💭</span>
        <span>{isThinking ? 'Thinking…' : 'Thinking'}</span>
        {!expanded && content && (
          <span style={previewText}>
            {content.slice(0, 100)}
            {content.length > 100 ? '…' : ''}
          </span>
        )}
        {isThinking && <span className="awu-status-spin" style={spinnerStyle} />}
      </div>
      {expanded && (
        <div style={sectionBody}>
          <div style={{ whiteSpace: 'pre-wrap', color: 'var(--theme-text, #1f2328)' }}>
            {content || '(thinking...)'}
          </div>
        </div>
      )}
    </div>
  );
});

// ═══════════════════════════════════════
//  ToolCallBlock
// ═══════════════════════════════════════
const STATUS_COLOR: Record<string, string> = {
  running: '#58a6ff',     // GitHub blue, matches midnight accent
  done: '#3fb950',        // GitHub green, softer on eyes
  error: '#f85149',       // GitHub red, consistent saturation
};
const STATUS_ICON: Record<string, string> = {
  running: '⏳',
  done: '✅',
  error: '❌',
};

/** 尝试从 Edit/MultiEdit/Write 工具的 input JSON 中解析出 diff 数据 */
function tryParseDiffFromInput(tc: ToolCall): DiffData | null {
  if (!tc.input) return null;
  const isEditTool = /^(Edit|MultiEdit|Write)$/i.test(tc.name || '');
  if (!isEditTool) return null;
  try {
    const inp = JSON.parse(tc.input);
    const oldStr = inp.old_string ?? inp.oldString ?? '';
    const newStr = inp.new_string ?? inp.newString ?? '';
    const filePath = inp.file_path ?? inp.filePath ?? inp.path ?? '';
    if (oldStr || newStr) {
      return { path: filePath, old: oldStr, new: newStr };
    }
  } catch {
    // input 不是合法 JSON，跳过
  }
  return null;
}

// ── Subagent 卡片 ─────────────────────────────────────────────────
//   把零散的 description / 状态 / usage / lastToolName / summary 等字段
//   组织成两行 + 时间线的卡片,让用户一眼看清楚子 agent 在干什么、跑得怎么样。

const chipPillStyle = (accent: string): React.CSSProperties => ({
  fontSize: 10,
  padding: '1px 7px',
  borderRadius: 'var(--ui-radius-lg, 3px)',
  background: `${accent}1c`,
  color: accent,
  fontWeight: 600,
  letterSpacing: 0.2,
});

/** 工具名 → 短图标。匹配不到就回退到通用扳手。 */
function toolIcon(name: string): string {
  const n = (name || '').toLowerCase();
  if (n === 'read' || n === 'glob' || n === 'grep') return '🔍';
  if (n === 'edit' || n === 'multiedit' || n === 'write') return '✏️';
  if (n === 'bash') return '💻';
  if (n.startsWith('web')) return '🌐';
  if (n === 'task') return '🤖';
  if (n.startsWith('notebook')) return '📓';
  if (n.startsWith('mcp__')) return '🔌';
  return '🔧';
}

const SubagentCard: React.FC<{
  subagent: SubagentInfo;
  childTools: ToolCall[];
  accent: string;
  formatDuration: (ms?: number) => string | null;
}> = memo(function SubagentCard({ subagent, childTools, accent, formatDuration }) {
  const isRunning = subagent.status === 'running' || !subagent.status;
  const isFailed = subagent.status === 'failed' || subagent.status === 'stopped';
  const doneCount = childTools.filter((t) => t.status === 'done').length;
  const totalCount = childTools.length;
  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const usage = subagent.usage;
  const usageItems: string[] = [];
  if (usage?.toolUses !== undefined) usageItems.push(`🔧 ${usage.toolUses}`);
  else if (totalCount > 0) usageItems.push(`🔧 ${totalCount}`);
  if (usage?.totalTokens !== undefined) usageItems.push(`${usage.totalTokens.toLocaleString()} tok`);
  if (usage?.durationMs !== undefined) usageItems.push(`⏱ ${formatDuration(usage.durationMs)}`);

  return (
    <div
      style={{
        marginBottom: 10,
        padding: '10px 12px',
        borderRadius: 'var(--ui-radius-sm, 2px)',
        // 透明内部,只靠左侧 accent 竖条做视觉锚点,不挡背景图
        background: 'transparent',
        borderLeft: `3px solid ${accent}`,
        fontSize: 12,
        color: 'var(--theme-text, #1f2328)',
      }}
    >
      {/* 标题行 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 700, color: accent, fontSize: 11, letterSpacing: 0.4 }}>
          {isFailed ? 'SUBAGENT · 失败' : isRunning ? 'SUBAGENT · 运行中' : 'SUBAGENT · 完成'}
        </span>
        {subagent.taskType && (
          <span style={chipPillStyle(accent)}>{subagent.taskType}</span>
        )}
        {usageItems.length > 0 && (
          <span style={{
            marginLeft: 'auto',
            display: 'flex', gap: 8,
            color: 'var(--theme-text-muted, #656d76)',
            fontSize: 11,
            fontFamily: 'monospace',
          }}>
            {usageItems.map((it, i) => <span key={i}>{it}</span>)}
          </span>
        )}
      </div>
      {/* 描述行 */}
      {subagent.description && (
        <div style={{ marginTop: 6, fontWeight: 500, lineHeight: 1.5 }}>
          {subagent.description}
        </div>
      )}
      {/* 进度条:有 child tools 才显示 */}
      {totalCount > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{
            display: 'flex', justifyContent: 'space-between',
            fontSize: 10, color: 'var(--theme-text-muted, #656d76)',
            marginBottom: 3,
          }}>
            <span>进度</span>
            <span>{doneCount}/{totalCount}</span>
          </div>
          <div style={{
            height: 4,
            background: 'var(--theme-bg, rgba(0,0,0,0.05))',
            borderRadius: 2,
            overflow: 'hidden',
          }}>
            <div style={{
              width: `${progressPct}%`,
              height: '100%',
              background: accent,
              transition: 'width 0.3s ease',
            }} />
          </div>
        </div>
      )}
      {/* 工具时间线(chip 行) */}
      {totalCount > 0 && (
        <div style={{
          marginTop: 8,
          display: 'flex', flexWrap: 'wrap', gap: 4,
        }}>
          {childTools.map((t, i) => {
            const c = STATUS_COLOR[t.status] || '#888';
            return (
              <span
                key={`chip-${t.id || t.name}-${i}`}
                title={`${t.name}${t.status ? ' · ' + t.status : ''}${t.duration !== undefined ? ' · ' + formatDuration(t.duration) : ''}`}
                style={{
                  fontSize: 10,
                  padding: '2px 6px',
                  borderRadius: 'var(--ui-radius-sm, 2px)',
                  background: `${c}15`,
                  border: `1px solid ${c}40`,
                  color: 'var(--theme-text, #1f2328)',
                  fontFamily: 'monospace',
                  display: 'inline-flex', alignItems: 'center', gap: 3,
                  maxWidth: 160,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}
              >
                <span>{toolIcon(t.name)}</span>
                <span>{t.name}</span>
              </span>
            );
          })}
        </div>
      )}
      {/* 「正在:xxx」运行中的活动指示 */}
      {isRunning && subagent.lastToolName && (
        <div style={{
          marginTop: 6, fontSize: 11,
          color: 'var(--theme-text-muted, #656d76)',
          display: 'flex', alignItems: 'center', gap: 4,
        }}>
          <span className="awu-status-pulse" style={{
            display: 'inline-block', width: 6, height: 6, borderRadius: '50%',
            background: accent, animation: 'cursorGlow 1s ease-in-out infinite',
          }} />
          正在执行: <code style={{ fontSize: 11 }}>{subagent.lastToolName}</code>
        </div>
      )}
      {/* 小结(done) */}
      {subagent.summary && (
        <div style={{
          marginTop: 8,
          padding: '8px 10px',
          borderRadius: 'var(--ui-radius-sm, 2px)',
          background: 'transparent',
          border: `1px solid ${accent}55`,
          lineHeight: 1.5,
        }}>
          <div style={{
            fontSize: 10, fontWeight: 700, color: accent,
            letterSpacing: 0.3, marginBottom: 4,
          }}>📝 小结</div>
          {subagent.summary}
        </div>
      )}
      {/* 输出文件 */}
      {subagent.outputFile && (
        <div style={{
          marginTop: 6, fontSize: 11,
          color: 'var(--theme-text-muted, #656d76)',
        }}>
          📂 output: <code style={{ fontSize: 11 }}>{subagent.outputFile}</code>
        </div>
      )}
    </div>
  );
});

/**
 * 仅把“输出整体就是图片 Markdown”的工具结果识别成图片。
 *
 * Shell/搜索工具经常会打印源码、日志或 Session JSON，其中可能只是文本性地
 * 出现 `![alt](url)`。旧逻辑会把这些历史链接二次渲染到消息末尾，造成凭空
 * 出现的破损图片。Backend 图片 Skill 的正式结果本来就是一行或多行纯图片
 * Markdown，因此采用 fail-closed 判定不会影响正常图片直出。
 */
function extractImagesFromOutput(output: string): { images: Array<{src: string; alt: string}>; text: string } {
  if (!/^\s*!\[/.test(output)) return { images: [], text: output };
  const images: Array<{src: string; alt: string}> = [];
  // Match markdown image: ![alt](url)
  const regex = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let match;
  let lastEnd = 0;
  const textParts: string[] = [];
  while ((match = regex.exec(output)) !== null) {
    if (match.index > lastEnd) {
      textParts.push(output.slice(lastEnd, match.index));
    }
    images.push({ alt: match[1], src: match[2] });
    lastEnd = match.index + match[0].length;
  }
  if (lastEnd < output.length) {
    textParts.push(output.slice(lastEnd));
  }
  const remainingText = textParts.join('').trim();
  const allSourcesRenderable = images.every(({ src }) => (
    /^(?:https?:\/\/|data:image\/|blob:|\/api\/skill-images\/)/i.test(src.trim())
  ));
  if (images.length === 0 || remainingText || !allSourcesRenderable) {
    return { images: [], text: output };
  }
  return { images, text: '' };
}

// 完成态成果图与打开的工具详情共用识别结果，记录释放时缓存一并释放。
const toolOutputCache = new WeakMap<ToolCall, { output: string; parsed: ReturnType<typeof extractImagesFromOutput> }>();
function readToolOutput(tc: ToolCall) {
  const output = tc.output || '';
  const cached = toolOutputCache.get(tc);
  if (cached?.output === output) return cached.parsed;
  const parsed = extractImagesFromOutput(output);
  toolOutputCache.set(tc, { output, parsed });
  return parsed;
}

const ToolOutputImage: React.FC<{
  execKey?: string;
  owner?: string;
  src: string;
  alt: string;
  onOpen: (src: string) => void;
}> = ({ src, alt, onOpen, execKey, owner }) => {
  const isSkillImage = /\/api\/skill-images\//.test(src);
  const [imageState, setImageState] = useState<'loading' | 'ready' | 'error'>(
    isSkillImage ? 'loading' : 'ready',
  );
  const [resolvedSrc, setResolvedSrc] = useState<string>(isSkillImage ? '' : src);

  useEffect(() => {
    const match = src.match(/\/api\/skill-images\/([^/?#"'\s]+)/);
    if (!match) {
      setResolvedSrc(src);
      setImageState('ready');
      return;
    }
    let cancelled = false;
    setResolvedSrc('');
    setImageState('loading');
    if (/^\/api\/skill-images\/cua-/.test(src) && !execKey) {
      setImageState('error');
      return;
    }
    loadSkillImageDataUrl(decodeURIComponent(match[1]), execKey, owner)
      .then((dataUrl) => {
        if (!cancelled) {
          setResolvedSrc(dataUrl);
          setImageState('ready');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedSrc('');
          setImageState('error');
        }
      });
    return () => { cancelled = true; };
  }, [src, execKey, owner]);

  if (imageState === 'loading') {
    return <div className="img-lazy-placeholder" style={{ width: 160, height: 90 }}>图片加载中…</div>;
  }
  if (imageState === 'error' || !resolvedSrc) {
    return (
      <div className="md-image-error" role="status">
        🖼️ {alt || '图片'}暂不可用
      </div>
    );
  }
  return (
    <img
      src={resolvedSrc}
      alt={alt || 'generated image'}
      style={{
        maxWidth: '100%', maxHeight: 480, borderRadius: 'var(--ui-radius-sm, 2px)',
        cursor: 'zoom-in', border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
        display: 'block',
      }}
      onError={() => setImageState('error')}
      onClick={() => onOpen(resolvedSrc)}
    />
  );
};

interface ToolCallBlockProps {
  tc: ToolCall;
  allTools?: ToolCall[];
  live?: boolean;
  onAgent?: (card: ChildCard) => void;
  execKey?: string;
  owner?: string;
}

function formatDuration(ms?: number) {
  if (ms === undefined) return null;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const ToolCallBlock: React.FC<ToolCallBlockProps> = memo(function ToolCallBlock({
  tc, allTools, live = false, onAgent, execKey, owner,
}) {

  // ★ Task（子 agent 派发器）默认展开，让用户看到子 agent 正在干什么
  const isTask = tc.name === 'Task';
  const subagent = tc.subagent;
  const childTools = (isTask && tc.id && allTools)
    ? allTools.filter((t) => t.parentToolUseId === tc.id)
    : [];

  // 有图片、是 Task、或有子工具时默认展开
  const [expanded, setExpanded] = useState(isTask || childTools.length > 0);
  useEffect(() => { if (tc.images?.length) setExpanded(true); }, [tc.images?.length]);

  const codex = codexCollaborationCard(tc, live);
  if (codex) {
    const heading = <><strong>{codex.name}</strong>{' · '}
      <span style={{ color: codex.color }}>{codex.label}</span>
      {codex.running && <span className="awu-status-spin" style={spinnerStyle} />}</>;
    if (codex.child && onAgent) return <button type="button" aria-haspopup="dialog" onClick={() => onAgent(codex)}
      style={{ ...sectionBox, ...sectionHeader, width: '100%', color: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
      {heading}<span style={{ marginLeft: 'auto' }}>查看活动 ›</span></button>;
    if (!codex.detail) return <div style={sectionBox}><div style={sectionHeader}>{heading}</div></div>;
    return (
      <details style={sectionBox}>
        <summary style={{ ...sectionHeader, display: 'list-item' }}>{heading}</summary>
        <div style={{ ...sectionBody, whiteSpace: 'pre-wrap' }}>{codex.detail}</div>
      </details>
    );
  }

  // ★ 流式阶段：tc.output 到达时（从空变为含图片）自动展开
  const color = STATUS_COLOR[tc.status] || '#888';
  const isRunning = tc.status === 'running';

  // Task 工具:子 agent 派发器。这种情况下整个卡片要做得更醒目,head/body 都
  // 走专门的路径,让用户一眼看出「这是一个子 agent 工作流,不是一次普通工具调用」。
  // 普通工具仍走原渲染。
  const taskAccent = tc.status === 'error' ? STATUS_COLOR.error
    : tc.status === 'done' ? STATUS_COLOR.done
    : STATUS_COLOR.running;
  // Task 卡片只换边框颜色 + 加粗,不加任何底色/渐变,避免把背景图盖掉。
  const taskBoxStyle: React.CSSProperties = isTask ? {
    ...sectionBox,
    border: `1.5px solid ${taskAccent}88`,
  } : sectionBox;

  return (
    <div style={taskBoxStyle}>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        style={toolHeaderButtonStyle}>
        <span style={{ ...chevron, transform: expanded ? 'rotate(90deg)' : 'none' }}>▶</span>
        {isTask ? (
          <>
            <span style={{ fontSize: 14 }}>🤖</span>
            <span style={{ fontWeight: 700, color: taskAccent, letterSpacing: 0.3 }}>SUBAGENT</span>
            {subagent?.description && (
              <span
                style={{
                  color: 'var(--theme-text, #1f2328)',
                  fontWeight: 500,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: 360,
                }}
                title={subagent.description}
              >
                {subagent.description}
              </span>
            )}
            {childTools.length > 0 && (
              <span style={chipPillStyle(taskAccent)}>
                {childTools.length} tools
              </span>
            )}
          </>
        ) : (
          <>
            <span>{STATUS_ICON[tc.status] || '🔧'}</span>
            <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{tc.name}</span>
          </>
        )}
        {isRunning && <span className="awu-status-spin" style={spinnerStyle} />}
        <span
          style={{
            marginLeft: 'auto',
            flexShrink: 0,
            whiteSpace: 'nowrap',
            fontSize: 10,
            padding: '1px 6px',
            borderRadius: 'var(--ui-radius-sm, 2px)',
            background: `${color}22`,
            color,
          }}
        >
          {tc.status}
          {tc.duration !== undefined && ` · ${formatDuration(tc.duration)}`}
        </span>
      </button>
      {expanded && (
        <div style={sectionBody}>
          {/* ★ Task 子 agent:富信息卡片(描述 / 状态 / 工具时间线 / 小结) */}
          {isTask && subagent && (
            <SubagentCard
              subagent={subagent}
              childTools={childTools}
              accent={taskAccent}
              formatDuration={formatDuration}
            />
          )}
          <ToolCallDetails tc={tc} execKey={execKey} owner={owner}>
            {childTools.length > 0 && (
              <div style={{ marginTop: 6, paddingLeft: 12, borderLeft: `2px solid ${taskAccent}66` }}>
                <div style={{ ...labelStyle, marginBottom: 4 }}>展开 ({childTools.length})</div>
                {childTools.map((child, i) => (
                  <ToolCallBlock key={`child-${child.id || child.name}-${i}`} tc={child} allTools={allTools}
                    live={live} onAgent={onAgent} execKey={execKey} owner={owner} />
                ))}
              </div>
            )}
          </ToolCallDetails>
        </div>
      )}
    </div>
  );
});

function ToolCallDetails({ tc, execKey, owner, children }: React.PropsWithChildren<Pick<ToolCallBlockProps, 'tc' | 'execKey' | 'owner'>>) {
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);
  const screenshots = (tc.images || []).filter(img => /^\/api\/skill-images\/cua-[0-9a-f]{64}\.(png|jpg|webp)$/.test(img.src)).slice(0, 4);
  const diffData = tc.diff || tryParseDiffFromInput(tc);
  const outputText = tc.output && readToolOutput(tc).text;
  return <>
    {diffData ? <DiffView diff={diffData} /> : tc.input && tc.name !== 'Task' && (
      <div style={{ marginBottom: 6 }}>
        <div style={labelStyle}>INPUT</div>
        <pre style={codeBlock}>{tc.input}</pre>
      </div>
    )}
    {children}
    {outputText && <div style={{ marginTop: diffData ? 6 : 0 }}>
      <div style={labelStyle}>OUTPUT</div>
      <pre style={{ ...codeBlock, color: tc.status === 'error' ? 'var(--theme-error, #cf222e)' : 'var(--theme-text, #1f2328)', maxHeight: 300 }}>
        {outputText}
      </pre>
    </div>}
    {screenshots.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
      {screenshots.map(img => <ToolOutputImage key={img.src} src={img.src} alt={img.alt}
        onOpen={setScreenshotPreview} execKey={execKey} owner={owner} />)}
    </div>}
    {screenshotPreview && <ImageLightbox src={screenshotPreview} onClose={() => setScreenshotPreview(null)} />}
    {tc.status === 'running' && !tc.output && <div style={{ fontSize: 11, padding: '4px 0' }}>Waiting for result...</div>}
  </>;
}

type ActivityBlock = ContentBlock | { type: 'group'; indices: number[] };

function groupToolActivity(blocks: ContentBlock[], tools: ToolCall[]): ActivityBlock[] {
  const result: ActivityBlock[] = [];
  for (const block of blocks) {
    const index = block.toolIndex;
    const tool = index === undefined ? undefined : tools[index];
    if (block.type !== 'tool' || index === undefined || !tool || tool.parentToolUseId
      || tool.name === 'Task' || tool.name === '子代理活动' || tool.subagent) {
      result.push(block);
      continue;
    }
    const last = result[result.length - 1];
    if (last?.type === 'group') last.indices.push(index);
    else result.push({ type: 'group', indices: [index] });
  }
  return result;
}

const toolStatusLabels: Record<string, string> = {
  done: '成功', completed: '成功', running: '运行中', inProgress: '运行中',
  error: '失败', failed: '失败', errored: '失败', interrupted: '已中断', stopped: '已停止',
};

function statusLabel(status: string) {
  return Object.prototype.hasOwnProperty.call(toolStatusLabels, status) ? toolStatusLabels[status] : status || '未知';
}

const ActivityRow = memo(function ActivityRow({ tc, index, selected, toggle, execKey, owner }: {
  tc: ToolCall; index: number; selected: boolean; toggle: (index: number) => void; execKey: string; owner?: string;
}) {
  return <div>
    <button type="button" style={toolHeaderButtonStyle} aria-expanded={selected} onClick={() => toggle(index)}>
      <span aria-hidden="true">{selected ? '▾' : '▸'}</span>{tc.name}
      <span style={{ marginLeft: 'auto', color: STATUS_COLOR[tc.status] }}>
        {statusLabel(tc.status)}{tc.duration !== undefined && ` · ${formatDuration(tc.duration)}`}
      </span>
    </button>
    {selected && <div style={sectionBody}><ToolCallDetails tc={tc} execKey={execKey} owner={owner} /></div>}
  </div>;
});

function ToolActivityGroup({ indices, tools, execKey, owner }: {
  indices: number[]; tools: ToolCall[]; execKey: string; owner?: string;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusFailure = useRef(false);
  useEffect(() => {
    if (focusFailure.current) {
      listRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus();
      focusFailure.current = false;
    }
  }, [open, selected]);
  const toggleRow = useCallback((index: number) => setSelected(current => current === index ? null : index), []);
  const firstName = tools[indices[0]].name;
  let name = firstName;
  const counts = new Map<string, number>();
  let firstFailure: number | undefined;
  for (const index of indices) {
    const tool = tools[index];
    if (tool.name !== firstName) name = '工具活动';
    const label = statusLabel(tool.status);
    if (label === '失败') firstFailure ??= index;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return <div style={sectionBox} data-tool-activity="">
    <div style={{ display: 'flex', alignItems: 'stretch' }}>
      <button type="button" style={{ ...toolHeaderButtonStyle, flex: 1 }} aria-expanded={open} onClick={() => {
        setSelected(!open && indices.length === 1 ? indices[0] : null);
        setOpen(!open);
      }}>
        <span aria-hidden="true" style={{ ...chevron, transform: open ? 'rotate(90deg)' : 'none' }}>▶</span>
        <strong>{name}</strong> · {indices.length} 次
        {Array.from(counts, ([label, count]) => label !== '失败' && <span key={label}>
          · {count} {label}
        </span>)}
      </button>
      {firstFailure !== undefined && <button type="button" title="查看第一条失败记录"
        aria-label={`${counts.get('失败')} 失败，查看第一条失败记录`}
        style={{ ...toolHeaderButtonStyle, width: 'auto', color: 'var(--theme-error)' }}
        onClick={() => {
          if (open && selected === firstFailure) {
            listRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus();
            return;
          }
          focusFailure.current = true;
          setSelected(firstFailure);
          setOpen(true);
        }}>{counts.get('失败')} 失败</button>}
    </div>
    {open && <div ref={listRef} style={sectionBody}>
      {indices.map(index => <ActivityRow key={index} tc={tools[index]} execKey={execKey} owner={owner}
        index={index} selected={selected === index} toggle={toggleRow} />)}
    </div>}
  </div>;
}

/** Codex 内联工具标记：\uE200name\uE202{json}\uE201（visualize 插件使用）。 */
const INLINE_CALL = /\uE200([^\uE201\uE202]{1,64})\uE202([\s\S]*?)\uE201/g;

type InlinePart =
  | { kind: 'text'; text: string }
  | { kind: 'visualize'; path: string; title?: string };

function splitInlineVisualize(text: string): InlinePart[] {
  if (!text.includes('\uE200')) return [{ kind: 'text', text }];
  const parts: InlinePart[] = [];
  let last = 0;
  INLINE_CALL.lastIndex = 0;
  for (let match = INLINE_CALL.exec(text); match; match = INLINE_CALL.exec(text)) {
    if (match.index > last) parts.push({ kind: 'text', text: text.slice(last, match.index) });
    const name = match[1].trim().toLowerCase();
    let args: any = null;
    try { args = JSON.parse(match[2]); } catch { args = null; }
    if (name === 'visualize' && args && typeof args.path === 'string' && args.path.trim()) {
      parts.push({ kind: 'visualize', path: args.path, title: typeof args.title === 'string' ? args.title : '' });
    } else {
      // 不认识的标记保持原样，避免吞掉其它内联调用。
      parts.push({ kind: 'text', text: match[0] });
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts.length ? parts : [{ kind: 'text', text }];
}

const MessageText = memo(function MessageText({ text, markdown, assistant, onClick, execKey }: {
  text: string; markdown: boolean; assistant: boolean; execKey?: string; onClick: React.MouseEventHandler<HTMLDivElement>;
}) {
  const content = useRef<HTMLDivElement>(null);
  const diagramScope = React.useId();
  const parts = useMemo(
    () => assistant && text.includes('\uE200') ? splitInlineVisualize(text) : null,
    [assistant, text],
  );
  const html = useMemo(
    () => parts ? '' : (markdown && text ? markdownToHtml(text, assistant ? diagramScope : undefined) : ''),
    [markdown, text, assistant, diagramScope, parts],
  );
  const partHtml = useMemo(
    () => parts ? parts.map(part => part.kind === 'text' && markdown && part.text
      ? markdownToHtml(part.text, assistant ? diagramScope : undefined) : '') : [],
    [parts, markdown, assistant, diagramScope],
  );
  const hasDiagrams = (parts ? partHtml.join('') : html).includes('data-diagram-block=');
  useEffect(() => {
    if (hasDiagrams && content.current) return observeInlineDiagrams(content.current, diagramScope);
  }, [hasDiagrams, diagramScope]);
  if (!text) return null;
  if (parts) {
    return <div ref={content} className="msg-content" onClick={onClick}>
      {parts.map((part, index) => part.kind === 'visualize'
        ? <VisualizeCard key={index} path={part.path} title={part.title} execKey={execKey} />
        : partHtml[index]
          ? <div key={index} dangerouslySetInnerHTML={{ __html: partHtml[index] }} />
          : <div key={index} style={{ whiteSpace: 'pre-wrap' }}>{assistant ? formatCodexFileCitations(part.text) : part.text}</div>)}
    </div>;
  }
  return html
    ? <div ref={content} className="msg-content" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
    : <div style={{ whiteSpace: 'pre-wrap' }}>{assistant ? formatCodexFileCitations(text) : text}</div>;
});

// ═══════════════════════════════════════
//  ★ SystemMessage — 系统/命令消息
// ═══════════════════════════════════════
const SystemMessage: React.FC<{ message: ChatMessage; renderMarkdown?: boolean }> = ({
  message,
  renderMarkdown = true,
}) => {
  const contentHtml =
    renderMarkdown && message.content ? markdownToHtml(message.content) : null;

  return (
    <div style={{ padding: '6px 16px', display: 'flex', justifyContent: 'center' }}>
      <div style={systemBubbleStyle}>
        {contentHtml ? (
          <div dangerouslySetInnerHTML={{ __html: contentHtml }} />
        ) : (
          <div style={{ whiteSpace: 'pre-wrap' }}>{message.content}</div>
        )}
        {message.timestamp && (
          <div title={formatMessageDateTime(message.timestamp)} style={{ fontSize: 10, color: 'var(--theme-text-muted, #656d76)', marginTop: 4, textAlign: 'right' }}>
            {formatMessageTime(message.timestamp)}
          </div>
        )}
      </div>
    </div>
  );
};

// ═══════════════════════════════════════
//  MessageBubble — 主组件
// ═══════════════════════════════════════
interface Props {
  message: ChatMessage;
  currentUser?: CurrentUserProfile;
  fontSize?: number;
  renderMarkdown?: boolean;
  animateIn?: boolean;
  sessionId?: string;
  executor?: string;
  canBranch?: boolean;
  ttsVoice?: string;
  ttsRate?: number;
  workingDir?: string;
  onFocusFile?: (relativePath: string, line?: number, column?: number, citation?: FileCitationLocation) => void | string;
  onRedoMessage?: (message: ChatMessage) => void | Promise<void>;
  onInsertCommand?: (command: string) => void;
  onReviewAnswer?: (messageId: string) => void;
}

// 复制气泡内容到剪贴板
const copyToClipboard = async (content: string) => {
  try {
    await navigator.clipboard.writeText(content);
    return true;
  } catch {
    // Fallback: 使用传统的 execCommand 方式
    const textarea = document.createElement('textarea');
    textarea.value = content;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try {
      document.execCommand('copy');
      return true;
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
};

type MessageView = 'preview' | 'source' | 'plain';

function MessageViewControls({ view, onChange, message }: {
  view: MessageView; onChange: (view: 'preview' | 'source') => void; message: ChatMessage;
}) {
  const [copyStatus, setCopyStatus] = useState('');
  const reset = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(reset.current), []);

  async function copySource() {
    const text = message.content || message.contentBlocks?.filter(block => block.type === 'text')
      .map(block => block.text || '').join('') || '';
    const copied = await copyToClipboard(text);
    setCopyStatus(copied ? '已复制' : '复制失败');
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setCopyStatus(''), 2000);
  }

  return <div className="message-view-controls" role="group" aria-label="消息显示方式">
    <button type="button" aria-pressed={view === 'preview'} onClick={() => onChange('preview')}>预览</button>
    <button type="button" aria-pressed={view === 'source'} onClick={() => onChange('source')}>原文</button>
    {view === 'source' && <button type="button" onClick={() => void copySource()} aria-live="polite">
      {copyStatus || '复制原文'}
    </button>}
  </div>;
}

// 气泡操作菜单组件
const BubbleActionMenu: React.FC<{
  message: ChatMessage;
  sessionId?: string;
  canBranch?: boolean;
  ttsVoice?: string;
  ttsRate?: number;
  onRedoMessage?: (message: ChatMessage) => void | Promise<void>;
}> = ({ message, sessionId, canBranch, ttsVoice, ttsRate, onRedoMessage }) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);
  const [branching, setBranching] = useState(false);
  const [speechStatus, setSpeechStatus] = useState<SpeechStatus>('idle');
  const [speechError, setSpeechError] = useState('');

  const copyTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const copyFullTimerRef = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => { clearTimeout(copyTimerRef.current); clearTimeout(copyFullTimerRef.current); }, []);

  useEffect(() => {
    const handleState = (event: Event) => {
      const state = (event as CustomEvent<SpeechState>).detail;
      if (state.messageId !== message.id) {
        if (state.status === 'playing' || state.status === 'loading') {
          setSpeechStatus('idle');
          setSpeechError('');
        }
        return;
      }
      setSpeechStatus(state.status);
      setSpeechError(state.error || '');
    };
    window.addEventListener(TTS_STATE_EVENT, handleState);
    return () => window.removeEventListener(TTS_STATE_EVENT, handleState);
  }, [message.id]);

  const handleSpeech = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    setSpeechError('');
    await toggleSpeech(
      message.id,
      message.content || '',
      ttsVoice || 'zh-CN-XiaoxiaoNeural',
      ttsRate ?? 0,
    );
  }, [message.id, message.content, ttsVoice, ttsRate]);

  const handleCopy = useCallback(async () => {
    const success = await copyToClipboard(message.content || '');
    if (success) {
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    }
    setMenuOpen(false);
  }, [message.content]);

  const handleCopyFull = useCallback(async () => {
    // 构建完整内容：thinking + tool calls + text
    const parts: string[] = [];
    // Thinking
    const thinking = message.thinking ||
      (message as any).thinkingBlocks?.map((b: any) => b.content).join('\n\n') || '';
    if (thinking) {
      parts.push(`[Thinking]\n${thinking}`);
    }
    // Tool calls
    if ((message as any).toolCalls) {
      for (const tc of (message as any).toolCalls) {
        let toolSection = `[Tool: ${tc.name || 'unknown'}]`;
        if (tc.input) toolSection += `\nINPUT: ${tc.input}`;
        if (tc.output) toolSection += `\nOUTPUT: ${tc.output}`;
        if (tc.status) toolSection += `\nSTATUS: ${tc.status}`;
        parts.push(toolSection);
      }
    }
    if (message.textAttachments?.length) {
      for (const attachment of message.textAttachments) {
        parts.push(
          `[文本附件: ${attachment.name}]\n${attachment.content}`,
        );
      }
    }
    // Text content
    if (message.content) {
      parts.push(message.content);
    }
    const fullText = parts.join('\n\n');
    const success = await copyToClipboard(fullText);
    if (success) {
      setCopiedFull(true);
      clearTimeout(copyFullTimerRef.current);
      copyFullTimerRef.current = setTimeout(() => setCopiedFull(false), 2000);
    }
    setMenuOpen(false);
  }, [message]);

  const handleRedo = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    setMenuOpen(false);
    if (message.role !== 'user' || !onRedoMessage) return;
    void onRedoMessage(message);
  }, [message, onRedoMessage]);


  const handleBranch = useCallback(async () => {
    if (!sessionId || message.role !== 'assistant') return;
    setBranching(true);
    try {
      const res = await api.branchSession(sessionId, message.id);
      if (res?.status === 'ok') {
        window.dispatchEvent(new CustomEvent('awu-session-branched', { detail: res.session }));
        alert(`已创建分支会话：${res.session?.title || res.session?.id || ''}`);
      } else {
        alert(res?.message || '创建分支失败');
      }
    } catch (e: any) {
      alert(e?.message || String(e));
    } finally {
      setBranching(false);
      setMenuOpen(false);
    }
  }, [message.id, message.role, sessionId]);

  // 点击外部关闭菜单
  useEffect(() => {
    if (!menuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.bubble-action-menu')) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [menuOpen]);

  return (
    <div className="bubble-action-menu" style={{
      position: 'absolute',
      bottom: 6,
      right: 6,
      zIndex: 100,
      display: 'flex',
      gap: 4,
    }}>
      {message.role === 'assistant' && !message.streaming && !!message.content?.trim() && (
        <button
          onClick={handleSpeech}
          title={
            speechStatus === 'playing' ? '停止朗读'
              : speechStatus === 'loading' ? '正在生成语音…'
                : speechError || '朗读回答'
          }
          className="bubble-action-btn"
          style={{
            width: 28,
            height: 20,
            padding: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--theme-bg-tertiary, #fff)',
            border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
            borderRadius: 'var(--ui-radius-sm, 2px)',
            cursor: speechStatus === 'loading' ? 'wait' : 'pointer',
            color: speechError
              ? 'var(--theme-error, #f85149)'
              : 'var(--theme-text-muted, #656d76)',
            fontSize: 12,
            lineHeight: 1,
            opacity: speechStatus === 'idle' && !speechError ? undefined : 1,
          }}
        >
          {speechStatus === 'loading' ? '…' : speechStatus === 'playing' ? '■' : speechError ? '⚠' : '🔊'}
        </button>
      )}
      {/* 三点菜单按钮（横向） */}
      <button
        onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
        title="操作菜单"
        className="bubble-action-btn"
        style={{
          width: 28,
          height: 20,
          padding: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--theme-bg-tertiary, #fff)',
          border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
          borderRadius: 'var(--ui-radius-sm, 2px)',
          cursor: 'pointer',
          color: 'var(--theme-text-muted, #656d76)',
          fontSize: 14,
          lineHeight: 1,
        }}
      >
        ⋯
      </button>

      {/* 上弹菜单 */}
      {menuOpen && (
        <div style={{
          position: 'absolute',
          bottom: '100%',
          right: 0,
          marginBottom: 4,
          minWidth: 120,
          background: 'var(--theme-bg-tertiary, #fff)',
          border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
          borderRadius: 'var(--ui-radius-sm, 2px)',
          boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
          overflow: 'hidden',
        }}>
          {message.role === 'user' && onRedoMessage && (
            <button
              onClick={handleRedo}
              title="将这条用户消息作为新消息再发送一次"
              style={{
                width: '100%',
                padding: '8px 12px',
                background: 'none',
                border: 'none',
                borderBottom: '1px solid var(--theme-border, rgba(0,0,0,0.08))',
                textAlign: 'left',
                cursor: 'pointer',
                fontSize: 12,
                color: 'var(--theme-text, #1f2328)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span>↻</span>
              <span>Redo · 再发一次</span>
            </button>
          )}
          <button
            onClick={handleCopy}
            style={{
              width: '100%',
              padding: '8px 12px',
              background: 'none',
              border: 'none',
              borderBottom: '1px solid var(--theme-border, rgba(0,0,0,0.08))',
              textAlign: 'left',
              cursor: 'pointer',
              fontSize: 12,
              color: copied ? 'var(--theme-success, #3fb950)' : 'var(--theme-text, #1f2328)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <span>{copied ? '✓' : '📋'}</span>
            <span>{copied ? '已复制' : '复制内容'}</span>
          </button>
          <button
            onClick={handleCopyFull}
            style={{
              width: '100%',
              padding: '8px 12px',
              background: 'none',
              border: 'none',
              textAlign: 'left',
              cursor: 'pointer',
              fontSize: 12,
              color: copiedFull ? 'var(--theme-success, #3fb950)' : 'var(--theme-text, #1f2328)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <span>{copiedFull ? '✓' : '📑'}</span>
            <span>{copiedFull ? '已复制' : '复制完整信息'}</span>
          </button>
          {canBranch && message.role === 'assistant' && (
            <button
              onClick={handleBranch}
              disabled={branching}
              style={{
                width: '100%',
                padding: '8px 12px',
                background: 'none',
                border: 'none',
                borderTop: '1px solid var(--theme-border, rgba(0,0,0,0.08))',
                textAlign: 'left',
                cursor: branching ? 'wait' : 'pointer',
                fontSize: 12,
                color: 'var(--theme-text, #1f2328)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span>🌿</span>
              <span>{branching ? '创建中…' : '从此创建分支'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

function MessageBubbleInner({
  message,
  currentUser,
  fontSize = 14,
  renderMarkdown = true,
  animateIn = false,
  sessionId,
  executor,
  canBranch = false,
  ttsVoice,
  ttsRate,
  workingDir,
  onFocusFile,
  onRedoMessage,
  onInsertCommand,
  onReviewAnswer,
}: Props) {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const node = executor || getSessionExecKey(sessionId) || '';
  const scope = JSON.stringify([currentUser?.userId, sessionId, node, message.id]);
  const [viewOverride, setViewOverride] = useState<{ scope: string; view: 'preview' | 'source' }>();
  const view: MessageView = viewOverride?.scope === scope ? viewOverride.view : renderMarkdown ? 'preview' : 'plain';
  const [citationNotice, setCitationNotice] = useState<{ scope: string; text: string } | null>(null);
  const [panel, setPanel] = useState<{ scope: string; turn: string; child: string }>();
  const openAgent = useCallback((card: ChildCard) => setPanel({ scope, turn: card.rootTurn, child: card.child }), [scope]);
  const agents = useMemo(() => {
    const cards = new Map<string, ChildCard>();
    for (const tool of message.toolCalls || []) {
      const card = codexCollaborationCard(tool, !!message.streaming);
      if (card?.child) cards.set(JSON.stringify([card.rootTurn, card.child]), card);
    }
    return [...cards.values()];
  }, [message.toolCalls, message.streaming]);
  const [fileLinkMenu, setFileLinkMenu] = useState<{
    x: number;
    y: number;
    relativePath: string;
    filePath: string;
    line?: number;
    column?: number;
  } | null>(null);
  const [fileLinkHover, setFileLinkHover] = useState<{
    x: number;
    y: number;
    relativePath: string;
  } | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // 只增强已完成的助手正文，不扫描工具日志、Thinking 或用户消息。
  // 命令来自 code 的可见文本，而非 Markdown 可伪造的 data-*；点击仅填草稿。
  useEffect(() => {
    const root = contentRef.current;
    if (!root || view !== 'preview' || message.role !== 'assistant' || message.streaming || !onInsertCommand) return;
    const buttons: HTMLButtonElement[] = [];
    root.querySelectorAll<HTMLElement>('.msg-content code.md-code-inline, .msg-content pre.md-pre > code').forEach(code => {
      if (code.closest('a, button')) return;
      const clone = code.cloneNode(true) as HTMLElement;
      clone.querySelector('.md-code-lang')?.remove();
      const command = suggestedSlashCommand(clone.textContent || '');
      if (!command) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'command-draft-btn';
      button.textContent = '填入输入框';
      button.title = '填入此会话的输入框，不会发送或执行；可用性在发送时校验';
      button.setAttribute('aria-label', `填入输入框：${command}`);
      button.onclick = event => {
        event.preventDefault(); event.stopPropagation();
        onInsertCommand(command);
      };
      if (code.parentElement?.matches('pre.md-pre')) code.parentElement.appendChild(button);
      else code.insertAdjacentElement('afterend', button);
      buttons.push(button);
    });
    return () => buttons.forEach(button => { button.onclick = null; button.remove(); });
  }, [message.id, message.role, message.content, message.contentBlocks, message.streaming, view, onInsertCommand]);

  // React 流式更新可能在 MutationObserver 两次回调之间替换链接节点。
  // 这里既供批量 hydrate 使用，也在真实 pointer/focus 事件发生时即时兜底，
  // 从而不会因为增强时序而偶发漏掉文件链接。
  const enhanceFileLink = useCallback((anchor: HTMLAnchorElement): ResolvedFileLink | null => {
    anchor.classList.remove('md-file-link');
    delete anchor.dataset.fileRel;
    delete anchor.dataset.filePath;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    // Markdown 自带标题由 renderer 管理；定位提示使用独立 aria-description。
    anchor.removeAttribute('aria-description');

    const resolved = resolveFileLink(anchor.getAttribute('href') || '', workingDir || '');
    if (!resolved || !onFocusFile) return null;

    anchor.classList.add('md-file-link');
    anchor.dataset.fileRel = resolved.relativePath;
    anchor.dataset.filePath = resolved.filePath;
    anchor.removeAttribute('target');
    anchor.removeAttribute('rel');
    const position = resolved.line
      ? `（第 ${resolved.line}${resolved.column ? `:${resolved.column}` : ''} 行）`
      : '';
    anchor.setAttribute('aria-description', `点击在文件面板中定位${position}；右键查看更多操作`);
    return resolved;
  }, [onFocusFile, workingDir]);

  const resolveFileLinkHit = useCallback((target: EventTarget | null) => {
    const node = target instanceof Node ? target : null;
    const element = node instanceof Element ? node : node?.parentElement;
    const anchor = element?.closest<HTMLAnchorElement>('a.md-link');
    if (!anchor || !contentRef.current?.contains(anchor)) return null;
    const resolved = enhanceFileLink(anchor);
    return resolved ? { anchor, resolved } : null;
  }, [enhanceFileLink]);

  const showFileLinkHover = useCallback((anchor: HTMLAnchorElement, resolved: ResolvedFileLink) => {
    const rect = anchor.getBoundingClientRect();
    const tooltipWidth = 196;
    const tooltipHeight = 49;
    const gap = 7;
    const x = Math.max(
      8,
      Math.min(rect.left + rect.width / 2 - tooltipWidth / 2, window.innerWidth - tooltipWidth - 8),
    );
    const below = rect.bottom + gap;
    const y = below + tooltipHeight <= window.innerHeight - 8
      ? below
      : Math.max(8, rect.top - tooltipHeight - gap);
    setFileLinkHover({ x, y, relativePath: resolved.relativePath });
  }, []);

  // 委托捕获气泡内 Markdown 文件链接和图片点击。
  const openCitation = useCallback((element: HTMLElement) => {
    const path = element.dataset.citationPath || '';
    const location = citationRelativePath(path, workingDir || '');
    let reason = '';
    if (element.hasAttribute('data-citation-mode')) reason = '此引用来自外部制品，当前文件面板无法打开。';
    else if (!workingDir || !onFocusFile) reason = '当前视图没有可用于预览的会话工作目录。';
    else if (!location) reason = '此引用无法在当前会话工作目录内打开。';
    if (!reason && location && onFocusFile) {
      const feedback = onFocusFile(location, undefined, undefined, {
        ...(element.dataset.citationSheet ? { sheet: element.dataset.citationSheet } : {}),
        ...(element.dataset.citationRange ? { range: element.dataset.citationRange } : {}),
      });
      if (typeof feedback === 'string') reason = feedback;
    }
    setCitationNotice(reason ? { scope, text: reason + ' ' + path } : null);
  }, [workingDir, onFocusFile, scope]);

  const handleContentClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const citation = target.closest<HTMLElement>('.md-file-citation[data-citation-path]');
    if (citation) {
      e.preventDefault();
      e.stopPropagation();
      openCitation(citation);
      return;
    }
    const sessionLink = target.closest<HTMLAnchorElement>('a.md-link');
    const destination = sessionLink && parseWorkspaceSessionLink(sessionLink.getAttribute('href') || '');
    if (destination) {
      e.preventDefault();
      e.stopPropagation();
      window.dispatchEvent(new CustomEvent('awu-open-workspace-session', { detail: destination }));
      return;
    }
    const hit = resolveFileLinkHit(e.target);
    if (hit && onFocusFile) {
      e.preventDefault();
      e.stopPropagation();
      setFileLinkHover(null);
      setFileLinkMenu(null);
      onFocusFile(hit.resolved.relativePath, hit.resolved.line, hit.resolved.column);
      return;
    }
    const diagramButton = target.closest<HTMLButtonElement>('button.md-diagram-image');
    const image = target instanceof HTMLImageElement ? target : diagramButton?.querySelector('img');
    if (image) {
      e.preventDefault();
      if (!diagramButton) image.tabIndex = -1;
      (diagramButton || image).focus({ preventScroll: true });
      setLightboxSrc(image.src);
    }
  }, [onFocusFile, resolveFileLinkHit, openCitation]);

  const handleFileLinkPointerOver = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const hit = resolveFileLinkHit(e.target);
    if (!hit) return;
    if (e.relatedTarget instanceof Node && hit.anchor.contains(e.relatedTarget)) return;
    showFileLinkHover(hit.anchor, hit.resolved);
  }, [resolveFileLinkHit, showFileLinkHover]);

  const handleFileLinkPointerOut = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const hit = resolveFileLinkHit(e.target);
    if (!hit) return;
    if (e.relatedTarget instanceof Node && hit.anchor.contains(e.relatedTarget)) return;
    setFileLinkHover(null);
  }, [resolveFileLinkHit]);

  const handleFileLinkFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const hit = resolveFileLinkHit(e.target);
    if (hit) showFileLinkHover(hit.anchor, hit.resolved);
  }, [resolveFileLinkHit, showFileLinkHover]);

  const handleFileLinkBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const hit = resolveFileLinkHit(e.target);
    if (!hit) return;
    if (e.relatedTarget instanceof Node && hit.anchor.contains(e.relatedTarget)) return;
    setFileLinkHover(null);
  }, [resolveFileLinkHit]);

  const handleFileLinkContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const hit = resolveFileLinkHit(e.target);
    if (!hit || !onFocusFile) return;
    e.preventDefault();
    e.stopPropagation();
    setFileLinkHover(null);
    setFileLinkMenu({
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 316)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 174)),
      relativePath: hit.resolved.relativePath,
      filePath: hit.resolved.filePath,
      line: hit.resolved.line,
      column: hit.resolved.column,
    });
  }, [onFocusFile, resolveFileLinkHit]);

  useEffect(() => {
    if (!fileLinkMenu) return;
    const close = () => setFileLinkMenu(null);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('pointerdown', close);
    window.addEventListener('blur', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fileLinkMenu]);

  useEffect(() => {
    if (!fileLinkHover) return;
    const close = () => setFileLinkHover(null);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [fileLinkHover]);

  // ★ 为该消息内所有 markdown 块统一注入复制按钮并处理图片。
  // contentRef 指向整个气泡而不是某个 text block，避免多块消息只命中最后一块。
  useEffect(() => {
    const el = contentRef.current;
    if (!el || view !== 'preview') return;
    const selectAll = <T extends Element,>(root: ParentNode, selector: string): T[] => {
      const self = root instanceof Element && root.matches(selector) ? [root as T] : [];
      return [...self, ...Array.from(root.querySelectorAll<T>(selector))];
    };
    const hydrate = (root: ParentNode) => {
    const pres = selectAll<HTMLElement>(root, '.msg-content pre.md-pre');
    pres.forEach(pre => {
      if (pre.querySelector('.code-copy-btn')) return;
      pre.classList.add('md-pre-copyable');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'code-copy-btn';
      btn.textContent = '复制';
      btn.title = '复制代码';
      btn.setAttribute('aria-label', '复制代码');
      btn.onclick = async (e) => {
        e.stopPropagation();
        const code = pre.querySelector('code');
        if (!code) return;
        // 克隆后移除语言标签，避免语言名混入复制内容
        const clone = code.cloneNode(true) as HTMLElement;
        clone.querySelector('.md-code-lang')?.remove();
        await copyToClipboard(clone.textContent ?? '');
        btn.textContent = '已复制';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = '复制';
          btn.classList.remove('copied');
        }, 2000);
      };
      pre.appendChild(btn);
    });

    // 只增强当前 Session 工作目录内的文件链接；网页链接仍按原逻辑新窗口打开。
    selectAll<HTMLAnchorElement>(root, '.msg-content a.md-link').forEach((anchor) => {
      enhanceFileLink(anchor);
    });
    selectAll<HTMLElement>(root, '.msg-content .md-file-citation[data-citation-path]').forEach(citation => {
      citation.setAttribute('role', 'button');
      citation.tabIndex = 0;
    });

    const renderImageError = (img: HTMLImageElement, label: string, href = '', workspaceLocal = false) => {
      if (!img.isConnected || img.dataset.imageFailed === '1') return;
      img.dataset.imageFailed = '1';
      img.hidden = true;
      const fallback = document.createElement('span');
      fallback.className = 'md-image-error';
      if (workspaceLocal) {
        // 本地图片不能给出可用的 http 原链接，避免把“暂不可用”伪装成能打开。
        fallback.textContent = `🖼️ ${label || '图片'}读取失败 · 仅支持当前 Session 工作目录内的图片`;
        img.insertAdjacentElement('afterend', fallback);
        return;
      }
      const safeHref = /^https?:\/\//i.test(href) ? href : '';
      if (safeHref) {
        const link = document.createElement('a');
        link.href = safeHref;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = `🖼️ ${label || '图片'}加载失败，打开原链接`;
        fallback.appendChild(link);
      } else {
        fallback.textContent = `🖼️ ${label || '图片'}暂不可用`;
      }
      img.insertAdjacentElement('afterend', fallback);
    };

    // 普通外链图片：失败后给出稳定文本状态，不暴露浏览器破损图标。
    selectAll<HTMLImageElement>(root, '.msg-content img:not(.skill-img)').forEach((img) => {
      if (img.dataset.imageBound === '1') return;
      img.dataset.imageBound = '1';
      if (!img.hasAttribute('loading')) img.loading = 'lazy';
      // 指向工作目录的图片走执行端数据通道：相对路径/盘符路径在浏览器里
      // 会被当成页面地址请求而必然失败，必须由 syncReadFile 读成 data URL。
      const local = workspaceImageTarget(img.getAttribute('src') || '', workingDir || '');
      if (local) {
        img.hidden = true;
        void loadWorkspaceImageDataUrl(workingDir || '', local, node || undefined)
          .then((url) => {
            if (!img.isConnected) return;
            img.addEventListener('load', () => { img.hidden = false; img.classList.add('loaded'); }, { once: true });
            img.src = url;
          })
          .catch(() => { if (img.isConnected) renderImageError(img, img.alt, '', true); });
        return;
      }
      const markLoaded = () => img.classList.add('loaded');
      const markFailed = () => renderImageError(img, img.alt, img.currentSrc || img.src);
      if (img.complete) {
        if (img.naturalWidth > 0) markLoaded();
        else markFailed();
      } else {
        img.addEventListener('load', markLoaded, { once: true });
        img.addEventListener('error', markFailed, { once: true });
      }
    });

    // Skill 图片走数据通道，兼容本地直连 / 中继 / QWebChannel。加载期间先隐藏
    // 无 src 的 img，RPC 失败时保留可读占位，避免出现破损图标。
    selectAll<HTMLImageElement>(root, '.msg-content img.skill-img[data-skill-file]').forEach((img) => {
      if (img.dataset.skillState) return;
      const file = img.dataset.skillFile;
      if (!file) return;
      img.dataset.skillState = 'loading';
      img.hidden = true;
      const placeholder = document.createElement('span');
      placeholder.className = 'md-image-loading';
      placeholder.textContent = `🖼️ ${img.alt ? `${img.alt} · ` : ''}图片加载中…`;
      img.insertAdjacentElement('afterend', placeholder);

      const fail = () => {
        if (!img.isConnected) return;
        img.dataset.skillState = 'error';
        placeholder.className = 'md-image-error';
        placeholder.textContent = `🖼️ ${img.alt || '图片'}暂不可用`;
      };
      const reveal = () => {
        if (!img.isConnected) return;
        img.dataset.skillState = 'loaded';
        img.hidden = false;
        img.classList.add('loaded');
        placeholder.remove();
      };

      loadSkillImageDataUrl(file)
        .then((url) => {
          if (!img.isConnected) return;
          img.addEventListener('load', reveal, { once: true });
          img.addEventListener('error', fail, { once: true });
          img.src = url;
          if (img.complete) {
            if (img.naturalWidth > 0) reveal();
            else fail();
          }
        })
        .catch(fail);
    });
    };

    hydrate(el);
    const observer = new MutationObserver((records) => {
      records.forEach((record) => {
        if (record.type === 'attributes' && record.target instanceof Element) {
          hydrate(record.target);
          return;
        }
        record.addedNodes.forEach((node) => {
          if (
            node.nodeType === Node.ELEMENT_NODE
            || node.nodeType === Node.DOCUMENT_FRAGMENT_NODE
          ) {
            hydrate(node as ParentNode);
          }
        });
      });
    });
    observer.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href'],
    });
    return () => observer.disconnect();
  }, [enhanceFileLink, message.id, view, workingDir, node]);

  const ordered = !!message.contentBlocks?.length;
  const activity = useMemo(() => {
    const tools = message.toolCalls ?? [];
    const blocks = message.contentBlocks?.length ? message.contentBlocks : tools.flatMap(
      (tool, toolIndex): ContentBlock[] => tool.parentToolUseId ? [] : [{ type: 'tool', toolIndex }],
    );
    return groupToolActivity(blocks, tools);
  }, [message.contentBlocks, message.toolCalls]);

  if (message.role === 'system') return <SystemMessage message={message} renderMarkdown={renderMarkdown} />;
  const isUser = message.role === 'user';
  const userInitial = (
    currentUser?.displayName || currentUser?.username || 'U'
  ).trim().slice(0, 1).toUpperCase() || 'U';

  const thinkingContent =
    message.thinking ||
    (message as any).thinkingBlocks?.map((b: any) => b.content).join('\n\n') ||
    '';

  const isThinkingPhase = !!message.streaming
    && !message.content
    && (!!thinkingContent || !!message.waitingForFirstDelta);

  // 早期历史仅保存完整正文，在最后一个无 text 的文本块展示一次。
  const legacyText = activity.some(block => block.type === 'text' && typeof block.text === 'string')
    ? -1 : activity.reduce((last, block, i) => block.type === 'text' ? i : last, -1);
  const renderText = (text: string, key?: string, last = true) => {
    if (!isUser && view === 'source') return text && <pre key={key} className="message-source">{text}</pre>;
    const delivery = last && message.role === 'assistant' && !message.streaming && !message.error
      ? trialDelivery(text) : null;
    return <React.Fragment key={key}>
      <MessageText text={delivery?.body ?? text} markdown={!isUser && view === 'preview'} assistant={!isUser} execKey={node} onClick={handleContentClick} />
      {delivery && <DevelopmentTrialAction request={delivery.request} />}
    </React.Fragment>;
  };
  const renderActivity = (block: ActivityBlock, i: number) => {
    const tools = message.toolCalls;
    if (block.type === 'group' && tools) {
      const first = block.indices[0];
      return <ToolActivityGroup key={JSON.stringify([scope, first, tools[first].id])}
        indices={block.indices} tools={tools} execKey={node} owner={currentUser?.userId} />;
    }
    if (block.type === 'tool' && tools && block.toolIndex !== undefined) {
      const tc = tools[block.toolIndex];
      return tc && <ToolCallBlock key={`special-${block.toolIndex}`} tc={tc} allTools={tools}
        live={message.streaming} onAgent={sessionId ? openAgent : undefined} execKey={node} owner={currentUser?.userId} />;
    }
    if (block.type === 'thinking' && (thinkingContent || isThinkingPhase)) {
      return <ThinkingBlock key={`thinking-${i}`} content={thinkingContent} isThinking={isThinkingPhase} />;
    }
    if (block.type === 'text') return renderText(
      typeof block.text === 'string' ? block.text : i === legacyText ? message.content : '', `text-${i}`, i === activity.length - 1);
    return null;
  };

  // 最后一道显示防线：兼容旧版本已经写入的空 Assistant 记录。运行中的
  // Thinking 占位仍然保留，只有 finalized 且完全无载荷的消息会被隐藏。
  if (!shouldKeepChatMessage(message)) return null;

  return (
    <>
      {lightboxSrc && <ImageLightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
      {sessionId && panel?.scope === scope && <CodexChildPanel key={scope + panel.turn}
        session={sessionId} executor={node} messageId={message.id} rootTurn={panel.turn} selected={panel.child}
        cards={agents.filter(card => card.rootTurn === panel.turn)} live={!!message.streaming}
        onSelect={child => setPanel({ ...panel, child })} onClose={() => setPanel({ ...panel, child: '' })} />}
      {fileLinkHover && !fileLinkMenu && (
        <AppModalPortal>
          <div
            role="tooltip"
            aria-label={`文件树定位：${fileLinkHover.relativePath}`}
            style={{
              position: 'fixed', left: fileLinkHover.x, top: fileLinkHover.y, zIndex: 10029,
              width: 196, minHeight: 44, padding: '7px 9px', boxSizing: 'border-box',
              display: 'flex', alignItems: 'center', gap: 8, pointerEvents: 'none',
              border: '1px solid var(--theme-border, rgba(0,0,0,.18))', borderRadius: 'var(--ui-radius-sm, 2px)',
              background: 'var(--theme-bg-secondary, #fff)', color: 'var(--theme-text, #1f2328)',
              boxShadow: '0 7px 22px rgba(0,0,0,.24)',
            }}
          >
            <span style={{
              width: 28, height: 28, flex: '0 0 28px', display: 'inline-flex',
              alignItems: 'center', justifyContent: 'center', borderRadius: 'var(--ui-radius-sm, 2px)',
              color: 'var(--theme-accent, #0969da)',
              background: 'var(--theme-accent-bg, rgba(9,105,218,.12))',
            }} aria-hidden="true">
              <FileTreeLocateIcon />
            </span>
            <span style={{ display: 'flex', minWidth: 0, flexDirection: 'column', gap: 1 }}>
              <span style={{ fontSize: 12.5, lineHeight: 1.25, fontWeight: 700 }}>文件树定位</span>
              <span style={{ fontSize: 10.5, lineHeight: 1.3, color: 'var(--theme-text-muted)' }}>
                点击展开目录并选中文件
              </span>
            </span>
          </div>
        </AppModalPortal>
      )}
      {fileLinkMenu && (
        <AppModalPortal>
          <div
            role="menu"
            aria-label="文件链接操作"
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.preventDefault()}
            style={{
              position: 'fixed', left: fileLinkMenu.x, top: fileLinkMenu.y, zIndex: 10030,
              width: 300, padding: 7, borderRadius: 'var(--ui-radius-lg, 3px)',
              border: '1px solid var(--theme-border, rgba(0,0,0,.16))',
              background: 'var(--theme-bg-secondary, #fff)',
              color: 'var(--theme-text, #1f2328)',
              boxShadow: '0 10px 32px rgba(0,0,0,.28)',
            }}
          >
            <div title={fileLinkMenu.filePath} style={{
              padding: '4px 9px 7px', fontSize: 11, color: 'var(--theme-text-muted)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {fileLinkMenu.relativePath}
            </div>
            <button
              role="menuitem"
              style={fileLinkMenuItemStyle}
              onClick={() => {
                const relativePath = fileLinkMenu.relativePath;
                setFileLinkMenu(null);
                onFocusFile?.(relativePath, fileLinkMenu.line, fileLinkMenu.column);
              }}
              className="file-link-menu-item"
            >
              <span className="file-link-menu-icon" aria-hidden="true">
                <FileTreeLocateIcon />
              </span>
              <span style={fileLinkMenuTextStyle}>
                <span style={fileLinkMenuLabelStyle}>在文件面板中定位</span>
                <span style={fileLinkMenuHintStyle}>展开深层目录并选中这个文件</span>
              </span>
            </button>
            <button
              role="menuitem"
              style={fileLinkMenuItemStyle}
              onClick={() => {
                const relativePath = fileLinkMenu.relativePath;
                setFileLinkMenu(null);
                void copyToClipboard(relativePath);
              }}
              className="file-link-menu-item"
            >
              <span className="file-link-menu-icon" aria-hidden="true">
                <CopyPathIcon />
              </span>
              <span style={fileLinkMenuTextStyle}>
                <span style={fileLinkMenuLabelStyle}>复制相对路径</span>
                <span style={fileLinkMenuHintStyle}>复制项目内的文件路径</span>
              </span>
            </button>
          </div>
        </AppModalPortal>
      )}
    <div
      style={{
        display: 'flex',
        justifyContent: isUser ? 'flex-end' : 'flex-start',
        padding: '5px var(--ui-message-gutter, 20px)',
        animation: animateIn ? 'msgSlideIn 0.22s ease-out' : undefined,
      }}
    >
      {/* ★ 角色标签 */}
      {!isUser && (
        <div style={{
          width: 26, height: 26, borderRadius: 'var(--ui-radius-sm, 2px)', flexShrink: 0,
          background: 'var(--theme-accent)',
          border: '1px solid rgba(255,255,255,.32)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 11, color: '#fff', fontWeight: 800, marginRight: 9, marginTop: 3,
          boxShadow: '0 1px 4px rgba(0,0,0,.24)',
        }}>A</div>
      )}
      <div
        ref={contentRef}
        className="message-bubble-wrapper"
        onContextMenu={handleFileLinkContextMenu}
        onPointerOver={handleFileLinkPointerOver}
        onPointerOut={handleFileLinkPointerOut}
        onFocus={handleFileLinkFocus}
        onBlur={handleFileLinkBlur}
        onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          const citation = (event.target as HTMLElement).closest<HTMLElement>('.md-file-citation[data-citation-path]');
          if (!citation) return;
          event.preventDefault(); event.stopPropagation(); openCitation(citation);
        }}
        style={{
          position: 'relative',
          maxWidth: '82%',
          minWidth: 60,
          padding: 'var(--ui-message-padding, 11px 14px)',
          borderRadius: isUser ? '3px 3px 1px 3px' : '3px 3px 3px 1px',
          background: isUser ? 'var(--theme-user-bubble-bg, #ddf4ff)' : 'var(--theme-message-bg, #f6f8fa)',
          border: `1px solid ${isUser ? 'var(--theme-user-bubble-border, #0969da44)' : 'var(--theme-border, rgba(0,0,0,0.12))'}`,
          fontSize,
          lineHeight: 1.6,
          wordBreak: 'break-word',
          overflow: 'visible',
        }}
      >
        {/* 操作菜单（悬停显示） */}
        {!isUser && (message.content || activity.some(block => block.type === 'text' && block.text)) &&
          <MessageViewControls key={scope} view={view} message={message} onChange={next => {
            setViewOverride({ scope, view: next });
            setCitationNotice(null); setFileLinkMenu(null); setFileLinkHover(null);
          }} />}
        {sessionId && agents.length > 0 && <button type="button" aria-haspopup="dialog"
          onClick={() => openAgent(agents[agents.length - 1])}
          style={{ ...sectionHeader, background: 'transparent', color: 'inherit', border: 0, cursor: 'pointer' }}>本轮子代理 ›</button>}
        <BubbleActionMenu
          message={message}
          sessionId={sessionId}
          canBranch={canBranch}
          ttsVoice={ttsVoice}
          ttsRate={ttsRate}
          onRedoMessage={onRedoMessage}
        />
        {message.scheduleRef && <div style={{ fontSize: 11, color: 'var(--theme-text-muted)', marginBottom: 6 }}>
          ◷ 定时指令 · 原定 {new Date(message.scheduleRef.scheduledAt * 1000).toLocaleString()}
        </div>}
        {isUser && message.deliveryMode && (
          <div style={{
            display: 'inline-flex',
            alignItems: 'center',
            marginBottom: 6,
            padding: '2px 7px',
            borderRadius: 'var(--ui-radius-sm, 2px)',
            fontSize: 10,
            lineHeight: 1.4,
            color: message.deliveryMode === 'steer' ? '#8250df' : '#bc4c00',
            background: message.deliveryMode === 'steer'
              ? 'rgba(130,80,223,0.10)'
              : 'rgba(188,76,0,0.10)',
            border: `1px solid ${message.deliveryMode === 'steer'
              ? 'rgba(130,80,223,0.28)'
              : 'rgba(188,76,0,0.28)'}`,
          }}>
            {message.deliveryMode === 'steer' ? '↪ 当前轮引导' : '↻ 中断后重新引导'}
          </div>
        )}
        {message.textAttachments && message.textAttachments.length > 0 && (
          <TextAttachmentPreview
            attachments={message.textAttachments}
            compact
          />
        )}
        {/* 附件图片 */}
        {message.images && message.images.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            {message.images.map((img: any, i: number) => {
              const src =
                typeof img === 'string'
                  ? img
                  : `data:${img.mimeType || img.mime_type || 'image/png'};base64,${img.base64}`;
              return (
                <button key={i} type="button" aria-label={`预览附件图片 ${i + 1}`} className="img-lazy-placeholder" style={{
                  width: 120, height: 120,
                  padding: 0, background: 'transparent',
                  borderRadius: 'var(--ui-radius-sm, 2px)',
                  border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
                  overflow: 'hidden',
                  position: 'relative',
                  cursor: 'zoom-in',
                }} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setLightboxSrc(src); }}>
                  {/* 小尺寸图片直接显示，大图片懒加载 */}
                  <img
                    className="lazy"
                    src={src}
                    alt="attachment"
                    loading="lazy"
                    style={{
                      width: '100%', height: '100%',
                      objectFit: 'contain',
                      display: 'block',
                    }}
                  />
                </button>
              );
            })}
          </div>
        )}

        {/* ★ 按 contentBlocks 顺序交替渲染 thinking / tool / text */}
        {!isUser && ordered ? (
          activity.map(renderActivity)
        ) : (
          /* Fallback：历史消息没有 contentBlocks 时保持原有顺序 */
          <>
            {!isUser && (thinkingContent || isThinkingPhase) && (
              <ThinkingBlock content={thinkingContent} isThinking={isThinkingPhase} />
            )}
            {!isUser && message.toolCalls && message.toolCalls.length > 0 && (
              <div style={{ marginBottom: message.content ? 8 : 0 }}>
                {activity.map(renderActivity)}
              </div>
            )}
            {renderText(message.content)}
          </>
        )}
        {citationNotice?.scope === scope && <div role="status" style={{ fontSize: '.9em', overflowWrap: 'anywhere', marginTop: 6 }}>
          {citationNotice.text}
        </div>}

        {!isUser && message.error && (
          <div role="alert" style={{ marginTop: 10, padding: '8px 10px', borderRadius: 'var(--ui-radius-sm, 2px)',
            border: '1px solid var(--theme-error, #f85149)', color: 'var(--theme-error, #f85149)',
            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text' }}>
            <strong>本轮错误提示</strong>{'\n'}{message.error}
          </div>
        )}

        {/* ★ 工具输出图片直出：不依赖模型转述，直接在消息体内渲染 */}
        {!isUser && !message.streaming && message.toolCalls && (() => {
          const allToolImages: Array<{ src: string; alt: string }> = [];
          const seen = new Set<string>();
          for (const tc of message.toolCalls) {
            if (tc.output && tc.status !== 'error') {
              const { images } = readToolOutput(tc);
              for (const img of images) {
                if (message.content?.includes(img.src) || seen.has(img.src)) continue;
                seen.add(img.src);
                allToolImages.push(img);
              }
            }
          }
          if (allToolImages.length === 0) return null;
          return (
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {allToolImages.map((img, idx) => (
                <ToolOutputImage
                  key={idx}
                  src={img.src}
                  alt={img.alt}
                  execKey={node}
                  owner={currentUser?.userId}
                  onOpen={setLightboxSrc}
                />
              ))}
            </div>
          );
        })()}

        {/* 流式光标 */}
        {message.streaming && (
          <span
            className="awu-status-pulse"
            style={{
              display: 'inline-block',
              width: 2,
              height: 15,
              background: 'var(--theme-accent, rgba(122,162,247,0.9))',
              marginLeft: 3,
              borderRadius: 2,
              verticalAlign: 'text-bottom',
              willChange: 'opacity',
              animation: 'cursorGlow 0.9s ease-in-out infinite',
            }}
          />
        )}

        {/* Token 用量 + 耗时 */}
        {!isUser && (message.usage || message.elapsed) && !message.streaming && (
          <div title={message.usage?.usageWarning} style={{ fontSize: 11, color: 'var(--theme-text-muted, #656d76)', marginTop: 4 }}>
            {message.usage && (message.usage.usageScope === 'turn' ? (message.usage.estimated ? '本轮估算 ' : '本轮 ') : message.usage.cumulative ? '线程累计（旧记录） ' : '用量（旧记录） ')}
            {message.usage?.inputTokens != null && `↑${message.usage.inputTokens.toLocaleString()}`}
            {message.usage?.outputTokens != null && ` ↓${message.usage.outputTokens.toLocaleString()}`}
            {message.elapsed != null && ` · ${message.elapsed < 1000 ? `${message.elapsed}ms` : `${(message.elapsed / 1000).toFixed(1)}s`}`}
          </div>
        )}

        {message.role === 'assistant' && !message.streaming && !!message.content?.trim() && onReviewAnswer && <button type="button"
          onClick={() => onReviewAnswer(message.id)} title="选择角色，评议这条回答" style={{ marginTop: 10, padding: '5px 9px', font: 'inherit', fontSize: 12,
            color: 'var(--theme-text-muted)', background: 'transparent', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', cursor: 'pointer' }}>请角色评议</button>}
        {/* 时间戳 */}
        {isUser && sessionId && <KitDelegationBadge sessionId={sessionId} messageId={message.id} />}
        {isUser && sessionId && <OpinionReferencePreview session={sessionId} content={message.content || ''} />}
        {message.timestamp && (
          <div title={formatMessageDateTime(message.timestamp)} style={{ fontSize: 10.5, color: 'var(--theme-text-muted, #656d76)', marginTop: 7, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
            {formatMessageTime(message.timestamp)}
          </div>
        )}
      </div>
      {/* ★ 用户头像 */}
      {isUser && (
        <div title={currentUser?.displayName || '你'} style={{
          width: 26, height: 26, borderRadius: 'var(--ui-radius-sm, 2px)', flexShrink: 0,
          overflow: 'hidden',
          background: currentUser?.avatarData
            ? 'var(--theme-bg-tertiary)'
            : (currentUser?.avatarColor || 'var(--theme-bg-tertiary)'),
          border: '1px solid var(--theme-border)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 11, color: currentUser ? '#fff' : 'var(--theme-text-muted)',
          fontWeight: 750, marginLeft: 9, marginTop: 3,
        }}>
          {currentUser?.avatarData ? (
            <img
              src={currentUser.avatarData}
              alt=""
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
          ) : userInitial}
        </div>
      )}
    </div>
    </>
  );
}

// ★ memo + 自定义比较：streaming 消息不跳过（内容持续变化），已完成消息只在内容实际变化时才重渲染
function bubblePropsEqual(prev: Props, next: Props): boolean {
  // 任一处于流式中 → 允许更新
  if (prev.message.streaming || next.message.streaming) return false;
  return (
    prev.message.id        === next.message.id        &&
    prev.message.content   === next.message.content   &&
    prev.message.error     === next.message.error     &&
    prev.message.toolCalls === next.message.toolCalls &&
    prev.message.contentBlocks === next.message.contentBlocks &&
    prev.message.images    === next.message.images    &&
    prev.message.textAttachments === next.message.textAttachments &&
    prev.message.deliveryMode === next.message.deliveryMode &&
    prev.message.scheduleRef === next.message.scheduleRef &&
    prev.message.timestamp  === next.message.timestamp  &&
    prev.message.elapsed   === next.message.elapsed   &&
    prev.message.usage     === next.message.usage     &&
    prev.currentUser?.avatarData === next.currentUser?.avatarData &&
    prev.currentUser?.avatarColor === next.currentUser?.avatarColor &&
    prev.currentUser?.displayName === next.currentUser?.displayName &&
    prev.currentUser?.username === next.currentUser?.username &&
    prev.currentUser?.userId === next.currentUser?.userId &&
    prev.fontSize          === next.fontSize          &&
    prev.renderMarkdown    === next.renderMarkdown    &&
    prev.animateIn         === next.animateIn         &&
    prev.ttsVoice          === next.ttsVoice          &&
    prev.ttsRate           === next.ttsRate           &&
    prev.sessionId         === next.sessionId         &&
    prev.executor          === next.executor          &&
    prev.canBranch         === next.canBranch         &&
    prev.workingDir        === next.workingDir        &&
    prev.onFocusFile       === next.onFocusFile       &&
    prev.onRedoMessage     === next.onRedoMessage     &&
    prev.onInsertCommand   === next.onInsertCommand &&
    prev.onReviewAnswer    === next.onReviewAnswer
  );
}

function FileTreeLocateIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="2.75" y="3.25" width="18.5" height="17.5" rx="3" stroke="currentColor" strokeWidth="1.6" />
      <path d="M8.5 3.75v16.5M12 8h5M12 11.5h3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="16.5" cy="16" r="2.2" stroke="currentColor" strokeWidth="1.6" />
      <path d="M16.5 12.8v1.1m0 4.2v1.1M13.3 16h1.1m4.2 0h1.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function CopyPathIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="8" y="7.5" width="11.5" height="12.5" rx="2.25" stroke="currentColor" strokeWidth="1.7" />
      <path d="M16 7.5V6.25A2.25 2.25 0 0 0 13.75 4h-7.5A2.25 2.25 0 0 0 4 6.25v8.5A2.25 2.25 0 0 0 6.25 17H8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M11.5 12h4.5m-4.5 3.5H16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

const fileLinkMenuItemStyle: React.CSSProperties = {
  display: 'flex', width: '100%', alignItems: 'center', gap: 10,
  minHeight: 52, padding: '7px 9px', border: 'none', borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'transparent', color: 'inherit', cursor: 'pointer',
  font: 'inherit', textAlign: 'left', transition: 'background .14s ease',
};

const fileLinkMenuTextStyle: React.CSSProperties = {
  display: 'flex', minWidth: 0, flexDirection: 'column', gap: 2,
};

const fileLinkMenuLabelStyle: React.CSSProperties = {
  fontSize: 13, lineHeight: 1.3, fontWeight: 650,
};

const fileLinkMenuHintStyle: React.CSSProperties = {
  fontSize: 10.5, lineHeight: 1.35, color: 'var(--theme-text-muted)',
};

export const MessageBubble = memo(MessageBubbleInner, bubblePropsEqual);

// ═══════════════════════════════════════
//  共享样式
// ═══════════════════════════════════════
const sectionBox: React.CSSProperties = {
  marginBottom: 6,
  borderRadius: 'var(--ui-radius-sm, 2px)',
  // ★ 不再用实色 bg。用户开了背景图时,sectionBox 是个内嵌容器,实色会把
  //    背景图盖掉变成灰蒙蒙。只靠 border 做区分,内部 code/diff 块如果需要
  //    底色,它们自己有 var(--theme-code-bg)。
  background: 'transparent',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  overflow: 'hidden',
};

const sectionHeader: React.CSSProperties = {
  padding: '6px 10px',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 12,
  color: 'var(--theme-text, #1f2328)',
  userSelect: 'none',
  minWidth: 0,
};

const sectionBody: React.CSSProperties = {
  padding: '8px 10px',
  borderTop: '1px solid var(--theme-border, rgba(0,0,0,0.12))',
  fontSize: 12,
  lineHeight: 1.5,
};

const toolHeaderButtonStyle: React.CSSProperties = {
  ...sectionHeader, width: '100%', border: 0, background: 'transparent',
  textAlign: 'left', fontFamily: 'inherit', flexWrap: 'wrap',
};

const chevron: React.CSSProperties = {
  fontSize: 10,
  transition: 'transform 0.15s',
  flexShrink: 0,
};

const previewText: React.CSSProperties = {
  color: 'var(--theme-text, #1f2328)',
  marginLeft: 4,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  flex: 1,
};

const spinnerStyle: React.CSSProperties = {
  display: 'inline-block',
  width: 12,
  height: 12,
  border: '2px solid var(--theme-border, #8b949e55)',
  borderTopColor: 'var(--theme-accent, #58a6ff)',
  borderRadius: '50%',
  animation: 'spin 0.7s linear infinite',
  marginLeft: 6,
  verticalAlign: 'middle',
  flexShrink: 0,
};

const labelStyle: React.CSSProperties = {
  color: 'var(--theme-text-muted, #656d76)',
  marginBottom: 2,
  fontSize: 10,
  textTransform: 'uppercase',
  letterSpacing: 0.5,
};

const codeBlock: React.CSSProperties = {
  margin: 0,
  padding: '6px 8px',
  background: 'var(--theme-code-bg, #eaeef2)',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  color: 'var(--theme-text, #1f2328)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  maxHeight: 200,
  overflow: 'auto',
  fontSize: 11,
  fontFamily: 'monospace',
};

// ★ 系统消息样式
const systemBubbleStyle: React.CSSProperties = {
  maxWidth: '85%',
  padding: '10px 16px',
  borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-bg-secondary, #f6f8fa)',
  border: '1px solid var(--theme-border, rgba(0,0,0,0.15))',
  fontSize: 13,
  lineHeight: 1.6,
  color: 'var(--theme-text, #1f2328)',
  wordBreak: 'break-word',
  boxShadow: 'var(--ui-shadow-soft)',
};
