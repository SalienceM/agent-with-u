import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { sides, type JavaReviewClient, type Origin, type Side } from '../../utils/javaReview';
import { sameReviewLines } from '../../utils/javaReviewOverview';
import type { ReviewSource } from '../../utils/javaReviewAttention';
import { calculateReviewDiff } from '../../utils/syncReviewDiff';
import { column, line, link, muted, row, sideName } from './ui';
import { CodeRows, codeTheme, height } from './CodeRows';
import { lineCounts, type LineCounts } from './lineCounts';

interface Props {
  client: Pick<JavaReviewClient, 'source'>;
  reviewId: string;
  point: Origin;
  narrow: boolean;
  flow: boolean;
  indent?: number;
  changesOnly?: boolean;
  onCompared?: (file: string, same: boolean | undefined, counts?: LineCounts) => void;
  onFocusChange?: (source: ReviewSource | null) => void;
  select: (point: Origin) => void;
  snapshot?: Record<Side, string | null>;
}
type Content = { text: string | null; error?: string };
type Pair = Record<Side, Content>;
const block = 12;
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const lines = (raw: string | null) => raw ? raw.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n') : [];

// 折叠基于对齐后的行号，两侧同时隐藏同一区间。改动导航、行号和引用仍使用完整源码。
function projectRows(count: number, folds: Map<number, number>) {
  if (!folds.size) return null;
  const shown: number[] = [];
  const positions = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    positions.set(i, shown.length);
    shown.push(i);
    i = folds.get(i) ?? i;
  }
  return { shown, positions };
}
const emptyFolds = new Map<number, number>();

