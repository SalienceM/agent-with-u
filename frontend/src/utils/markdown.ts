/**
 * Markdown → HTML using marked v9 + highlight.js
 * CSS 类替代 inline style，配合 MarkdownStyles 的共享样式自动适配主题
 *
 * marked v9 renderer 使用位置参数（非 token 对象），适配该版本 API
 */
import { marked, Marked, Renderer, type RendererExtension, type Token } from 'marked';
import hljs from 'highlight.js';
import { diagramFormat } from './diagramFormat';
import { codexFileCitationExtension, codexFileCitationMarker, formatCitationText } from './codexFileCitation';

// ── 自定义渲染器（marked v9 positional-arg API）───────────────
const renderer = new Renderer();

function renderCodeBlock(highlighted: string, info?: string): string {
  const langLabel = info ? `<span class="md-code-lang">${escapeHtml(info)}</span>` : '';
  return `<pre class="md-pre">${langLabel}<code class="hljs">${highlighted}</code></pre>\n`;
}

renderer.code = function (code: string, info: string | undefined): string {
  const safeCode = code ?? '';
  const lang = (info || '').trim().split(/\s+/, 1)[0];
  let highlighted = escapeHtml(safeCode);
  try {
    if (lang && hljs.getLanguage(lang)) {
      highlighted = hljs.highlight(safeCode, { language: lang }).value;
    } else if (!lang && safeCode) {
      highlighted = hljs.highlightAuto(safeCode).value;
    }
  } catch {
    // 高亮失败只降级当前代码块；未知显式语言不自动猜测成其他语言。
  }
  return renderCodeBlock(highlighted, info);
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).codespan = function (code: string): string {
  return `<code class="md-code-inline">${code}</code>`;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).link = function (href: string, title: string | null, text: string): string {
  return `<a href="${escapeMarkedAttribute(href)}"${titleAttribute(title)} target="_blank" rel="noopener" class="md-link">${text}</a>`;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).heading = function (text: string, depth: number): string {
  return `<h${depth} class="md-h${depth}">${text}</h${depth}>\n`;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).hr = function (): string {
  return '<hr class="md-hr">\n';
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).blockquote = function (quote: string): string {
  return `<blockquote class="md-blockquote">${quote}</blockquote>\n`;
};

renderer.table = function (header: string, body: string): string {
  return '<div class="md-table-wrap" role="region" aria-label="表格（可横向滚动）" tabindex="0">'
    + `<table class="md-table">\n<thead>\n${header}</thead>\n`
    + (body ? `<tbody>${body}</tbody>` : '')
    + '</table></div>\n';
};

/**
 * 后端把 Skill 生成的图片 URL 写成 .../api/skill-images/<文件名>。
 * C–C/S 架构下没有共享的 /api/ 反代（执行节点可能在中继另一端），所以
 * skill 图片不再用 <img src> 直连，而是渲染成带 data-skill-file 的占位
 * <img>，由 MessageBubble 通过 getSkillImage RPC 走数据通道按需加载。
 * 这样本地直连 / 经中继 / QWebChannel 三种模式行为统一。
 */
