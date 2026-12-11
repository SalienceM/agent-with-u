import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FlowDelta } from '../utils/javaFlow';
import type { WalkFlowGroup } from '../utils/walkFlowGroups';

export interface FlowBranch {
  key: string; from: WalkFlowGroup; to: WalkFlowGroup; sites: FlowDelta[];
  label: string; status: 'added' | 'removed' | 'changed' | 'unchanged'; candidate: boolean;
}

const stroke = {
  added: 'var(--theme-success, var(--theme-accent))', removed: 'var(--theme-error, var(--theme-accent))',
  changed: 'var(--theme-accent)', unchanged: 'var(--theme-text-muted)',
};

// 布局只处理当前局部。跳过回边计算层级，回边本身仍显示在图中。
function rankModules(edges: FlowBranch[]) {
  const groups = new Map<string, WalkFlowGroup>();
  const forward = new Map<string, string[]>();
  for (const { from, to } of edges) {
    groups.set(from.id, from); groups.set(to.id, to);
    if (!forward.has(from.id)) forward.set(from.id, []);
    if (from.id !== to.id) forward.get(from.id)!.push(to.id);
  }
  const done = new Set<string>(), visiting = new Set<string>(), levels = new Map<string, number>();
  function depth(id: string): number {
    if (done.has(id)) return levels.get(id)!;
    visiting.add(id);
    let value = 0;
    for (const next of forward.get(id) ?? []) if (!visiting.has(next)) value = Math.max(value, depth(next) + 1);
    visiting.delete(id); done.add(id); levels.set(id, value);
    return value;
  }
  for (const id of groups.keys()) depth(id);
  const largest = Math.max(0, ...levels.values());
  const columns: WalkFlowGroup[][] = Array.from({ length: largest + 1 }, () => []);
  for (const group of groups.values()) columns[largest - levels.get(group.id)!].push(group);
  return columns;
}

interface Props {
  branches: FlowBranch[]; active: string; module: string;
  onBranch: (branch: FlowBranch) => void; onModule: (id: string) => void;
}

