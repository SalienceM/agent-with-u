import React, { useMemo, useRef, useState } from 'react';
import { addedWrites, affected, featureChange, groupEntries, methodLabel, reachable, reviewFocus, type Entry, type Graph, type Side, type Review } from '../../utils/javaReview';
import { indexChanges } from '../../utils/javaReviewMap';
import { FlowLane } from './FlowLane';
import { Business } from './Business';
import type { Glossary } from '../../utils/javaReviewBusiness';
import { accent, describeChanges, green, heading, item, layer, line, link, muted, paper, red, row, section, sideName, stateColor, stateName, tone, Button, field } from './ui';

export type Mode = 'both' | Side;
interface Props {
  glossary?: Glossary; inspect: (id: string, entry?: Entry) => void;
  graph: Graph; entries: Entry[]; entry?: Entry; method: string; mode: Mode; narrow: boolean; review: Review;
  range: ReturnType<typeof useArchitectureScope>;
  choose: (entry: Entry, method: string) => void; path: (entry: Entry) => void;
}

function mainChange(entry: Entry, graph: Graph): string {
  // 新旧各有单一调用且旧目标在新链上仍可达时才说明“改道”。多目标保留给路径页核对。
  for (const id of entry.changes.slice(0, 8)) {
    const before = graph.base.methods.get(id), after = graph.head.methods.get(id);
    if (!before || !after) continue;
    if (before.blockHash && before.blockHash === after.blockHash && before.bodyHash !== after.bodyHash) {
      return methodLabel(id) + ' 的方法声明有变化，方法体相同。请先核对参数、注解和修饰符。';
    }
    if (before.unknowns?.length || after.unknowns?.length) continue;
    const a = before.calls, b = after.calls;
    if (a.length === 1 && b.length === 1 && a[0].target !== b[0].target && reachable(graph.head, b[0].target).has(a[0].target)) {
      return methodLabel(id) + ' 改为先调用 ' + methodLabel(b[0].target) + '，原来的 ' + methodLabel(a[0].target) + ' 仍可间接调用。';
    }
    if (a.length > 0 && a.length === b.length && a.every((c, i) => c.target === b[i].target)) {
      return methodLabel(id) + ' 已解析的直接调用对象和源码顺序保持不变，请核对条件与行为变化。';
    }
  }
  return '';
}

function commonEffect(entries: Entry[], selected: Entry) {
  const write = addedWrites(selected)[0];
  const unlocked = featureChange(selected, 'unlock'), parallel = featureChange(selected, 'parallel');
  const from = selected.featuresRemoved.find(v => v.startsWith('LOOP:')), to = selected.featuresAdded.find(v => v.startsWith('LOOP:'));
  const changes = [unlocked && '同步锁移除', parallel && '新增并行流', from && to && '最大循环深度从 ' + from.slice(5) + ' 层变为 ' + to.slice(5) + ' 层'].filter(Boolean);
  if (!write && !changes.length) return '';
  const matches = entries.filter(e => {
    if (write) return addedWrites(e).includes(write);
    return (!unlocked || featureChange(e, 'unlock')) && (!parallel || featureChange(e, 'parallel'))
      && (!from || !to || (e.featuresRemoved.includes(from) && e.featuresAdded.includes(to)));
  });
  if (matches.length < 2) return '';
  const result = write ? '个入口方法新增了可写入 ' + write + ' 的路径' : '个入口方法有相同变化，' + changes.join('、');
  const blocked = write && matches.filter(e => e.rules.R01 === 'BLOCK' && addedWrites(e).length === 1);
  const warning = blocked && blocked.length ? (blocked.length === 1 ? blocked[0].label : '其中 ' + blocked.length + ' 个入口方法') + ' 触发了只读规则。' : '';
  return matches.length + ' ' + result + '。' + warning;
}


const filters = { all: '全部入口', changed: '只看受影响', pendingChange: '关联改动待核实', unknown: '待核实', added: '新增入口', removed: '移除入口',
  writes: '新增可达写', unlock: '移除同步锁', parallel: '新增并行', loop: '循环层数变化' };

// 统一由视图宿主持有筛选结果。地图、调用方、助手和源码跳转共用同一个当前选择。
export function useArchitectureScope(entries: Entry[], graph: Graph, mode: Mode) {
  const [filter, setFilter] = useState('all'), [query, setQuery] = useState('');
  const scope = useMemo(() => entries.filter(e => mode === 'both' || graph[mode].methods.get(e.id)?.entry), [entries, graph, mode]);
  const filtered = useMemo(() => scope.filter(e => featureChange(e, filter)
    && (e.label + ' ' + e.id + ' ' + e.changes.join(' ')).toLowerCase().includes(query.trim().toLowerCase())), [scope, filter, query]);
  return { filter, setFilter, query, setQuery, scope, filtered };
}

