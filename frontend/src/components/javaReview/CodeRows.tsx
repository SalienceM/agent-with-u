import React, { useMemo } from 'react';
import type { Origin, Side } from '../../utils/javaReview';
import type { DiffRow } from '../../utils/syncReviewDiff';
import { reviewLine, useReviewCode, type ReviewCode } from './reviewCode';
import { sideName } from './ui';

export const height = 18;
export const codeTheme = `
.review-code {
  --bg:#1e1f22; --fg:#bcbec4; --gutter:#91949f; --guide:#41444b; --focus:#2b2d36; --caret:#73b3ff;
  --keyword:#cf8e6d; --annotation:#d5b75d; --type:#9fbfe5; --method:#ffc66d; --property:#b3ae60;
  --string:#79b77b; --number:#72a7d7; --constant:#c694c6; --comment:#8d929a; --tag:#e8bf6a;
  --add:#7bc99e; --remove:#fa9692; --added:#20382e; --removed:#41282c;
  color:var(--fg); background:var(--bg);
}
[data-markdown-theme="light"] .review-code {
  --bg:#fff; --fg:#25272b; --gutter:#686e79; --guide:#dadce0; --focus:#edf3ff; --caret:#3574f0;
  --keyword:#0033b3; --annotation:#916400; --type:#205579; --method:#00627a; --property:#7c5700;
  --string:#067d17; --number:#1750eb; --constant:#871094; --comment:#676b70; --tag:#0033b3;
  --add:#137142; --remove:#ba3039; --added:#e4f5e8; --removed:#ffebeb;
}
.review-code .fold-toggle:hover, .review-code .fold-toggle:focus-visible { --gutter:var(--caret) }
`;

interface Props {
  side: Side; text: string[]; rows?: DiffRow[]; count: number; start: number; end: number;
  point: Origin; select: (point: Origin) => void; indent: number;
  shown?: number[]; folds: Map<number, number>; toggleFold: (side: Side, index: number, closing: number) => void;
}

// 横向宽度取自整份源码，避免长行离开虚拟窗口后，水平滚动条和阅读位置一起跳变。
function columns(rows: string[], tab: number, indents?: Map<number, number>) {
  let max = 0, offset = 0;
  for (const text of rows) {
    const indent = indents?.get(offset);
    let width = indent ?? 0, i = 0;
    if (indent !== undefined) while (text[i] === ' ' || text[i] === '\t') i++;
    for (; i < text.length; i++) {
      const code = text.charCodeAt(i);
      width += code === 9 ? tab - width % tab : code >= 0x2e80 ? 2 : 1;
    }
    max = Math.max(max, width);
    offset += text.length + 1;
  }
  return max;
}

const gutterButton: React.CSSProperties = { font: 'inherit', border: 0, padding: 0, cursor: 'pointer', background: 'transparent',
  whiteSpace: 'pre', color: 'var(--gutter)', userSelect: 'none' };

