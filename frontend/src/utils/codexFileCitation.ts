import { marked, type RendererExtension, type TokenizerExtension, type TokensList } from 'marked';

const marker = ':codex-file-citation{';
export { marker as codexFileCitationMarker };
const tokenType = 'codexFileCitation';

function startOfCitation(src: string): number {
  const index = src.indexOf(marker);
  return index > 0 && src[index - 1] === ':' ? index - 1 : index;
}

interface Citation {
  path: string;
  attributes: Map<string, string>;
}

interface CitationToken {
  type: typeof tokenType;
  raw: string;
  citation?: Citation;
}

function readCitation(src: string): CitationToken | undefined {
  const prefix = src.startsWith(marker) ? marker : ':' + marker;
  if (!src.startsWith(prefix)) return;
  const attributes = new Map<string, string>();
  const field = /([a-zA-Z_][\w-]*)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/y;
  let cursor = prefix.length;
  while (cursor < src.length) {
    const beforeSpace = cursor;
    while (cursor < src.length && /[ \t\n\r]/.test(src[cursor])) cursor++;
    if (src[cursor] === '}') {
      const raw = src.slice(0, cursor + 1);
      const path = attributes.get('path')?.trim();
      return { type: tokenType, raw, citation: path ? { path, attributes } : undefined };
    }
    if (attributes.size && beforeSpace === cursor) break;
    field.lastIndex = cursor;
    const match = field.exec(src);
    if (!match || attributes.has(match[1])) break;
    const quote = match[2] === undefined ? "'" : '"';
    // Windows 路径中的反斜杠是原文；仅解开与当前属性引号配对的转义。
    const value = (match[2] ?? match[3]).split('\\' + quote).join(quote);
    if (/[\x00-\x1f\x7f]/.test(value)) break;
    attributes.set(match[1], value);
    cursor = field.lastIndex;
  }

  // 流式半截或损坏的属性按文字显示，不让其中的 HTML/链接被再次解释，
  // 也不影响下一行或同一行的下一条引用。
  let quote = '';
  let end = prefix.length;
  for (; end < src.length; end++) {
    const char = src[end];
    if (char === ':' && (src.startsWith(marker, end) || src.startsWith(':' + marker, end))) break;
    if (end >= cursor && (char === '\n' || char === '\r')) break;
    if (quote) {
      if (char === '\\' && src[end + 1] === quote) end++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '}') {
      end++;
      break;
    }
  }
  return { type: tokenType, raw: src.slice(0, end) };
}

function citationParts({ path, attributes }: Citation) {
  const name = path.split(/[\\/]/).pop() || path;
  const purpose = attributes.get('purpose');
  const purposeLabel = purpose === 'source' ? '来源' : purpose === 'output' ? '产出' : '文件';
  const sheet = attributes.get('sheet');
  const range = attributes.get('range');
  const object = attributes.get('object_id');
  const objectLabel = attributes.get('label');
  const sheetLocation = [sheet, range || object].filter(Boolean).join('!');
  const pageNumber = attributes.get('page_number');
  const pageId = attributes.get('page_id');
  const location = [sheetLocation, object && objectLabel, pageNumber && `第 ${pageNumber} 页`, pageId && `幻灯片 ${pageId}`]
    .filter(Boolean).join(' · ');
  return { name, purposeLabel, location };
}

export function codexFileCitationExtension(escapeHtml: (text: string) => string): TokenizerExtension & RendererExtension {
  return {
    name: tokenType,
    level: 'inline',
    start: startOfCitation,
    tokenizer(src, tokens) {
      if (this.lexer.state.inRawBlock || this.lexer.state.inLink) return;
      const previous = tokens[tokens.length - 1];
      if (src.startsWith(marker) && previous?.type === 'escape' && previous.raw === '\\:') return;
      return readCitation(src);
    },
    renderer(token) {
      const { raw, citation } = token as CitationToken;
      if (!citation) return escapeHtml(raw);
      const { name, purposeLabel, location } = citationParts(citation);
      const path = escapeHtml(citation.path);
      const metadata = [['mode', 'mode'], ['artifact_kind', 'kind'], ['purpose', 'purpose'], ['sheet', 'sheet'],
        ['range', 'range'], ['object_id', 'object-id'], ['page_id', 'page-id'], ['page_number', 'page-number']]
        .map(([key, attr]) => {
          const value = citation.attributes.get(key);
          return value ? ` data-citation-${attr}="${escapeHtml(value)}"` : '';
        }).join('');
      return `<span class="md-file-citation" data-citation-path="${path}"${metadata} title="${path}">`
        + `<span class="md-citation-purpose">${purposeLabel}</span> <span class="md-citation-name">${escapeHtml(name)}</span>`
        + (location ? ` <span class="md-citation-location">${escapeHtml(location)}</span>` : '') + '</span>';
    },
  };
}

/** 只替换纯文本视图中的引用，原始 Markdown、换行以及相同内容的代码示例仍保持原样。 */
export function formatCitationText(text: string, lex: (text: string) => TokensList): string {
  if (!text.includes(marker)) return text;
  // marked 的嵌套 token 没有源位置。在仅用于词法分析的副本中标出偏移，
  // 因而即使同一个引用在正文/代码中多次出现，也只替换真正匹配的 token。
  let offsetKey = '_awu_offset';
  while (text.includes(offsetKey)) offsetKey += offsetKey;
  const annotated = text.replace(/:{1,2}codex-file-citation\{/g,
    (prefix, offset: number) => `${prefix}${offsetKey}="${offset}" `);
  const offsets: number[] = [];
  try {
    marked.walkTokens(lex(annotated), token => {
      if (token.type !== tokenType) return;
      const citation = (token as CitationToken).citation;
      if (citation) offsets.push(Number(citation.attributes.get(offsetKey)));
    });
  } catch {
    return text;
  }
  const chunks: string[] = [];
  let cursor = 0;
  for (const start of offsets.sort((a, b) => a - b)) {
    const token = readCitation(text.slice(start));
    if (!token?.citation || start < cursor) continue;
    const { purposeLabel, name, location } = citationParts(token.citation);
    chunks.push(text.slice(cursor, start), `【${purposeLabel} · ${name}${location ? ' · ' + location : ''}】`);
    cursor = start + token.raw.length;
  }
  return chunks.join('') + text.slice(cursor);
}