export const Architecture: React.FC<Props> = ({ review, graph, entries, entry, method, narrow, mode, choose, path, glossary, inspect, range }) => {
  const [limit, setLimit] = useState(16), [expanded, setExpanded] = useState(new Set<string>());
  const { filter, setFilter, query, setQuery, scope, filtered } = range;
  const [layout, setLayout] = useState('overlay'), [scale, setScale] = useState(100);
  const [hide, setHide] = useState(false);
  const list = useRef(new Map<string, HTMLElement>());
  const edges = useMemo(() => indexChanges(review.callDiff), [review]);
  const groups = useMemo(() => groupEntries(filtered, graph), [filtered, graph]);
  const focus = entry;
  const story = useMemo(() => {
    if (mode !== 'both' || !focus) return '';
    const summary = commonEffect(filtered, focus);
    const detail = mainChange(focus, graph);
    const reasons = describeChanges(focus).filter(v => !detail || !v.startsWith('调用或逻辑变化 · '))
      .map(v => v.startsWith('调用或逻辑变化 · ') ? '请核对 ' + methodLabel(v.slice('调用或逻辑变化 · '.length)) + ' 的变化' : v);
    return [summary, detail, !summary && reasons.slice(0, 2).join('，')].filter(Boolean).join(' ');
  }, [focus, graph, mode, filtered]);
  const split = layout !== 'overlay' && mode === 'both';
  const parts: Mode[] = split ? ['base', 'head'] : [mode];
  const diff = review.callDiff;
  const more = groups.length > limit;
  const jump = (e: Entry, key: string) => {
    choose(e, e.id);
    list.current.get(key)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const controls = <div style={{ ...row, padding: narrow || hide ? '7px 12px' : '10px 12px', gap: 6 }}>
    <input style={{ ...field, flex: '1 1 125px', minWidth: 0 }} aria-label="搜索入口" placeholder="查入口、变化方法" value={query} onChange={e => setQuery(e.target.value)} />
    <select aria-label="影响范围" style={{ ...field, flex: '1 1 115px', minWidth: 0 }} value={filter} onChange={e => setFilter(e.target.value)}>
      {Object.entries(filters).map(([key, label]) => <option key={key} value={key}>{label} · {scope.filter(e => featureChange(e, key)).length}</option>)}
    </select>
    <small style={{ color: muted }}>{groups.length} 组 · {filtered.length} 个入口方法</small>
    {(filter !== 'all' || query) && <Button onClick={() => { setQuery(''); setFilter('all'); }}>清除筛选</Button>}
  </div>;
  const expand = (key: string) => setExpanded(old => {
    const next = new Set(old);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return <div style={{ display: 'flex', height: '100%', minWidth: 0 }}>
    {!narrow && !hide && <nav aria-label="入口与路径" style={{ flex: '0 0 201px', minWidth: 0, borderRight: line, background: layer, overflowY: 'auto' }}>
      <div style={{ ...heading, margin: '12px 12px 0' }}>入口与路径</div>
      {controls}
      {groups.slice(0, limit).map(g => <div key={g.key} style={{ borderTop: line, padding: 6 }}>
        {g.entries.length > 3 && <button style={{ ...link, fontSize: 12, paddingLeft: 5 }} aria-expanded={expanded.has(g.key)}
          onClick={() => expand(g.key)}>{expanded.has(g.key) ? '收起' : '展开'} {g.entries.length} 个入口 · {g.entries.filter(affected).length} 受影响</button>}
        {(g.entries.length <= 3 || expanded.has(g.key) ? g.entries : [g.entries.find(e => e === focus) || g.entries[0]]).slice(0, 128).map(e =>
          <button key={e.id} style={{ ...item, marginBottom: 3, padding: '7px 9px', background: e === entry ? tone : 'transparent',
            borderColor: e === entry ? accent : 'transparent' }} title={e.id} aria-pressed={e === entry}
            onClick={() => jump(e, g.key)}>
            <b>{methodLabel(e.id)}</b>
            <small style={{ color: muted }}>{mode === 'both' ? e.label : graph[mode].methods.get(e.id)?.entry}</small>
            {mode === 'both' && <small style={{ color: stateColor[e.status] }}>{stateName[e.status]}{e.coverageUnknown && e.status !== 'unknown' ? ' · 有缺口' : ''}</small>}
          </button>)}
        {g.entries.length > 128 && expanded.has(g.key) && <small>前 128 个入口，可在图中继续展开或搜索定位</small>}
      </div>)}
      {more && <Button onClick={() => setLimit(v => v + 16)}>更多入口组</Button>}
      <div style={{ ...section, borderTop: line }}>
        <div style={heading}>可达的数据库操作</div>
        {(['reads', 'writes'] as const).map(kind => {
          const count = (side: Side) => filtered.filter(e => e[side === 'base' ? kind === 'reads' ? 'readsBefore' : 'writesBefore'
            : kind === 'reads' ? 'readsAfter' : 'writesAfter'].length > 0).length;
          return <div key={kind} style={{ ...row, justifyContent: 'space-between', fontSize: 12 }}>
            <span>{kind === 'reads' ? '读库入口' : '写库入口'}</span>
            <b>{mode === 'both' ? count('base') + ' → ' + count('head') : count(mode)}</b>
          </div>;
        })}
        {filtered.some(e => e.coverageUnknown) && <small style={{ color: muted }}>仅统计已识别的路径</small>}
      </div>
    </nav>}
    <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
      {(narrow || hide) && controls}
      <div style={{ ...row, padding: '8px 14px', borderBottom: line, gap: 6 }}>
        {!narrow && <Button title={hide ? '显示入口列表' : '收起入口列表'} aria-expanded={!hide} onClick={() => setHide(!hide)}>☰ 入口</Button>}
        <b>{filter === 'all' && !query ? '全局架构' : '筛选结果'}</b>
        {mode === 'both' && diff && <small style={{ color: muted }}>全图调用点 <span style={{ color: green }}>+{diff.added.length}</span> <span style={{ color: red }}>−{diff.removed.length}</span>{diff.unknown.length > 0 && ' · ' + diff.unknown.length + ' 待核实'}</small>}
        <span style={{ flex: 1 }}/>
        {mode === 'both' && <select aria-label="架构布局" value={layout} style={field} onChange={e => setLayout(e.target.value)}>
          <option value="overlay">叠加</option><option value="columns">左右</option><option value="rows">上下</option>
        </select>}
        <Button aria-label="缩小架构" disabled={scale <= 60} onClick={() => setScale(scale - 10)}>−</Button>
        <button style={link} title="还原比例" onClick={() => setScale(100)}>{scale}%</button>
        <Button aria-label="放大架构" disabled={scale >= 150} onClick={() => setScale(scale + 10)}>＋</Button>
      </div>
      {story && <div style={{ padding: '9px 15px', background: tone, lineHeight: 1.65 }}>{story}</div>}
      <Business glossary={glossary} graph={graph} mode={mode} focus={focus} entries={filtered} all={entries} choose={choose} inspect={inspect} />
      {!!review.unreachedMethods?.length && <div style={{ padding: '6px 15px', color: muted }}>另有 {review.unreachedMethods.length} 个变更方法未关联到已识别的入口，请在「文件与批注」核对。</div>}
      {!split && mode === 'both' && <div style={{ ...row, padding: '7px 15px', color: muted, fontSize: 12, gap: 16 }}>
        <span style={{ color: green }}>━━ 新增调用</span><span style={{ color: red }}>┄┄ 移除调用</span>
        <span style={{ color: accent }}>━━ 受影响</span><span>━━ 原有调用</span>
      </div>}
      {!groups.length && <div style={section}>{entries.length ? '此范围没有匹配的入口' : '尚未识别到可定位的入口。可从文件开始走查，或查看分析缺口。'}</div>}
      {!!groups.length && <div style={{ backgroundColor: paper, backgroundImage: 'radial-gradient(color-mix(in srgb, ' + muted + ' 16%, transparent) 1px, transparent 1px)', backgroundSize: '15px 15px' }}>
        {groups.slice(0, limit).map(g => {
          const current = g.entries.find(e => e === entry);
          const main = current || reviewFocus(g.entries)!;
          return <article key={g.key} style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 300px' }}
            ref={node => { if (node) list.current.set(g.key, node); else list.current.delete(g.key); }}>
            <div style={{ ...row, fontSize: 12, padding: '5px 15px', color: muted }}>
              {g.entries.length > 3 && <button style={link} onClick={() => expand(g.key)} aria-expanded={expanded.has(g.key)}>
                {expanded.has(g.key) ? '收起' : '展开'} {g.entries.length} 个入口方法</button>}
              {g.entries.length <= 3 && <span>{g.entries.length} 个入口</span>}
              {mode === 'both' && <span>{g.entries.filter(affected).length} 受影响</span>}
              <span style={{ flex: 1 }} />
              <button style={link} onClick={() => path(main)}>查看路径 →</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: split && layout === 'columns' ? 'repeat(2,minmax(0,1fr))' : 'minmax(0,1fr)' }}>
              {parts.map(part => {
                const roots = part === 'both' ? g.entries : g.entries.filter(e => graph[part].methods.get(e.id)?.entry);
                return <div key={part} style={{ overflowX: 'auto', borderLeft: split ? line : undefined }}>
                  {split && part !== 'both' && <div style={{ padding: '4px 15px', color: muted }}>{sideName[part]}</div>}
                  {!roots.length ? <div style={section}>本侧未识别到对应入口</div> :
                    <FlowLane graph={graph} mode={part} entries={roots} focus={roots.includes(main) ? main : roots[0]}
                      vertical={narrow || split && layout === 'columns'}
                      choice={method} selected={!!current} zoom={scale / 100} changes={edges} expanded={expanded.has(g.key)}
                      choose={choose} path={path} />}
                </div>;
              })}
            </div>
          </article>;
        })}
      </div>}
      {more && <Button onClick={() => setLimit(v => v + 16)}>继续展开 · 剩余 {groups.length - limit} 组</Button>}
    </div>
  </div>;
};