function skillImageFilename(href: string): string | null {
  const m = (href || '').match(/\/api\/skill-images\/([^/?#"'\s]+)/);
  return m ? m[1] : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(renderer as any).image = function (href: string, title: string | null, text: string): string {
  const file = skillImageFilename(href);
  const metadata = `alt="${escapeMarkedAttribute(text || '')}"${titleAttribute(title)}`;
  if (file) {
    return `<img data-skill-file="${escapeMarkedAttribute(file)}" ${metadata} class="md-img skill-img" />\n`;
  }
  return `<img src="${escapeMarkedAttribute(href)}" ${metadata} loading="lazy" class="md-img" />\n`;
};

const diagramFence: RendererExtension = {
  name: 'awuDiagramFence',
  renderer(token) {
    const source = renderCodeBlock(escapeHtml(token.text), token.lang);
    return `<div data-diagram-block="${escapeHtml(token.scope)}" data-diagram-format="${token.format}">${source}</div>\n`;
  },
};

// Marked 也会把流式未闭合的围栏标记为 code。使用原始 token 核对结束符，
// 兼容列表、引用和波浪线围栏，避免在每个增量上解析半张图。
function markDiagramFence(token: Token, scope: string): void {
  if (token.type !== 'code') return;
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
  if (!opening) return;
  const format = diagramFormat(token.lang?.trim().split(/\s+/, 1)[0] || '', token.text);
  if (!format) return;
  const raw = token.raw.trimEnd();
  const lastLine = raw.lastIndexOf('\n');
  if (lastLine < 0) return;
  const closing = raw.slice(lastLine + 1).trimStart();
  if (!closing.startsWith(opening) || ![...closing].every(char => char === opening[0])) return;
  Object.assign(token, { type: diagramFence.name, scope, format });
}

const markdownOptions = {
  renderer,
  extensions: [diagramFence],
  gfm: true,    // GitHub Flavored Markdown（表格、task list 等）
  breaks: true, // 单换行 → <br>
};
marked.use(markdownOptions);
const citationMarkdown = new Marked(markdownOptions, {
  extensions: [codexFileCitationExtension(escapeHtml)],
});

interface ProtectedInlineImage {
  placeholder: string;
  dataUri: string;
  alt: string;
  title: string | null;
  original: string;
}

const INLINE_IMAGE_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp',
  'image/gif', 'image/bmp', 'image/tiff',
]);
const MAX_INLINE_IMAGE_BASE64_CHARS = 64 * 1024 * 1024;
const MAX_INLINE_IMAGES_TO_RENDER = 12;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// marked v9 已转义 title/alt 中的实体；仅转义裸字符，防止二次编码。
function escapeMarkedAttribute(value: string): string {
  return value.replace(/&(?!(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);)/gi, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function titleAttribute(title: string | null): string {
  return title == null ? '' : ` title="${escapeMarkedAttribute(title)}"`;
}

function isBase64Payload(value: string, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    const code = value.charCodeAt(index);
    const valid = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47
      || code === 45 || code === 95 || code === 61;
    if (!valid) return false;
  }
  return true;
}

/**
 * marked v9 在解析约 8MB 的 inline data image 时会在 blockTokens 正则中栈溢出。
 * 这里用线性扫描先把图片替换成短占位，Markdown 完成后再恢复成 <img>。
 * 新消息已经由 backend 落盘；这条路径主要用于修复旧 Session 中遗留的 Base64。
 */
function protectInlineDataImages(src: string): {
  markdown: string;
  images: ProtectedInlineImage[];
} {
  let placeholderPrefix = 'AWUINLINEIMAGEPLACEHOLDER';
  while (src.includes(placeholderPrefix)) placeholderPrefix += 'X';

  const images: ProtectedInlineImage[] = [];
  const chunks: string[] = [];
  let cursor = 0;
  let searchFrom = 0;
  let processed = 0;

  while (searchFrom < src.length) {
    const dataMarker = src.indexOf('](data:image/', searchFrom);
    if (dataMarker < 0) break;
    const imageStart = src.lastIndexOf('![', dataMarker);
    if (imageStart < cursor) {
      searchFrom = dataMarker + 2;
      continue;
    }
    const alt = src.slice(imageStart + 2, dataMarker);
    if (alt.includes('\n') || alt.includes(']')) {
      searchFrom = dataMarker + 2;
      continue;
    }
    const uriStart = dataMarker + 2;
    const base64Marker = src.indexOf(';base64,', uriStart);
    if (base64Marker < 0 || base64Marker - uriStart > 96) {
      searchFrom = dataMarker + 2;
      continue;
    }
    let close = src.indexOf(')', base64Marker + 8);
    if (close < 0) {
      // 未闭合的巨型 data URI 同样不能交给 marked；截掉剩余损坏载荷。
      chunks.push(src.slice(cursor, imageStart), '[内联图片数据不完整，无法显示]');
      cursor = src.length;
      searchFrom = src.length;
      break;
    }

    chunks.push(src.slice(cursor, imageStart));
    const mime = src.slice(uriStart + 5, base64Marker).toLowerCase();
    const payloadStart = base64Marker + 8;
    let payloadEnd = close;
    let title: string | null = null;
    // 标题不属于 Base64 载荷。线性扫描后缀，避免把巨型 URI 交回 marked。
    let suffix = payloadStart;
    while (suffix < close) {
      const char = src.charCodeAt(suffix);
      if (char <= 32 || char > 127) break;
      suffix += 1;
    }
    if (suffix < close) {
      payloadEnd = suffix;
      while (/\s/.test(src[suffix] || '') && suffix < src.length) suffix += 1;
      const delimiter = src[suffix];
      if (delimiter === '"' || delimiter === "'" || delimiter === '(') {
        const endDelimiter = delimiter === '(' ? ')' : delimiter;
        suffix += 1;
        const titleParts: string[] = [];
        while (suffix < src.length && src[suffix] !== endDelimiter) {
          if (src[suffix] === '\\' && /[!-/:-@\[-\x60{-~]/.test(src[suffix + 1] || '')) suffix += 1;
          titleParts.push(src[suffix++]);
        }
        if (src[suffix] === endDelimiter) {
          suffix += 1;
          while (suffix < src.length && /\s/.test(src[suffix])) suffix += 1;
          if (src[suffix] === ')') { close = suffix; title = titleParts.join(''); }
          else payloadEnd = close; // 不完整/损坏后缀仍进入已有无效载荷提示。
        } else payloadEnd = close;
      } else if (src[suffix] !== ')') payloadEnd = close;
    }
    const payloadLength = payloadEnd - payloadStart;
    const canRender = INLINE_IMAGE_MIME_TYPES.has(mime)
      && payloadLength > 0
      && payloadLength <= MAX_INLINE_IMAGE_BASE64_CHARS
      && images.length < MAX_INLINE_IMAGES_TO_RENDER
      && isBase64Payload(src, payloadStart, payloadEnd);

    if (canRender) {
      const placeholder = `${placeholderPrefix}${processed}END`;
      images.push({
        placeholder,
        dataUri: src.slice(uriStart, payloadEnd),
        alt,
        title,
        original: src.slice(imageStart, close + 1),
      });
      chunks.push(placeholder);
    } else {
      chunks.push(payloadLength > MAX_INLINE_IMAGE_BASE64_CHARS
        ? '[内联图片超过 64MB，已阻止渲染]'
        : '[内联图片格式无效，已阻止渲染]');
    }
    processed += 1;
    cursor = close + 1;
    searchFrom = cursor;
  }

  chunks.push(src.slice(cursor));
  return { markdown: chunks.join(''), images };
}

function restoreInlineDataImages(html: string, images: ProtectedInlineImage[]): string {
  if (!images.length) return html;
  // 代码示例中的图片语法仍是代码，不把保护占位恢复成可见图片。
  let restored = html.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, code => {
    for (const image of images) code = code.split(image.placeholder).join(escapeHtml(image.original));
    return code;
  });
  for (const image of images) {
    const tag = `<img src="${image.dataUri}" alt="${escapeMarkedAttribute(image.alt)}"${titleAttribute(image.title)} loading="lazy" class="md-img" />`;
    restored = restored.split(image.placeholder).join(tag);
  }
  return restored;
}

export function markdownToHtml(src: string, diagramScope?: string): string {
  const protectedSource = protectInlineDataImages(src || '');
  let html: string;
  try {
    const parser = protectedSource.markdown.includes(codexFileCitationMarker) ? citationMarkdown : marked;
    const options = diagramScope && /(?:`{3}|~{3})/.test(protectedSource.markdown)
      ? { walkTokens: (token: Token) => markDiagramFence(token, diagramScope) } : undefined;
    html = parser.parse(protectedSource.markdown, options) as string;
  } catch (error) {
    // 单条异常消息不能再击穿整个 React 应用。回退内容严格转义并限长。
    console.error('[markdown] render failed, using safe fallback:', error);
    const limit = 200_000;
    const body = protectedSource.markdown.length > limit
      ? `${protectedSource.markdown.slice(0, limit)}\n\n[内容过长，已截断]`
      : protectedSource.markdown;
    html = `<div class="md-render-warning">Markdown 渲染失败，已使用安全文本模式。</div>`
      + `<div style="white-space:pre-wrap">${escapeHtml(body)}</div>`;
  }
  return `<div class="md-content">${restoreInlineDataImages(html, protectedSource.images)}</div>`;
}

export function formatCodexFileCitations(text: string): string {
  return formatCitationText(text, source => citationMarkdown.lexer(protectInlineDataImages(source).markdown));
}

export interface MarkdownOutlineItem {
  id: string;
  level: number;
  title: string;
}

function decodeHeadingText(fragment: string): string {
  const withoutTags = fragment.replace(/<[^>]*>/g, ' ');
  if (typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = withoutTags;
    return textarea.value.replace(/\s+/g, ' ').trim();
  }
  return withoutTags
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 给一份已经渲染的 Markdown 文档注入稳定且唯一的标题锚点，并返回目录模型。
 * 不在普通聊天气泡中默认注入 id，避免多个消息里的同名标题污染整页锚点。
 */
export function markdownHtmlWithOutline(renderedHtml: string): {
  html: string;
  outline: MarkdownOutlineItem[];
} {
  const outline: MarkdownOutlineItem[] = [];
  let index = 0;
  const html = (renderedHtml || '').replace(
    /<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/gi,
    (_whole, rawLevel: string, rawAttrs: string, body: string) => {
      index += 1;
      const level = Number(rawLevel);
      const id = `awu-md-heading-${index}`;
      const attrs = String(rawAttrs || '').replace(/\s+id=(?:"[^"]*"|'[^']*')/i, '');
      outline.push({ id, level, title: decodeHeadingText(body) || `未命名标题 ${index}` });
      return `<h${level}${attrs} id="${id}" tabindex="-1">${body}</h${level}>`;
    },
  );
  return { html, outline };
}

// ── 导出工具函数（不变）───────────────────────────────────────
export function messagesToMarkdown(
  messages: Array<{ role: string; content: string; timestamp?: number }>,
): string {
  return messages
    .map((msg) => {
      const role = msg.role === 'user' ? '## 🧑 User' : '## 🤖 Assistant';
      const time = msg.timestamp ? `\n*${new Date(msg.timestamp).toLocaleString()}*\n` : '';
      return `${role}${time}\n\n${msg.content}`;
    })
    .join('\n\n---\n\n');
}

export function messagesToJson(
  messages: Array<{ role: string; content: string; timestamp?: number }>,
): string {
  return JSON.stringify(messages, null, 2);
}
