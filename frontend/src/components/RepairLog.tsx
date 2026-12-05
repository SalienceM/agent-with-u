import React, { useLayoutEffect, useRef, useState } from 'react';

/** 每个输出独立跟随。截断时用保留下来的行恢复位置，不滚动祖先或焦点。 */
export const RepairLog: React.FC<{ text: string; label: string; height?: number; active?: boolean }> = ({ text, label, height = 240, active = true }) => {
  const region = useRef<HTMLPreElement>(null), following = useRef(true), previous = useRef('');
  const anchor = useRef<{ offset: number; y: number }>();
  const [paused, setPaused] = useState(false);
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    const element = region.current;
    if (!element || !active) return;
    const before = previous.current;
    const top = element.scrollTop;
    const frame = requestAnimationFrame(() => {
      if (following.current) element.scrollTop = element.scrollHeight;
      else if (before && !text.startsWith(before)) {
        const retained = text.slice(0, 200);
        const cut = retained ? before.indexOf(retained) : -1;
        const saved = anchor.current;
        const offset = saved ? cut >= 0 ? saved.offset - cut : text.indexOf(before.slice(saved.offset, saved.offset + 120)) : -1;
        if (saved && offset >= 0 && element.firstChild && offset < text.length) {
          const range = document.createRange();
          range.setStart(element.firstChild, offset); range.setEnd(element.firstChild, offset + 1);
          element.scrollTop = top + range.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.y;
          anchor.current = { offset, y: saved.y }; setTruncated(false);
        } else { element.scrollTop = cut >= 0 ? 0 : top; setTruncated(true); }
      }
      previous.current = text;
    });
    return () => cancelAnimationFrame(frame);
  }, [text, active]);
  return <div style={{ minWidth: 0, marginTop: 12 }}>
    <pre ref={region} aria-label={label} tabIndex={0} onScroll={event => {
      const element = event.currentTarget;
      following.current = element.scrollHeight - element.clientHeight - element.scrollTop < 24;
      if (!following.current) {
        const box = element.getBoundingClientRect();
        const caret = (document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range }).caretRangeFromPoint?.(box.left + 14, box.top + 15);
        if (caret && caret.startContainer === element.firstChild) anchor.current = { offset: caret.startOffset, y: caret.getBoundingClientRect().top - box.top };
      }
      setPaused(!following.current);
    }} style={{ margin: 0, padding: 12, boxSizing: 'border-box', maxHeight: height, overflow: 'auto', background: '#000000', color: '#79f29d', border: '1px solid #244332', borderRadius: 'var(--ui-radius-sm, 2px)',
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'Consolas, "SFMono-Regular", monospace', fontSize: 12, lineHeight: '20px', userSelect: 'text', overflowAnchor: 'none' }}>{text}</pre>
    {paused && truncated && <span style={{ fontSize: 12, color: 'var(--theme-text-muted)', marginRight: 8 }}>较早内容已截断</span>}
    {paused && <button type="button" onClick={() => { following.current = true; setPaused(false); setTruncated(false); if (region.current) region.current.scrollTop = region.current.scrollHeight; }}
      style={{ marginTop: 6, border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)', padding: '5px 10px', cursor: 'pointer' }}>回到最新</button>}
  </div>;
};
