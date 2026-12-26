import React, { useMemo, useState } from 'react';
import { affected, methodLabel, type Entry, type Graph, type Method, type Side } from '../../utils/javaReview';
import { reviewMap, type indexChanges } from '../../utils/javaReviewMap';
import { accent, featureName, green, ink, item, layer, line, link, muted, paper, red, row, stateColor, stateName, tone } from './ui';

type Props = {
  graph: Graph; mode: Side | 'both'; entries: Entry[]; focus: Entry; choice: string; zoom: number;
  selected: boolean; changes: ReturnType<typeof indexChanges>; expanded: boolean; vertical: boolean;
  choose: (entry: Entry, id: string) => void; path: (entry: Entry) => void;
};

const edgeColor = { added: green, removed: red, changed: accent, unknown: muted, same: muted };
const edgeTitle = { added: '新增调用', removed: '移除调用', changed: '调用次数变化', unknown: '待核实', same: '原有调用' };
const clip: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' };
const small: React.CSSProperties = { ...clip, fontSize: 11.5, lineHeight: '17px' };

function details(method: Method) {
  const labels = method.features.filter(f => f.kind !== 'LOOP')
    .map(f => featureName(['PARALLEL', 'LOCK'].includes(f.kind) ? f.kind : f.kind + ':' + f.value));
  const depth = method.features.reduce((n, f) => f.kind === 'LOOP' ? Math.max(n, Number(f.value)) : n, 0);
  if (depth) labels.push('循环 ' + depth + ' 层');
  if (method.unknowns?.length) labels.push('待核实');
  return [...new Set(labels)];
}

