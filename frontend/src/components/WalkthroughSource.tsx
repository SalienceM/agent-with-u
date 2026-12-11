import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WalkReport } from '../utils/codeWalkthrough';
import { isBaselineWalk } from '../utils/walkthroughStore';
import type { WalkCallDelta, WalkMethodDelta } from '../utils/javaWalkthrough';
import type { FlowDelta } from '../utils/javaFlow';
import { calculateReviewDiff } from '../utils/syncReviewDiff';

const rowHeight = 22;
type Side = 'base' | 'head';
export type SourceScroll = Partial<Record<Side, { top: number; left: number }>>;
interface SourceProps {
  report: WalkReport;
  method: WalkMethodDelta;
  call?: WalkCallDelta;
  flow?: { site: FlowDelta; branch: string };
  scroll: SourceScroll;
  onAppend: (text: string) => { ok: true } | { ok: false; reason: string };
}
interface FileSideProps {
  side: Side;
  text?: string;
  path: string;
  version: string;
  line?: number;
  column?: number;
  expression?: string;
  locationKind: string;
  changed: ReadonlySet<number>;
  scroll: SourceScroll;
}
const mutedStyle: React.CSSProperties = { color: 'var(--theme-text-muted)', fontSize: 12 };
const evidenceButton: React.CSSProperties = { color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)',
  borderRadius: 'var(--ui-radius-sm, 2px)', font: 'inherit', padding: '4px 8px', minHeight: 30, cursor: 'pointer' };

const FileSide: React.FC<FileSideProps> = ({ side, text, path, version, line, column, expression, changed, scroll, locationKind }) => {
  const viewport = useRef<HTMLDivElement>(null);
  const showColumn = useRef(!scroll[side]);
  const lines = useMemo(() => text?.replace(/\r\n|\r/g, '\n').split('\n') ?? [], [text]);
  const [top, setTop] = useState(0);
  const label = side === 'base' ? '基准' : '目标';
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const saved = scroll[side];
    el.scrollTop = saved?.top ?? Math.max(0, ((line ?? 1) - 1) * rowHeight - el.clientHeight / 3);
    el.scrollLeft = saved?.left ?? 0;
    setTop(el.scrollTop);
  }, [line, side, scroll]);
  useLayoutEffect(() => {
    const el = viewport.current;
    const token = el?.querySelector<HTMLElement>('[data-call-token]');
    if (!showColumn.current || !el || !token) return;
    const offset = token.getBoundingClientRect().left - el.getBoundingClientRect().left;
    if (offset > el.clientWidth - 40) el.scrollLeft += offset - 70;
    showColumn.current = false;
  }, [top, line]);
  const first = Math.max(0, Math.floor(top / rowHeight) - 10);
  return <section aria-label={label + '源码'} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 180,
    border: '1px solid var(--theme-border)', background: 'var(--theme-bg)' }}>
    <header style={{ padding: '8px 12px', borderBottom: '1px solid var(--theme-border)', overflowWrap: 'anywhere' }}>
      <strong>{label} · {version}</strong>
      <div style={mutedStyle}>{path}{line ? ` · ${locationKind} L${line}${column ? ':' + column : ''}` : ' · 此侧无匹配' + locationKind}</div>
    </header>
    {text === undefined ? <p style={{ ...mutedStyle, margin: 12 }}>此版本的快照未收录此文件。</p>
      : <div ref={viewport} tabIndex={0} aria-label={label + '完整文件'} onScroll={event => {
        const el = event.currentTarget;
        scroll[side] = { top: el.scrollTop, left: el.scrollLeft };
        setTop(el.scrollTop);
      }} style={{ minHeight: 0, flex: 1, overflow: 'auto', position: 'relative', font: `12px/${rowHeight}px Consolas, monospace` }}>
        <div style={{ minWidth: '100%', width: 'max-content', paddingTop: first * rowHeight,
          height: lines.length * rowHeight, boxSizing: 'border-box' }}>
          {lines.slice(first, first + 120).map((value, index) => {
            const number = first + index + 1, selected = line === number, difference = changed.has(number);
            const start = column && selected ? column - 1 : -1;
            const end = start + (expression?.split(/[\r\n]/, 1)[0].length || 1);
            return <div key={number} data-line={number} data-location={selected || undefined} data-changed={difference || undefined}
              style={{ whiteSpace: 'pre', height: rowHeight, display: 'flex', minWidth: '100%',
                boxShadow: selected ? 'inset 4px 0 var(--theme-accent)' : undefined,
                background: selected ? 'var(--theme-accent-bg)' : difference ? side === 'base' ? 'rgba(239,68,68,.14)' : 'rgba(34,197,94,.15)' : undefined }}>
              <span aria-hidden style={{ userSelect: 'none', color: selected ? 'var(--theme-accent)' : 'var(--theme-text-muted)',
                width: 60, paddingRight: 9, textAlign: 'right', flexShrink: 0 }}>{selected ? '▸' : difference ? side === 'base' ? '−' : '+' : ''} {number}</span>
              <code style={{ font: 'inherit', paddingRight: 12 }}>{start < 0 ? value : <>{value.slice(0, start)}
                <mark data-call-token style={{ background: 'var(--theme-accent-bg)', color: 'inherit', borderBottom: '2px solid var(--theme-accent)' }}>
                  {value.slice(start, end)}</mark>{value.slice(end)}</>}</code>
            </div>;
          })}
        </div>
      </div>}
  </section>;
};