const CodeLine = React.memo(function CodeLine({ side, file, num, index, code, text, gutter, changed, selected, hidden, toggleFold, select }:
  Pick<Props, 'side' | 'select' | 'toggleFold'> & { file: string; num: number; index: number; code: ReviewCode; text: string;
    gutter: number; changed: boolean; selected: boolean; hidden: number }) {
  const { leading, width, tokens, foldEnd } = useMemo(() => reviewLine(code, num, text), [code, num, text]);
  const parts: React.ReactNode[] = [];
  let at = leading.length;
  for (const { start, end, kind } of tokens) {
    if (end <= at) continue;
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<span key={start} data-token={kind} style={{ color: 'var(--' + kind + ')' }}>{text.slice(Math.max(start, at), end)}</span>);
    at = end;
  }
  const label = sideName[side] + '第 ' + (num + 1) + ' 行';
  const toggle = () => toggleFold(side, index, foldEnd);
  const canFold = hidden > 0 || foldEnd > num + 1;
  return <div style={{ display: 'flex', height, background: changed ? side === 'base' ? 'var(--removed)' : 'var(--added)'
    : selected ? 'var(--focus)' : undefined, boxShadow: selected ? 'inset 0 -1px var(--guide)' : undefined }}>
    <div style={{ position: 'sticky', left: 0, display: 'flex', flexShrink: 0, width: (gutter + 3) + 'ch',
      background: 'var(--bg)', boxShadow: selected ? 'inset 3px 0 var(--caret)' : undefined }}>
      <button type="button" tabIndex={selected ? 0 : -1} title="定位到这一行" onClick={() => select({ file, side, line: num + 1 })}
        aria-label={label} aria-current={selected ? 'location' : undefined} style={{ ...gutterButton, width: gutter + 'ch',
          textAlign: 'right', color: changed ? side === 'head' ? 'var(--add)' : 'var(--remove)' : selected ? 'var(--caret)' : 'var(--gutter)' }}>
        {changed ? side === 'head' ? '+ ' : '− ' : ''}{num + 1}</button>
      {canFold && <button type="button" className="fold-toggle" title={hidden ? '展开代码' : '折叠代码'}
        aria-label={(hidden ? '展开' : '折叠') + label} aria-expanded={!hidden} onClick={toggle}
        style={{ ...gutterButton, width: '3ch', display: 'grid', placeItems: 'center' }}>
        <svg aria-hidden width="11" height="11" viewBox="0 0 12 12" style={{ transform: hidden ? undefined : 'rotate(90deg)' }}>
          <path d="M4 2l4 4-4 4" stroke="currentColor" fill="none" strokeWidth="1.5" />
        </svg>
      </button>}
    </div>
    <span data-source-line={num + 1} style={{ whiteSpace: 'pre', tabSize: code.tab, flexShrink: 0 }}>
      <span style={{ display: 'inline-block', width: width + 'ch', height, verticalAlign: 'top', overflow: 'hidden',
        background: 'repeating-linear-gradient(90deg,var(--guide) 0 1px,transparent 1px ' + code.guide + 'ch)' }}>{leading}</span>
      {parts}{text.slice(at)}
    </span>
    {!!hidden && <button type="button" onClick={toggle} style={{ ...gutterButton, marginLeft: 8, color: 'var(--caret)' }}>… {hidden} 行</button>}
  </div>;
});

// 保留固定行高和滚动锚点。只为当前可见窗口及预读区生成着色片段。
export const CodeRows = React.memo(function CodeRows({ side, text, rows, count, start, end, point, select, indent, shown, folds, toggleFold }: Props) {
  const code = useReviewCode(point.file, text, indent);
  const cell = side === 'base' ? 'left' : 'right';
  const gutter = Math.max(5, String(text.length).length + 2);
  const width = useMemo(() => columns(text, code.tab, code.indents), [text, code.tab, code.indents]);
  return <div style={{ position: 'relative', height: count * height, minWidth: '100%', width: (width + gutter + 5) + 'ch',
    fontFamily: '"JetBrains Mono", Consolas, "SFMono-Regular", monospace', fontSize: 12, lineHeight: height + 'px', fontVariantLigatures: 'none' }}>
    <div style={{ position: 'absolute', top: start * height, left: 0, right: 0 }}>
      {Array.from({ length: Math.max(0, end - start) }, (_, offset) => {
        const index = shown?.[start + offset] ?? start + offset;
        const num = rows ? rows[index][cell] : index < text.length ? index : null;
        if (num === null) return <div key={index} style={{ height }} />;
        return <CodeLine key={index} {...{ side, num, index, select, gutter, toggleFold, code }} file={point.file} text={text[num]}
          changed={rows?.[index].kind === 'change'} selected={point.side === side && num === point.line - 1}
          hidden={(folds.get(index) ?? index) - index} />;
      })}
    </div>
  </div>;
});