// 只显示已解析的直接调用。跳列线从节点上方绕行，回边单列，完整路径由路径页负责。
export const FlowLane: React.FC<Props> = ({ graph, mode, entries, focus, choice, selected, expanded, changes, zoom, choose, path, vertical }) => {
  const [deep, setDeep] = useState(false);
  const [page, setPage] = useState(1);
  const grouped = entries.length > 3 && !expanded;
  const roots = useMemo(() => grouped ? [focus] : entries.slice(0, page * 16), [entries, focus, grouped, page]);
  const { layers, arcs, back, folded } = useMemo(() =>
    reviewMap(graph, roots, mode, changes, deep ? 7 : 3, deep ? 8 : 4), [graph, roots, mode, deep, changes]);
  const count = Math.max(3, layers.length);
  const spacing = 94, box = vertical ? 64 : 72;
  const gap = 45;
  const tallest = Math.max(...layers.map(ids => ids.length), 1);
  const height = spacing * (vertical ? layers.length : tallest);
  const cells = new Map<string, { rank: number; y: number; center: number; size: number }>();
  const level = (id: string) => mode === 'base' ? graph.base.methods.get(id) : graph.head.methods.get(id) || graph.base.methods.get(id);
  layers.forEach((ids, i) => ids.forEach((id, n) => {
    const last = i > 1 && i === layers.length - 1 && ids.every(k => level(k)?.features.some(f => ['READ', 'WRITE'].includes(f.kind)));
    cells.set(id, { rank: last ? count - 1 : i, y: vertical ? spacing * (i + .5) : height / 2 + (n - (ids.length - 1) / 2) * spacing,
      center: 100 * (n + .5) / ids.length, size: Math.min(100 / ids.length, 62) });
  }));
  const hasJump = arcs.some(a => cells.get(a.target)!.rank - cells.get(a.caller)!.rank > 1);
  const top = hasJump && !vertical ? 22 : 2;
  const rootById = new Map(roots.map(e => [e.id, e]));
  const touched = new Set(entries.flatMap(e => e.changes));
  const active = selected && affected(focus);
  const stepWidth = 100 / count;
  const pct = (i: number) => i * stepWidth + '%';
  const width = vertical ? Math.max(305, 118 * tallest) : count * 213;
  return <div style={{ minWidth: '100%', width: width * zoom, borderBottom: line }}>
    <div style={{ width: '100%', minWidth: width * zoom, height: (height + top) * zoom, position: 'relative' }}>
      <div style={{ width: 100 / zoom + '%', height: height + top, position: 'absolute', transform: 'scale(' + zoom + ')', transformOrigin: 'top left' }}>
        {arcs.map(arc => {
          const source = cells.get(arc.caller)!, target = cells.get(arc.target)!;
          const span = target.rank - source.rank, skip = span > 1;
          const kind = arc.kind === 'same' && active && (source.rank === 0 || touched.has(arc.target)) ? 'impact' : arc.kind;
          const color = kind === 'impact' ? accent : edgeColor[kind];
          const y = source.y + top, end = target.y + top;
          const title = methodLabel(arc.caller) + ' → ' + methodLabel(arc.target) + ' · ' + edgeTitle[arc.kind];
          if (vertical) {
            const start = source.center * 10, finish = target.center * 10;
            const out = y + box / 2, into = end - box / 2;
            const d = skip
              ? 'M' + start + ' ' + out + ' q0 12 -40 12 H55 q-32 0 -32 10 V' + (into - 25) + ' q0 10 32 10 H' + (finish - 40) + ' q40 0 40 11'
              : 'M' + start + ' ' + out + ' C' + start + ' ' + (out + 15) + ' ' + finish + ' ' + (into - 18) + ' ' + finish + ' ' + (into - 4);
            return <div key={JSON.stringify([arc.caller, arc.target])} title={title} data-edge={arc.kind}
              style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
              <svg width="100%" height="100%" role="img" aria-label={title} viewBox={'0 0 1000 ' + (height + top)} preserveAspectRatio="none">
                <path d={d} fill="none" stroke={color} strokeWidth={1.7} vectorEffect="non-scaling-stroke"
                  strokeDasharray={kind === 'removed' ? '5 4' : kind === 'unknown' ? '2 4' : undefined} />
              </svg>
              <span style={{ position: 'absolute', left: 'calc(' + target.center + '% - 4px)', top: into - 6,
                borderTop: '7px solid ' + color, borderLeft: '4px solid transparent', borderRight: '4px solid transparent' }} />
            </div>;
          }
          return <div key={JSON.stringify([arc.caller, arc.target])} title={title} data-edge={arc.kind}
            style={{ position: 'absolute', left: 'calc(' + pct(source.rank + 1) + ' - ' + gap / 2 + 'px)',
              width: 'calc(' + pct(span - 1) + ' + ' + gap + 'px)', height: '100%' }}>
            <svg width="100%" height="100%" role="img" aria-label={title} viewBox={'0 0 1000 ' + (height + top)} preserveAspectRatio="none">
              <path d={skip ? 'M0 ' + y + ' C125 ' + y + ' 48 16 170 16 H830 C952 16 875 ' + end + ' 980 ' + end
                : 'M0 ' + y + ' C500 ' + y + ' 500 ' + end + ' 970 ' + end}
                fill="none" stroke={color} strokeWidth={kind === 'same' ? 1.3 : 2} vectorEffect="non-scaling-stroke"
                opacity={kind === 'same' ? .6 : 1}
                strokeDasharray={kind === 'removed' ? '5 4' : kind === 'unknown' ? '2 4' : undefined} />
            </svg>
            <span style={{ position: 'absolute', right: 0, top: end - 4, borderLeft: '7px solid ' + color,
              borderTop: '4px solid transparent', borderBottom: '4px solid transparent' }} />
            {skip && arc.kind !== 'same' && <span style={{ ...small, position: 'absolute', left: '50%', top: 6,
              transform: 'translateX(-50%)', background: paper, color, padding: '1px 6px' }}>{edgeTitle[arc.kind]}</span>}
          </div>;
        })}
        {[...cells].map(([id, { rank, y, center, size }]) => {
          const m = level(id)!;
          const e = rootById.get(id);
          const current = selected && id === choice;
          const missing = !graph.base.methods.has(id) || !graph.head.methods.has(id);
          const state = mode !== 'both' ? '' : e ? stateName[e.status]
            : missing ? (focus.coverageUnknown || focus.status === 'unknown') ? '单侧' : graph.head.methods.has(id) ? '新增' : '移除'
            : touched.has(id) ? '修改' : '';
          const color = e ? stateColor[e.status] : state === '新增' ? green : state === '移除' ? red : state === '修改' ? '#c69738' : muted;
          const rootCount = rank === 1 && entries.length > 1 && entries.length + ' 个入口方法共用';
          const labels = details(m);
          const sideLabel = e ? grouped ? entries.length + ' 个入口方法' : mode === 'both' ? e.label : m.entry || e.label : rootCount || labels[0];
          const effect = e ? [e.rules.R01 === 'BLOCK' && 'R01 阻断', e.rules.R02 === 'BLOCK' && 'R02 阻断',
            e.coverageUnknown && '解析有缺口'].filter(Boolean).join(' · ') : rootCount ? labels.join(' · ') : labels.slice(1).join(' · ');
          const name = methodLabel(id);
          const more = folded.has(id) ? ' · …' : '';
          const summary = [sideLabel, name, state, effect].filter(Boolean).join(' ');
          return <button key={id} title={id + '\n' + summary} aria-label={summary} aria-pressed={current}
            onClick={() => choose(e || focus, id)}
            style={{ ...item, position: 'absolute', left: 'calc(' + pct(rank) + ' + ' + gap / 2 + 'px)',
              top: y + top - box / 2, height: box, width: 'calc(' + pct(1) + ' - ' + gap + 'px)', justifyContent: 'center',
              ...(vertical ? { width: 'calc(' + size + '% - 10px)', left: 'calc(' + (center - size / 2) + '% + 5px)',
                padding: '5px 6px', fontSize: 12, gap: 0, alignItems: 'center' } : {}),
              background: state && state !== '未变' ? 'color-mix(in srgb, ' + color + ' 8%, ' + layer + ')' : layer,
              borderColor: current ? accent : state && state !== '未变' ? 'color-mix(in srgb, ' + color + ' 62%, transparent)' : 'var(--theme-border, #374256)',
              boxShadow: current ? '0 0 0 3px ' + tone : undefined }}>
            {state && <span style={{ ...small, position: 'absolute', right: 6, top: -10, padding: '0 6px',
              border: line, borderRadius: 5, background: paper, color }}>{state}</span>}
            <strong style={{ ...clip, color: ink }}>{name}{more}</strong>
            {sideLabel && <span style={{ ...small, color: muted }}>{sideLabel}</span>}
            {effect && <span style={{ ...small, color: e ? red : muted }}>{effect}</span>}
          </button>;
        })}
      </div>
    </div>
    {(!!folded.size || !!back.length || deep || !grouped && entries.length > roots.length) && <div style={{ ...row, padding: '0 18px 8px' }}>
      {!grouped && entries.length > roots.length && <button style={link} onClick={() => setPage(page + 1)}>再展开 16 个入口</button>}
      {(!!folded.size || deep) && <button style={link} onClick={() => setDeep(!deep)}>{deep ? '收回更多层级' : '展开下游'}</button>}
      {!!folded.size && <button style={link} onClick={() => path(focus)}>{folded.size} 个方法仍有折叠调用 · 查看路径</button>}
      {!!back.length && <details><summary style={{ cursor: 'pointer', color: muted }}>{back.length} 条同层或回指调用</summary>
        {back.map(arc => <button key={JSON.stringify([arc.caller, arc.target])} style={{ ...link, display: 'block' }}
          onClick={() => choose(focus, arc.caller)}>{methodLabel(arc.caller)} → {methodLabel(arc.target)} · {edgeTitle[arc.kind]}</button>)}</details>}
    </div>}
  </div>;
};
