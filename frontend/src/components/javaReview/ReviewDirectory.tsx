import React, { useEffect, useRef, useState } from 'react';
import { fileChange, type Directory, type Project } from '../../utils/javaReviewOverview';
import type { LineCounts } from './lineCounts';
import { accent, column, field, green, ink, layer, line, link, muted, paper, red, row, tone } from './ui';

interface Props {
  project: Project;
  file: string;
  open: (file: string) => void;
  changesOnly: boolean;
  remaining: number;
  unknown: ReadonlySet<string>;
  counts: ReadonlyMap<string, LineCounts | null>;
  observe?: (paths: string[]) => void;
  changeView: (changesOnly: boolean) => void;
  docked: boolean;
  compact: boolean;
  hidden: boolean;
}
const ancestors = (file: string) => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
const style: React.CSSProperties = { ...link, ...row, flexDirection: 'row', flexWrap: 'nowrap', width: '100%', color: ink,
  fontSize: 12, lineHeight: '16px', padding: '3px 7px', gap: 5, minHeight: 22 };
const label: React.CSSProperties = { minWidth: 0, overflowWrap: 'anywhere', lineHeight: '16px' };
const clipped: React.CSSProperties = { minWidth: 0, whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' };
// 侧栏宽度可拖动。窄栏让文件名单独占一行，宽栏按表格排紧，行数始终与表头对齐。
const layout = `
.review-changes { container-type:inline-size }
.review-changes .review-file { background:transparent; padding-block:3px; line-height:17px }
.review-changes .review-file-name { display:flex; align-items:center; min-width:0; gap:5px; overflow:hidden }
.review-changes .review-file-path { display:none }
.review-changes .review-file:hover { background:var(--theme-accent-bg, rgba(96,165,250,.10)) }
@container (max-width: 319px) {
  .review-changes .review-file-name { grid-column:1/-1 }
  .review-changes .review-file-inline { display:none }
  .review-changes .review-file-path { display:block; padding-left:16px }
  .review-changes .review-file { padding-block:2px; line-height:14px }
}
`;
const indent = (depth: number) => Math.min(40, depth * 10);
const pageSize = 180;
const statuses = {
  A: { name: '新增', color: green },
  M: { name: '修改', color: accent },
  D: { name: '删除', color: red },
  '?': { name: '变更', color: muted },
  unknown: { name: '待核对', color: muted },
};
const modeStyle = (selected: boolean): React.CSSProperties => ({
  ...link, padding: '6px 0 5px', fontSize: 12, color: selected ? accent : muted, fontWeight: selected ? 600 : 400,
  borderRadius: 0, borderBottom: '2px solid ' + (selected ? accent : 'transparent'), whiteSpace: 'nowrap',
});

const CountCell = ({ value, add, loading }: { value?: number; add?: boolean; loading: boolean }) => {
  const label = add ? '新增' : '删除';
  const title = loading ? '正在统计' + label + '行' : label + (value === undefined ? '行数未知' : ' ' + value + ' 行');
  return <span title={title} aria-label={title} style={{ whiteSpace: 'nowrap', fontFamily: 'Consolas, monospace',
    color: !value ? muted : add ? green : red }}>{loading ? '…' : value === undefined ? '—' : value === 0 ? '0' : (add ? '+' : '−') + value}</span>;
};

export const ReviewDirectory: React.FC<Props> = ({ project, file, open, changesOnly, remaining, unknown, counts, observe, changeView, docked, compact, hidden }) => {
  const [filter, search] = useState('');
  const [limit, show] = useState(pageSize);
  const [countVisible, setCountVisible] = useState(true);
  const canCount = changesOnly && observe && project.changes.length > 1;
  const paths = changesOnly ? project.changes : project.files;
  // 先回显输入。React 可跳过连续按键期间过时的列表更新。
  const query = React.useDeferredValue(filter.trim().toLowerCase());
  useEffect(() => {
    if (!changesOnly) search('');
  }, [file, changesOnly]);
  useEffect(() => {
    search('');
    show(pageSize);
  }, [changesOnly]);
  return <section aria-label="工程目录" hidden={hidden} style={{ ...column, display: hidden ? 'none' : 'flex',
    background: docked ? 'transparent' : paper, borderRight: docked ? undefined : line, fontSize: 12, lineHeight: '16px',
    flex: compact || docked ? 1 : '0 0 clamp(190px, 18vw, 280px)', overflow: 'hidden' }}>
    <style>{layout}</style>
    <div style={{ ...row, padding: '0 7px', gap: canCount ? 6 : 12, borderBottom: line }}>
      <button style={modeStyle(changesOnly)} aria-pressed={changesOnly} onClick={() => changeView(true)}>
        变更文件 {project.changes.length}
      </button>
      <button style={modeStyle(!changesOnly)} aria-pressed={!changesOnly} onClick={() => changeView(false)}>工程目录</button>
      {canCount && <label title="旧版执行端未提供行数，自动读取可见文件的两版快照"
        style={{ ...row, marginLeft: 'auto', gap: 3, cursor: 'pointer', fontSize: 11, color: muted, whiteSpace: 'nowrap' }}>
        <input type="checkbox" checked={countVisible} onChange={e => setCountVisible(e.target.checked)}
          style={{ margin: 0, width: 11, height: 11, accentColor: accent }} />自动统计
      </label>}
    </div>
    {(paths.length > 20 || filter) && <input style={{ ...field, fontSize: 12, margin: '4px 7px', width: 'auto', minWidth: 0, padding: '3px 5px' }}
      type="search" aria-label="查找文件" placeholder={changesOnly ? '查找变更文件' : '查找文件'}
      value={filter} onChange={e => { search(e.target.value); show(pageSize); }}/>}
    <DirectoryList project={project} file={file} open={open} changesOnly={changesOnly} hidden={hidden}
      unknown={unknown} remaining={remaining} counts={counts} observe={countVisible ? observe : undefined}
      query={query} limit={limit} show={show} />
    {changesOnly && remaining > 0 && <div style={{ color: muted, fontSize: 12, padding: '8px 12px' }}>正在核对，剩余 {remaining} 个文件</div>}
    {project.partial && <div style={{ color: muted, fontSize: 12, padding: '8px 12px' }}>仅显示报告中已知的文件</div>}
  </section>;
};

const DirectoryList = React.memo(function DirectoryList({ project, file, open, changesOnly, hidden, unknown, remaining, counts, observe, query, limit, show }:
  Omit<Props, 'docked' | 'compact' | 'changeView'> & { query: string; limit: number; show: React.Dispatch<React.SetStateAction<number>> }) {
  const [expanded, expand] = useState(() => new Set(ancestors(file)));
  const active = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const revealed = useRef('');
  useEffect(() => { revealed.current = ''; }, [changesOnly]);
  useEffect(() => {
    expand(old => new Set([...old, ...ancestors(file)]));
  }, [file, changesOnly]);
  useEffect(() => {
    const box = viewport.current, item = active.current;
    if (!box || !item || !box.clientHeight || query || revealed.current === file) return;
    revealed.current = file;
    const area = box.getBoundingClientRect(), rect = item.getBoundingClientRect();
    const top = area.top + (heading.current?.offsetHeight || 0);
    if (rect.top < top) box.scrollTop += rect.top - top;
    else if (rect.bottom > area.bottom) box.scrollTop += rect.bottom - area.bottom;
  }, [file, expanded, query, changesOnly, hidden]);
  const list: React.ReactNode[] = [];
  let more = false;
  const paths = changesOnly ? project.changes : project.files;
  useEffect(() => {
    const root = viewport.current;
    if (!observe || !root || hidden || !changesOnly || typeof IntersectionObserver === 'undefined') return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const path = (entry.target as HTMLButtonElement).title;
        if (entry.isIntersecting) visible.add(path); else visible.delete(path);
      }
      observe([...visible]);
    }, { root, rootMargin: '-' + (heading.current?.offsetHeight || 0) + 'px 0px 0px' });
    root.querySelectorAll('.review-file').forEach(el => observer.observe(el));
    return () => { observer.disconnect(); observe([]); };
  }, [observe, hidden, changesOnly, paths, query, limit]);
  const countWidth = React.useMemo(() => {
    let max = 0;
    for (const count of counts.values()) if (count) max = Math.max(max, count.added, count.deleted);
    return Math.max(38, (String(max).length + 1) * 7 + 4);
  }, [counts]);
  const grid: React.CSSProperties = { display: 'grid', alignItems: 'center', boxSizing: 'border-box', width: '100%',
    gridTemplateColumns: 'minmax(0, 1fr) 34px repeat(2, ' + countWidth + 'px)', gap: '0 2px',
    paddingInline: 7, fontVariantNumeric: 'tabular-nums', textAlign: 'right' };
  const searching = !!query;
  const keys = React.useMemo(() => searching ? paths.map(path => path.toLowerCase()) : null, [paths, searching]);
  const fileRow = (path: string, depth: number) => {
    const selected = file === path;
    const status = unknown.has(path) ? 'unknown' : fileChange(project, path);
    const slash = path.lastIndexOf('/');
    const icon = <svg width="11" height="13" viewBox="0 0 14 16" aria-hidden style={{ color: muted, flexShrink: 0 }}>
      <path d="M2 1h6l4 4v10H2z M8 1v4h4" fill="none" stroke="currentColor"/>
    </svg>;
    if (changesOnly) {
      const stat = counts.get(path);
      const loading = !!observe && stat === undefined;
      const parent = slash > 0 ? path.slice(0, slash) : '';
      const state = statuses[status ?? '?'];
      list.push(<button className="review-file" type="button" key={'f:' + path} ref={selected ? active : null}
        title={path} aria-current={selected ? 'page' : undefined} onClick={() => open(path)}
        style={{ ...grid, border: 0, cursor: 'pointer', borderRadius: 0, fontFamily: 'inherit', fontSize: 12,
          background: selected ? tone : undefined,
          color: selected ? accent : ink, boxShadow: selected ? 'inset 2px 0 ' + accent : undefined }}>
        <span className="review-file-name" style={{ textAlign: 'left' }}>{icon}
          <span style={{ ...clipped, flexShrink: 0, maxWidth: 'calc(100% - 16px)' }}>{path.slice(slash + 1)}</span>
          {parent && <span className="review-file-inline" style={{ ...clipped, color: muted, fontSize: 11 }}>{parent}</span>}
        </span>
        <span className="review-file-path" style={{ ...clipped, textAlign: 'left', color: muted, fontSize: 11 }}>{parent}</span>
        <span title={state.name} style={{ color: state.color, fontSize: 11, textAlign: 'center', whiteSpace: 'nowrap' }}>{state.name}</span>
        <CountCell value={stat?.added} loading={loading} add/><CountCell value={stat?.deleted} loading={loading}/>
      </button>);
      return;
    }
    const flat = !!query;
    list.push(<button key={'f:' + path} ref={selected ? active : null} style={{ ...style, paddingLeft: flat ? 6 : 20 + indent(depth),
      background: selected ? tone : 'transparent', color: selected ? accent : ink, borderRadius: 4 }}
      title={path} aria-current={selected ? 'page' : undefined} onClick={() => open(path)}>
      {icon}
      <span style={label}>{path.slice(slash + 1)}
        {flat && slash > 0 && <span style={{ display: 'block', color: muted, fontSize: 11,
          whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>{path.slice(0, slash)}</span>}
      </span>
      {status && <span title={statuses[status].name}
        style={{ color: statuses[status].color, marginLeft: 'auto', fontSize: 12, whiteSpace: 'nowrap' }}>
        {status === '?' || status === 'unknown' ? statuses[status].name : status}
      </span>}
    </button>);
  };
  const visit = (dir: Directory, depth: number) => {
    for (const [name, root] of dir.folders) {
      const { path } = root;
      if (list.length >= limit && !file.startsWith(path + '/')) { more = true; continue; }
      // 保留模块根和分叉目录，把深层单一路径合并成一行。
      let child = root, caption = name;
      while (depth > 0 && !child.files.length && child.folders.size === 1) {
        const [part, next] = child.folders.entries().next().value!;
        caption += '/' + part;
        child = next;
      }
      const visible = expanded.has(path);
      list.push(<button key={'d:' + path} title={path} aria-expanded={visible}
        style={{ ...style, paddingLeft: 6 + indent(depth), color: child.changed ? ink : muted }}
        onClick={() => expand(old => {
          const next = new Set(old);
          if (visible) next.delete(path); else next.add(path);
          return next;
        })}>
        <svg aria-hidden width="10" height="10" viewBox="0 0 12 12" style={{ flexShrink: 0, transform: visible ? 'rotate(90deg)' : undefined }}>
          <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5"/>
        </svg>
        <span style={label} title={child === root ? undefined : child.path}>{caption}</span>
      </button>);
      if (visible) visit(child, depth + 1);
    }
    for (const path of dir.files) {
      if (list.length < limit || path === file) fileRow(path, depth);
      else more = true;
    }
  };
  if (changesOnly || query) {
    for (let i = 0; i < paths.length; i++) {
      if (keys && !keys[i].includes(query)) continue;
      if (list.length >= limit) { more = true; break; }
      fileRow(paths[i], 0);
    }
    if (more && !query && paths.indexOf(file) >= limit) fileRow(file, 0);
  } else {
    visit(project.tree, 0);
  }
  return <div ref={viewport} key={changesOnly ? 'changes' : 'tree'} className={changesOnly ? 'review-changes' : undefined}
    style={{ overflow: 'auto', overscrollBehavior: 'contain', padding: changesOnly ? '0 0 6px' : '3px 5px 6px', flex: 1 }}>
    {changesOnly && <div ref={heading} style={{ ...grid, position: 'sticky', top: 0, background: layer, color: muted,
      fontSize: 11, lineHeight: '21px', borderBottom: line }}>
      <span style={{ textAlign: 'left' }}>文件</span><span style={{ textAlign: 'center' }}>状态</span>
      <span style={{ color: green }}>新增行</span><span style={{ color: red }}>删除行</span>
    </div>}
    {list}
    {!list.length && !(changesOnly && remaining > 0) && <div style={{ color: muted, padding: 8, fontSize: 13 }}>
      {query ? '没有匹配的文件' : !changesOnly ? '报告中没有文件'
        : project.formatOnly.size ? '本次比较只有格式变化' : '本次比较没有文件变更'}
    </div>}
    {more && <button style={{ ...link, marginLeft: 12 }} onClick={() => show(n => n + pageSize)}>显示更多</button>}
  </div>;
});