export const Source: React.FC<Props> = ({ client, reviewId, point, narrow, flow, indent = 0, select, snapshot, changesOnly, onCompared, onFocusChange }) => {
  const [data, setData] = useState<Pair | undefined>(() => snapshot && {
    base: { text: snapshot.base }, head: { text: snapshot.head },
  });
  useEffect(() => {
    if (snapshot) return;
    let current = true;
    const fetch = async (side: Side): Promise<Content> => {
      try { return { text: await client.source(reviewId, side, point.file) }; }
      catch (e) { return { text: null, error: String(e) }; }
    };
    void Promise.all(sides.map(fetch)).then(([base, head]) => { if (current) setData({ base, head }); });
    return () => { current = false; };
  }, [client, reviewId, point.file, snapshot]);

  const same = useMemo(() => !!data && sameReviewLines(data.base.text, data.head.text), [data]);
  const plain = flow || same;
  const text = useMemo(() => ({ base: lines(data?.base.text ?? null), head: lines(data?.head.text ?? null) }), [data]);
  const diff = useMemo(() => {
    if (!data || same || data.base.error || data.head.error) return;
    const encoder = new TextEncoder();
    return calculateReviewDiff(encoder.encode(data.base.text || ''), encoder.encode(data.head.text || ''), point.file, { deadlineMs: 140 });
  }, [data, point.file, same]);
  useBeforePaint(() => {
    if (!data) return;
    if (data.base.error || data.head.error) onCompared?.(point.file, undefined);
    else onCompared?.(point.file, same, same ? undefined : lineCounts(point.file, data.base.text, data.head.text, diff));
  }, [data, same, diff, onCompared, point.file]);
  const aligned = !flow && diff?.status === 'ok' ? diff : null;
  const count = plain ? text[point.side].length : aligned?.rows.length ?? Math.max(text.base.length, text.head.length);
  const [folds, setFolds] = useState(emptyFolds);
  const projection = useMemo(() => projectRows(count, folds), [count, folds]);
  const displayed = projection?.shown.length ?? count;
  const toggleFold = useCallback((side: Side, index: number, closing: number) => {
    setFolds(old => {
      const next = new Map(old);
      if (!next.delete(index)) {
        const key = side === 'base' ? 'left' : 'right';
        let end = index;
        while (end + 1 < count) {
          const num = aligned ? aligned.rows[end + 1][key] : end + 1;
          if (num != null && num >= closing) break;
          end++;
        }
        if (end > index) next.set(index, end);
      }
      return next;
    });
  }, [aligned, count]);
  useBeforePaint(() => { setFolds(emptyFolds); }, [data, flow, plain ? point.side : null]);
  const single = flow || !!data && (!text.base.length || !text.head.length);
  const selected = useMemo(() => {
    const cell = point.side === 'base' ? 'left' : 'right';
    const index = aligned?.rows.findIndex(r => r[cell] === point.line - 1) ?? -1;
    return index < 0 ? point.line - 1 : index;
  }, [aligned, point.line, point.side]);

  // 只跟随明确选中的行和已载入的快照，虚拟滚动、窗口宽度变化都不会重新取证。
  useBeforePaint(() => {
    if (!onFocusChange || (same && changesOnly)) return;
    onFocusChange({ data, text, aligned, selected, same });
    return () => onFocusChange(null);
  }, [onFocusChange, data, text, aligned, selected, same, changesOnly]);

  const views = useRef<Partial<Record<Side, HTMLDivElement | null>>>({});
  const top = useRef(0);
  const offsets = useRef({ base: 0, head: 0 });
  const [view, setView] = useState({ first: 0, size: 48 });
  const sync = useCallback((target: number, from?: Side) => {
    const nodes = views.current;
    const viewport = (from && nodes[from]) || nodes.base || nodes.head;
    if (!viewport?.clientHeight) {
      // 窄屏目录和后台标签会暂时隐藏源码，待显示后再恢复位置。
      if (!from) top.current = target;
      return;
    }
    if (!from && viewport.scrollTop !== target) viewport.scrollTop = target;
    const y = top.current = viewport.scrollTop;
    for (const side of sides) {
      const node = nodes[side];
      if (!node) continue;
      if (node !== viewport && node.scrollTop !== y) node.scrollTop = y;
      // 两侧横向滚动条可能导致最大高度不同。只记录对侧实际落点，避免回写拖动中的主栏。
      offsets.current[side] = node.scrollTop;
    }
    const first = Math.floor(y / height), size = Math.ceil(viewport.clientHeight / height);
    setView(old => first === old.first && size === old.size ? old : { first, size });
  }, []);
  useBeforePaint(() => {
    if (!data) return;
    const observer = new ResizeObserver(() => sync(top.current));
    for (const node of Object.values(views.current)) if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [data, flow, point.side, sync]);
  const reveal = useCallback((original: number, side: Side) => {
    const index = projection ? projection.positions.get(original) : original;
    if (index === undefined) {
      setFolds(old => new Map([...old].filter(([first, last]) => original <= first || original > last)));
      return;
    }
    const viewport = views.current[side] || views.current.base || views.current.head;
    const y = index * height;
    // 点击可见行只改变选中状态。选择方法、处理流跳转或切换到屏外改动时才需要滚动。
    if (viewport && (y + height <= top.current || y >= top.current + viewport.clientHeight)) {
      const context = viewport.clientHeight ? Math.max(0, viewport.clientHeight - height) : 3 * height;
      sync(Math.max(0, y - Math.min(3 * height, context)));
    }
  }, [sync, projection]);
  // 手动折叠不移动视口；按方法、行号或上一处/下一处跳转时自动展开目标所在区间。
  const pending = useRef<Origin>();
  useBeforePaint(() => {
    pending.current = point;
  }, [data, selected, flow, point]);
  useBeforePaint(() => {
    if (!data || !pending.current) return;
    if (selected >= count || !projection || projection.positions.has(selected)) pending.current = undefined;
    if (selected < count) reveal(selected, point.side);
  }, [data, count, selected, point, flow, projection, reveal]);

  const start = Math.max(0, (Math.floor(view.first / block) - 1) * block);
  const end = Math.min(displayed, start + view.size + 3 * block);
  const pane = (side: Side) => {
    const label = sideName[side];
    const name = side === 'base' ? '改动前' : '改动后';
    const caption = { ...row, color: muted, fontSize: 12, lineHeight: '16px', padding: '2px 9px', borderTop: (narrow || single) && side === 'head' ? line : undefined };
    if (data && !text[side].length) return <div key={side} style={{ ...caption, flexShrink: 0 }}
      role="region" aria-label={label + '源码'}>{name}
      <span>{data[side].error || (data[side].text === null ? '没有此文件' : '空文件')}</span>
    </div>;
    return <div key={side} style={{ ...column, flex: 1, borderRight: !single && !narrow && side === 'base' ? line : undefined }}>
      {(!plain || !data) && <div style={caption}>{name}{!data && ' 正在读取…'}</div>}
      <div ref={node => { views.current[side] = node; }} tabIndex={0} aria-label={label + '源码'} role="region"
        className="review-code" style={{ flex: 1, minHeight: 0, overflow: 'auto', scrollbarGutter: 'stable', overflowAnchor: 'none', overscrollBehavior: 'contain' }}
        onScroll={e => {
          const next = e.currentTarget.scrollTop;
          if (offsets.current[side] !== next) sync(next, side);
        }}>
        <CodeRows side={side} text={text[side]} rows={aligned?.rows} count={displayed} start={start} end={end} point={point}
          select={select} indent={indent} shown={projection?.shown} folds={folds} toggleFold={toggleFold} />
      </div>
    </div>;
  };

  const hunks = aligned?.hunks || [];
  const total = hunks.length;
  const position = projection ? projection.positions.get(selected) ?? -1 : selected;
  const cursor = position >= view.first && position < view.first + view.size ? selected : projection?.shown[view.first] ?? view.first;
  const after = hunks.findIndex(start => start > cursor);
  const prior = (after < 0 ? total : after) - 1;
  const current = aligned?.rows[cursor]?.kind === 'change' ? prior : -1;
  const advance = (direction: number) => {
    if (!aligned || !total) return;
    const next = direction > 0 ? prior + 1 : current >= 0 ? current - 1 : prior;
    const index = hunks[(next + total) % total];
    const change = aligned.rows[index];
    const side = change.right === null ? 'base' : 'head';
    select({ file: point.file, side, line: (change.right ?? change.left!) + 1 });
  };

  // 变更视图等待父级选择有效文件，工程目录则只显示一份原文。
  if (same && changesOnly) return null;
  return <>
    <style>{codeTheme}</style>
    {!plain && <nav aria-label="当前文件改动" style={{ ...row, flexShrink: 0, justifyContent: 'center', gap: 12,
      minHeight: 26, borderBottom: line, fontSize: 12, color: muted }}>
      {!data ? '正在读取…' : !aligned ? '无法逐行对齐，仅显示原文。'
        : !total && data.base.text === null ? data.head.text === null ? '两侧均无此文件' : '新增空文件'
        : !total && data.head.text === null ? '删除空文件' : <>
        {!!total && <button type="button" style={{ ...link, padding: '4px 6px' }} aria-label="上一处改动" onClick={() => advance(-1)}>↑ 上一处</button>}
        <span aria-live="polite" title="当前文件中连续的改动行计为一处" style={{ fontVariantNumeric: 'tabular-nums', minWidth: '7em', textAlign: 'center' }}>
          {current < 0 ? '共 ' + total + ' 处改动' : (current + 1) + ' / ' + total + ' 处改动'}
        </span>
        {!!total && <button type="button" style={{ ...link, padding: '4px 6px' }} aria-label="下一处改动" onClick={() => advance(1)}>下一处 ↓</button>}
        {aligned.formatDifferent && data.base.text != null && data.head.text != null && <span>换行格式变化</span>}
      </>}
    </nav>}
    <div style={{ display: 'flex', flexDirection: narrow || single ? 'column' : 'row', flex: 1, minHeight: 0 }}>{plain ? pane(point.side) : sides.map(pane)}</div>
  </>;
};