export const WalkthroughFlowGraph: React.FC<Props> = ({ branches, active, module, onBranch, onModule }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const prefix = useId().replace(/:/g, '');
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth) setWidth(element.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = useMemo(() => rankModules(branches), [branches]);
  const outcomes = useMemo(() => {
    const onlyReturns = new Set(branches.map(edge => edge.to.id));
    for (const edge of branches) {
      onlyReturns.delete(edge.from.id);
      if (edge.sites.some(s => (s.head || s.base)!.kind !== 'return')) onlyReturns.delete(edge.to.id);
    }
    return onlyReturns;
  }, [branches]);
  const landscape = width >= Math.max(470, columns.length * 114);
  const perLevel = Math.max(1, ...columns.map(column => column.length));
  const margin = 22, nodeHeight = 46;
  const step = landscape ? (width - 2 * margin) / columns.length : 96;
  // 竖屏按实际宽度折行，节点随列数缩小至两列后换行。
  const perRow = Math.max(1, Math.floor((width - 2 * margin) / 115));
  const nodeWidth = Math.max(1, Math.min(175, landscape ? step * .68 : (width - 2 * margin) / Math.min(perLevel, perRow) - 12));
  const layout = new Map<string, { x: number; y: number; group: WalkFlowGroup }>();
  let height = landscape ? Math.max(118, perLevel * 77 + 34) : 0;
  columns.forEach((column, rank) => {
    const top = height;
    if (!landscape) height += Math.ceil(column.length / perRow) * step;
    column.forEach((group, pos) => {
      const row = Math.floor(pos / perRow);
      const count = Math.min(perRow, column.length - row * perRow);
      const x = landscape ? margin + step * (rank + .5) : margin + (pos % perRow + .5) * (width - 2 * margin) / count;
      const y = landscape ? 16 + (pos + .5) * (height - 30) / column.length : top + step * row + 39;
      layout.set(group.id, { x, y, group });
    });
  });
  const bypass = (edge: FlowBranch) => {
    const a = layout.get(edge.from.id)!, b = layout.get(edge.to.id)!;
    return landscape ? b.x - a.x > step * 1.5 : b.y - a.y > step * 1.5;
  };
  function route(edge: FlowBranch): string {
    const a = layout.get(edge.from.id)!, b = layout.get(edge.to.id)!;
    const w = nodeWidth / 2, h = nodeHeight / 2;
    if (a === b) return `M${a.x + w - 12} ${a.y - h} c30 -22 32 7 14 10`;
    // 跳过完整的一层时从外侧绕过，避免一条直线穿过无关节点，看起来像多一次调用。
    if (bypass(edge)) {
      if (landscape) {
        const start = a.x + w, end = b.x - w;
        return `M${start} ${a.y} Q${start + 9} ${a.y} ${start + 9} ${a.y - 9} V15 Q${start + 9} 8 ${start + 16} 8 H${end - 16} Q${end - 9} 8 ${end - 9} 15 V${b.y - 9} Q${end - 9} ${b.y} ${end} ${b.y}`;
      }
      const start = a.y + h, end = b.y - h, right = width - 6;
      return `M${a.x} ${start} V${start + 8} H${right} V${end - 8} H${b.x} V${end}`;
    }
    if (landscape && b.x > a.x) {
      const start = a.x + w, end = b.x - w, mid = (start + end) / 2;
      return `M${start} ${a.y} C${mid} ${a.y},${mid} ${b.y},${end} ${b.y}`;
    }
    if (!landscape && b.y > a.y) {
      const start = a.y + h, end = b.y - h, mid = (start + end) / 2;
      return `M${a.x} ${start} C${a.x} ${mid},${b.x} ${mid},${b.x} ${end}`;
    }
    const flank = Math.min(width - 6, Math.max(a.x, b.x) + w + 15);
    return `M${a.x + w} ${a.y + 6} C${flank} ${a.y + 22},${flank} ${b.y - 22},${b.x + w} ${b.y - 6}`;
  }
  type Box = { x: number; y: number; w: number; h: number };
  const occupied: Box[] = [...layout.values()].map(n => ({ x: n.x, y: n.y, w: nodeWidth + 7, h: nodeHeight + 4 }));
  const labels: { branch: FlowBranch; text: string; box: Box }[] = [];
  for (const branch of branches) {
    if (branch.status === 'unchanged' || branch.from.id === branch.to.id) continue;
    const a = layout.get(branch.from.id)!, b = layout.get(branch.to.id)!;
    if (landscape ? b.x <= a.x : b.y <= a.y) continue;
    const text = branch.label.split('、')[0] + (branch.candidate ? '？' : '');
    // 以节点和已放置的标签为禁区，在当前贝塞尔曲线的不同位置尝试直接标注。
    for (const t of [.5, .35, .65, .22, .78]) {
      const startX = a.x + (landscape ? nodeWidth / 2 : 0), endX = b.x - (landscape ? nodeWidth / 2 : 0);
      const startY = a.y + (landscape ? 0 : nodeHeight / 2), endY = b.y - (landscape ? 0 : nodeHeight / 2);
      const smooth = t * t * (3 - 2 * t), along = 1.5 * t - 1.5 * t * t + t * t * t;
      const box = { x: startX + (endX - startX) * (landscape ? along : smooth),
        y: startY + (endY - startY) * (landscape ? smooth : along), w: text.length * 12 + 6, h: 16 };
      if (bypass(branch)) { if (landscape) box.y = 8; else box.x = width - box.w / 2 - 2; }
      if (box.x - box.w / 2 < 1 || box.x + box.w / 2 > width - 1 ||
          occupied.some(o => Math.abs(o.x - box.x) < (o.w + box.w) / 2 + 2 && Math.abs(o.y - box.y) < (o.h + box.h) / 2 + 2)) continue;
      occupied.push(box); labels.push({ branch, text, box }); break;
    }
  }
  return <div ref={ref} style={{ position: 'relative', width: '100%', height: width ? height : 135, overflow: 'hidden',
    backgroundColor: 'var(--theme-bg-secondary)', borderRadius: 'var(--ui-radius-sm, 3px)' }}>
    {width > 0 && <><svg aria-hidden="true" width="100%" height="100%" style={{ position: 'absolute', inset: 0 }}>
      <defs>{Object.entries(stroke).map(([kind, color]) => <marker key={kind} id={prefix + kind} viewBox="0 0 10 10" refX="9" refY="5"
        markerWidth="8" markerHeight="8" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
        <path d="M0 1 L10 5 L0 9 Z" fill={color} /></marker>)}</defs>
      {branches.map(branch => {
        const d = route(branch);
        return <g key={branch.key}><path d={d} fill="none" stroke={stroke[branch.status]}
          strokeWidth={branch.key === active ? 3 : branch.status === 'unchanged' ? 1.25 : 2}
          strokeDasharray={branch.status === 'removed' ? '5 3' : branch.candidate ? '2 3' : undefined}
          markerEnd={`url(#${prefix + branch.status})`} />
          <path d={d} fill="none" stroke="transparent" strokeWidth={14} style={{ cursor: 'pointer' }} onClick={() => onBranch(branch)}>
            <title>{branch.from.label} → {branch.to.label} · {branch.label}</title></path></g>;
      })}{labels.map(({ branch, text, box }) => <g key={branch.key} onClick={() => onBranch(branch)} style={{ cursor: 'pointer' }}>
        <rect x={box.x - box.w / 2} y={box.y - box.h / 2} width={box.w} height={box.h} fill="var(--theme-bg-secondary)" />
        <text x={box.x} y={box.y} textAnchor="middle" dominantBaseline="central" fontSize="12" fill={stroke[branch.status]}>{text}</text>
        <title>{branch.from.label} → {branch.to.label} · {branch.label}</title></g>)}
    </svg>{[...layout.values()].map(({ x, y, group }) => <button key={group.id} type="button"
      aria-label={(outcomes.has(group.id) ? '查看结果 · ' : '查看模块 · ') + group.label} aria-pressed={module === group.id} title={group.label}
      data-walk-focus={'module:' + group.id} onClick={() => onModule(group.id)}
      style={{ position: 'absolute', left: x - nodeWidth / 2, top: y - nodeHeight / 2, width: nodeWidth, height: nodeHeight,
        padding: '2px 6px', color: 'var(--theme-text)', cursor: 'pointer', font: 'inherit', fontWeight: 600,
        border: '1px ' + (outcomes.has(group.id) ? 'dashed ' : 'solid ') + (module === group.id ? 'var(--theme-accent)' : 'var(--theme-border)'),
        background: module === group.id ? 'var(--theme-accent-bg)' : 'var(--theme-panel-solid)', borderRadius: 'var(--ui-radius-sm, 3px)' }}>
      <span style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' }}>{group.label}</span>
    </button>)}</>}
  </div>;
};