export const WalkthroughSource: React.FC<SourceProps> = ({ report, method, call, flow, scroll, onAppend }) => {
  const [feedback, setFeedback] = useState(''), [manualCopy, setManualCopy] = useState('');
  const locationKind = flow ? '流程现场' : call ? '调用点' : '定义';
  const fileSide = (side: Side) => {
    const point = flow ? flow.site[side] : call?.[side];
    const location = flow || call ? point : method[side];
    const path = location?.path ?? method[side]?.path ?? (method.head || method.base)!.path;
    const version = report[side];
    return { side, path, text: version.files.find(file => file.path === path)?.text, line: location?.line,
      column: point?.column, expression: point?.expression,
      version: version.kind === 'worktree' ? '工作区快照' : version.version.slice(0, 12) };
  };
  const base = fileSide('base'), head = fileSide('head');
  const baselineOnly = isBaselineWalk(report);
  const evidence = () => {
    const site = call?.head || call?.base;
    const parts = ['Java 代码走查', flow ? '流程分支 ' + flow.branch : site ? `被调用方法 ${site.calleeId}\n调用方 ${site.callerId}` : `方法 ${method.id}`];
    if (report.scopePath) parts.push('分析子目录 ' + report.scopePath);
    for (const file of baselineOnly ? [base] : [base, head]) {
      const version = report[file.side], anchor = file.line ?? (flow ? undefined : method[file.side]?.line);
      parts.push('', (file.side === 'base' ? '基准' : '目标') + (version.kind === 'worktree' ? '工作区快照 ' : '提交 ') + version.version,
        file.path + (file.line ? ':' + file.line + (file.column ? ':' + file.column : '') : ''));
      if (!file.line) parts.push('此侧无匹配' + locationKind + '。');
      const step = flow?.site[file.side];
      if (step) parts.push('方法 ' + step.methodId, '动作 ' + step.label);
      const found = step ?? call?.[file.side];
      if (found) parts.push((found.certainty === 'candidate' ? '候选匹配' : '静态匹配') + (found.guard ? ' · 条件 ' + found.guard : ''));
      if (!anchor || file.text === undefined) continue;
      const lines = file.text.replace(/\r\n|\r/g, '\n').split('\n');
      const first = Math.max(1, anchor - 2), last = Math.min(lines.length, anchor + 2);
      parts.push(`${flow ? '流程现场' : file.line && call ? '调用现场' : '方法定义附近'} L${first}–L${last}`);
      for (let i = first; i <= last; i++) {
        const line = lines[i - 1];
        // 长行保留实际调用列附近的字符；显式标出省略，避免把拼接显示当成原文。
        const start = i === file.line && file.column ? Math.max(0, file.column - 101) : 0;
        parts.push(`${i} | ${start ? '…' : ''}${line.slice(start, start + 480)}${line.length > start + 480 ? '…' : ''}`);
      }
    }
    return parts.join('\n');
  };
  const copy = async () => {
    const text = evidence();
    try { await navigator.clipboard.writeText(text); setManualCopy(''); setFeedback('已复制提问材料。'); }
    catch { setManualCopy(text); setFeedback('请从下方文本框复制提问材料。'); }
  };
  const highlights = useMemo(() => {
    const left = new Set<number>(), right = new Set<number>();
    if (base.text === undefined || head.text === undefined || base.text === head.text) return { left, right };
    const encoder = new TextEncoder();
    const diff = calculateReviewDiff(encoder.encode(base.text), encoder.encode(head.text), head.path, { deadlineMs: 100 });
    if (diff.status !== 'ok') return { left, right, skipped: true };
    for (const row of diff.rows) if (row.kind === 'change') {
      if (row.left !== null) left.add(row.left + 1);
      if (row.right !== null) right.add(row.right + 1);
    }
    return { left, right };
  }, [base.text, head.text, head.path]);
  return <>
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', paddingBottom: 7 }}>
      <button type="button" style={evidenceButton} data-walk-focus="append" onClick={() => {
        const result = onAppend(evidence());
        setFeedback(result.ok ? '走查材料已追加到当前会话草稿。' : result.reason);
      }}>带到当前对话</button>
      <button type="button" style={evidenceButton} data-walk-focus="copy" onClick={() => void copy()}>复制提问材料</button>
      {feedback && <span role="status" style={mutedStyle}>{feedback}</span>}
    </div>
    {manualCopy && <textarea readOnly aria-label="提问材料" rows={3} value={manualCopy}
      onFocus={event => event.currentTarget.select()} style={{ width: '100%', boxSizing: 'border-box' }} />}
    {highlights.skipped && <p style={mutedStyle}>此文件超出行差异计算范围，仍可浏览两侧完整源码。</p>}
    <div style={{ display: 'grid', gap: 8, flex: 1, minHeight: 0, gridAutoRows: 'minmax(185px, 1fr)',
      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))' }}>
      <FileSide {...base} changed={highlights.left} scroll={scroll} locationKind={locationKind} />
      {!baselineOnly && <FileSide {...head} changed={highlights.right} scroll={scroll} locationKind={locationKind} />}
    </div>
  </>;
};
