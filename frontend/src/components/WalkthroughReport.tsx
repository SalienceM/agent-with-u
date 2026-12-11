import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WalkReport } from '../utils/codeWalkthrough';
import type { WalkCallDelta, WalkMethodDelta } from '../utils/javaWalkthrough';
import { walkthroughCoverage } from '../utils/walkthroughCoverage';
import { isBaselineWalk } from '../utils/walkthroughStore';
import { WalkthroughMainline } from './WalkthroughMainline';
import { WalkthroughModelNarrative } from './WalkthroughModelNarrative';
import { WalkthroughSource, type SourceScroll } from './WalkthroughSource';
import { WalkthroughFlow } from './WalkthroughFlow';
import type { JavaFlowDiff, FlowDelta } from '../utils/javaFlow';
import { appendWalkthroughQuestion } from '../utils/walkthroughQuestion';

type Page = { kind: 'flow' } | { kind: 'overview' } | { kind: 'method'; id: string }
  | { kind: 'source'; id: string; call?: WalkCallDelta; flow?: { site: FlowDelta; branch: string } };
type Visit = { page: Page; scroll: SourceScroll; top: number; focus: string; filter: string; query: string; limit: number };
const batch = 80;
const visit = (page: Page): Visit => ({ page, scroll: {}, top: 0, focus: '', filter: page.kind === 'overview' ? 'changed' : 'all', query: '', limit: batch });
const callLabels = { added: '新增调用', removed: '移除调用', modified: '调用变化', unchanged: '保留调用', unverified: '仅单侧可核对' };
const methodOf = (d: WalkMethodDelta) => (d.head || d.base)!;
const methodLabel = (d: WalkMethodDelta) => methodOf(d).owner.split('.').at(-1) + '.' + methodOf(d).signature;
function methodChange(d: WalkMethodDelta): string {
  if (d.sampleOnly) return d.head ? '仅目标快照可核对' : '仅基准快照可核对';
  if (!d.base) return '新增方法';
  if (!d.head) return '移除方法';
  const changedCalls = d.incoming.some(site => site.status !== 'unchanged' && site.status !== 'unverified');
  const changedBody = d.base.sourceHash !== d.head.sourceHash || d.base.path !== d.head.path;
  if (changedCalls && changedBody) return '实现与调用变化';
  if (changedCalls) return '调用者变化';
  return d.changed ? '方法变化' : '未变';
}

export const walkControlStyle: React.CSSProperties = { border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 3px)',
  padding: '5px 9px', color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)', font: 'inherit', minHeight: 30, maxWidth: '100%' };
export const walkMutedStyle: React.CSSProperties = { color: 'var(--theme-text-muted)', fontSize: 12, overflowWrap: 'anywhere' };
const actionStyle: React.CSSProperties = { ...walkControlStyle, cursor: 'pointer' };
const linkStyle: React.CSSProperties = { background: 'transparent', color: 'var(--theme-accent)', border: 0, cursor: 'pointer',
  font: 'inherit', fontWeight: 600, padding: '3px 0', textAlign: 'left', overflowWrap: 'anywhere' };
export const walkRowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
const itemStyle: React.CSSProperties = { borderBottom: '1px solid var(--theme-border)', padding: '9px 4px', overflowWrap: 'anywhere' };

interface CallGraphProps {
  method: WalkMethodDelta; calls: WalkCallDelta[]; indexed: Map<string, WalkMethodDelta>;
  isCycle: (id: string) => boolean; onFollow: (id: string) => void;
}
const CallGraph: React.FC<CallGraphProps> = ({ method, calls, indexed, isCycle, onFollow }) => {
  const groups = useMemo(() => {
    const byCaller = new Map<string, WalkCallDelta[]>();
    for (const site of calls) {
      const id = (site.head || site.base)!.callerId;
      if (!byCaller.has(id)) byCaller.set(id, []);
      byCaller.get(id)!.push(site);
    }
    return [...byCaller];
  }, [calls]);
  if (!groups.length) return null;
  const visible = groups.slice(0, 5), rowHeight = 49, height = visible.length * rowHeight;
  const short: React.CSSProperties = { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
  return <section aria-label="直接调用关系图" style={{ marginBlock: 9, padding: '8px clamp(6px, 1vw, 12px)', background: 'var(--theme-bg-secondary)',
    border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-lg, 4px)' }}>
    <div style={{ ...walkRowStyle, marginBottom: 4 }}><strong>直接调用关系图</strong><span style={walkMutedStyle}>
      {visible.length < groups.length ? `显示 ${visible.length} / ${groups.length} 个调用方` : `${groups.length} 个调用方`}</span></div>
    <div style={{ display: 'grid', alignItems: 'center', gridTemplateColumns: 'minmax(0, 1fr) clamp(25px, 7vw, 90px) minmax(0, 1fr)', maxWidth: 860 }}>
      <div>{visible.map(([id, sites]) => {
        const caller = indexed.get(id);
        const candidate = sites.some(site => site.base?.certainty === 'candidate' || site.head?.certainty === 'candidate');
        const cycle = isCycle(id);
        const statuses = (Object.keys(callLabels) as WalkCallDelta['status'][]).map(status => {
          const count = sites.filter(site => site.status === status).length;
          return count ? callLabels[status] + ' ' + count : '';
        }).filter(Boolean);
        const label = caller ? methodLabel(caller) : id;
        return <div key={id} style={{ height: rowHeight, display: 'grid', alignItems: 'center' }}>
          <button type="button" disabled={cycle || !caller} aria-label={'关系图 · ' + label + (cycle ? ' · 循环调用' : ' · 上溯')}
            data-walk-focus={'graph:' + id} title={label + ' · ' + statuses.join(' / ')} onClick={() => onFollow(id)}
            style={{ ...actionStyle, textAlign: 'left', minWidth: 0, padding: '3px 8px', background: 'var(--theme-bg)',
              borderStyle: candidate ? 'dashed' : 'solid', borderLeft: '3px solid var(--theme-accent)' }}>
            <strong style={short}>{label}</strong><small style={{ ...short, color: 'var(--theme-text-muted)' }}>
              {cycle && '循环 · '}{candidate && '候选 · '}{statuses.join(' / ')}</small>
          </button></div>;
      })}</div>
      <svg aria-hidden="true" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" style={{ width: '100%', height, color: 'var(--theme-accent)' }}>
        {visible.map(([id], i) => <path key={id} d={`M0 ${(i + 0.5) * rowHeight} C45 ${(i + 0.5) * rowHeight}, 45 ${height / 2}, 87 ${height / 2}`}
          fill="none" stroke="currentColor" strokeOpacity=".65" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />)}
        <path d={`M85 ${height / 2 - 4} L99 ${height / 2} L85 ${height / 2 + 4} Z`} fill="currentColor" />
      </svg>
      <div style={{ minWidth: 0, padding: 9, background: 'var(--theme-accent-bg)', border: '1px solid var(--theme-accent)',
        borderRadius: 'var(--ui-radius-sm, 3px)' }}><small style={walkMutedStyle}>当前方法</small>
        <strong title={methodLabel(method)} style={short}>{methodLabel(method)}</strong></div>
    </div>
  </section>;
};

interface ReportProps {
  report: WalkReport; flow: JavaFlowDiff | null; flowError: string; sessionId: string; execKey: string; workingDir: string;
}
export const WalkthroughReport: React.FC<ReportProps> = ({ report, flow: rawFlow, flowError, sessionId, execKey, workingDir }) => {
  const coverage = useMemo(() => walkthroughCoverage(report, rawFlow), [report, rawFlow]);
  const { methods, flow } = coverage;
  const baselineOnly = isBaselineWalk(report);
  const indexed = useMemo(() => new Map(methods.map(method => [method.id, method])), [methods]);
  const changedCount = useMemo(() => methods.filter(method => method.changed).length, [methods]);
  const [history, setHistory] = useState(() => [visit({ kind: 'flow' })]);
  const [openedRelations, setOpenedRelations] = useState(false);
  const current = history[history.length - 1], page = current.page;
  const method = 'id' in page ? indexed.get(page.id) : undefined;
  const content = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const open = (next: Page) => setHistory(prev => {
    const item = visit(next);
    if (baselineOnly && next.kind === 'overview') item.filter = 'all';
    return [...prev, item];
  });
  const openMethod = (id: string) => open({ kind: 'method', id });
  const openSource = (site: FlowDelta, branch: string) => open({ kind: 'source', id: (site.head || site.base)!.methodId, flow: { site, branch } });
  const patch = (change: Partial<Visit>) => setHistory(prev => [...prev.slice(0, -1), { ...prev[prev.length - 1], ...change }]);
  const isCycle = (id: string) => history.some(({ page: step }) => step.kind === 'method' && step.id === id);
  // 保存每一层的滚动、过滤和焦点；上溯再返回时继续从原来的调用点阅读。
  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    el.scrollTop = current.top;
    const target = Array.from(el.querySelectorAll<HTMLElement>('[data-walk-focus]')).find(row => row.dataset.walkFocus === current.focus && row.getClientRects().length);
    if (target || history.length > 1 || current.focus) (target || heading.current)?.focus({ preventScroll: true });
  }, [page]);
  const methodRows = useMemo(() => {
    if (page.kind !== 'overview') return [];
    const needle = current.query.trim().toLowerCase();
    return methods.filter(row => (current.filter === 'all' || row.changed) &&
      (!needle || [row.id, methodOf(row).signature, methodOf(row).path].some(text => text.toLowerCase().includes(needle))));
  }, [methods, page, current.filter, current.query]);
  const calls = useMemo(() => {
    if (page.kind !== 'method' || !method) return [];
    return method.incoming.filter(row => current.filter === 'all' || row.status === current.filter)
      .sort((a, b) => Number(a.status === 'unchanged') - Number(b.status === 'unchanged'));
  }, [method, page, current.filter]);
  const more = (total: number) => total > current.limit &&
    <button type="button" style={actionStyle} data-walk-focus="more" onClick={() => patch({ limit: current.limit + batch })}>显示更多（剩余 {total - current.limit} 项）</button>;
  const upButton = (callerId: string, focus: string) => {
    const cycle = isCycle(callerId);
    return <button type="button" style={actionStyle} disabled={cycle || !indexed.has(callerId)} data-walk-focus={focus}
      title={cycle ? '该方法已在当前路径，可从路径返回查看' : '查看谁调用这个调用者'} onClick={() => open({ kind: 'method', id: callerId })}>
      {cycle ? '已在路径中（循环调用）' : '上溯调用者'}</button>;
  };
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minHeight: 0 }}>
    {history.length > 1 && <nav aria-label="走查路径" style={{ ...walkRowStyle, paddingBlock: 3, maxHeight: 75, overflowY: 'auto' }}>
      <button type="button" style={actionStyle} onClick={() => setHistory(prev => prev.slice(0, -1))}>← 返回</button>
      {history.map(({ page: step }, index) => {
        const row = 'id' in step ? indexed.get(step.id) : undefined;
        const label = step.kind === 'overview' ? '方法总览' : step.kind === 'flow' ? '业务主线' : step.kind === 'source' ? '源码' : row ? methodOf(row).name : '方法';
        return <React.Fragment key={index}>{index > 0 && <span aria-hidden style={walkMutedStyle}>›</span>}
          {index === history.length - 1 ? <span aria-current="page">{label}</span>
            : <button type="button" style={linkStyle} onClick={() => setHistory(prev => prev.slice(0, index + 1))}>{label}</button>}
        </React.Fragment>;
      })}
    </nav>}
    <div ref={content} onScroll={event => { current.top = event.currentTarget.scrollTop; }}
      onFocusCapture={event => { const key = (event.target as HTMLElement).dataset.walkFocus; if (key) current.focus = key; }}
      style={{ flex: 1, minHeight: 0, overflow: 'auto', display: page.kind === 'source' ? 'flex' : 'block', flexDirection: 'column' }}>
      <div hidden={page.kind !== 'flow'}>
        <div style={{ ...walkRowStyle, margin: '4px 0 9px' }}>
          <h3 tabIndex={-1} style={{ margin: 0, flex: 1 }}>业务主线</h3>
          <button type="button" style={actionStyle} data-walk-focus="method-index" onClick={() => open({ kind: 'overview' })}>方法总览</button>
        </div>
        <WalkthroughModelNarrative report={report} flow={flow} sessionId={sessionId} execKey={execKey}
          workingDir={workingDir} openMethod={openMethod} />
        <WalkthroughMainline report={report} flow={flow} openMethod={openMethod} openSource={openSource} />
        {flow ?
          <details data-walk-flow-details="" style={{ marginBlock: 9 }}
            onToggle={e => { if (e.currentTarget.open) setOpenedRelations(true); }}><summary style={{ cursor: 'pointer', fontWeight: 600 }}>
            展开流程图与逐条关系</summary>
            {openedRelations && <WalkthroughFlow report={report} flow={flow} sessionId={sessionId} execKey={execKey} workingDir={workingDir}
              changedMethods={changedCount} openMethod={openMethod} openSource={openSource} />}
          </details>
          : !baselineOnly && <p style={walkMutedStyle}>{flowError ? '仍可打开方法总览查看已保存的调用。' : '可从方法总览查看已保存的调用。'}</p>}
        {!baselineOnly && <details style={{ ...walkMutedStyle, marginBlock: 8 }}><summary style={{ cursor: 'pointer' }}>
          两版共同收录 {coverage.shared} 个文件，其中 {coverage.changedPaths.length} 个正文不同
          {!!coverage.unknownPaths.length && ' · ' + coverage.unknownPaths.length + ' 个单侧文件无法判断增删'}</summary>
          {coverage.changedPaths.map(path => <div key={path}>两版正文不同 · {path}</div>)}
          {coverage.unknownPaths.map(path => <div key={path}>仅在一侧收录 · {path}</div>)}
        </details>}
        {!!coverage.unknownFlow.length && <details style={walkMutedStyle}><summary style={{ cursor: 'pointer' }}>
          另有 {coverage.unknownFlow.length} 处调用或返回缺少对侧证据，单独核对</summary>
          {coverage.unknownFlow.slice(0, current.limit).map(site => {
            const point = (site.head ?? site.base)!;
            return <div key={site.id}><button type="button" style={linkStyle} onClick={() => openSource(site, '仅单侧可核对')}>
              {site.head ? '目标' : '基准'} · {point.path}:{point.line} · {point.label}</button></div>;
          })}{more(coverage.unknownFlow.length)}
        </details>}
      </div>
      {page.kind === 'overview' && <>
        <h3 tabIndex={-1} ref={heading} style={{ margin: '4px 0 8px' }}>方法总览</h3>
        <div style={walkRowStyle}>
          {!baselineOnly && <select aria-label="方法范围" data-walk-focus="filter" style={walkControlStyle} value={current.filter}
            onChange={e => patch({ filter: e.target.value, limit: batch })}>
            <option value="changed">有变化的方法（{changedCount}）</option><option value="all">全部方法（{methods.length}）</option>
          </select>}
          <input type="search" aria-label="搜索方法" placeholder="搜索方法、类或路径" data-walk-focus="query"
            style={walkControlStyle} value={current.query} onChange={e => patch({ query: e.target.value, limit: batch })} />
          <span style={walkMutedStyle}>{methodRows.length} 个方法</span>
        </div>
        {methodRows.slice(0, current.limit).map(row => {
          const definition = methodOf(row), changedCalls = row.incoming.filter(site => site.status !== 'unchanged' && site.status !== 'unverified').length;
          return <article key={row.id} style={itemStyle}><div style={walkRowStyle}>
            <button type="button" style={linkStyle} data-walk-focus={row.id} onClick={() => open({ kind: 'method', id: row.id })}>
              {methodLabel(row)}</button>
            {!baselineOnly && <span>{methodChange(row)}</span>}
          </div><div style={walkMutedStyle}>{definition.path}:{definition.line} · {row.incoming.length} 个调用点{changedCalls > 0 && ` · ${changedCalls} 个变化`}</div></article>;
        })}
        {!methodRows.length && <p role="status">{current.query ? '没有匹配此搜索的方法。' : methods.length ? '在已分析的源码中没有找到方法或调用变化。可切换到全部方法继续走查。' : '在这两个版本的已收录文件中没有识别到 Java 方法。'}</p>}
        {more(methodRows.length)}
      </>}
      {page.kind === 'method' && method && <>
        <div style={walkRowStyle}><h3 tabIndex={-1} ref={heading} style={{ margin: '4px 0', overflowWrap: 'anywhere' }}>{methodLabel(method)}</h3>
          <button type="button" style={actionStyle} data-walk-focus="definition" onClick={() => open({ kind: 'source', id: method.id })}>查看方法源码</button></div>
        <div style={walkMutedStyle}>{methodOf(method).owner}{!baselineOnly && ' · ' + methodChange(method)}</div>
        <div style={{ ...walkRowStyle, margin: '12px 0 5px' }}><strong>谁调用此方法</strong>
          {!baselineOnly && <select style={walkControlStyle} aria-label="调用变化筛选" data-walk-focus="filter" value={current.filter}
            onChange={e => patch({ filter: e.target.value, limit: batch })}>
            <option value="all">全部调用点（{method.incoming.length}）</option>
            {Object.entries(callLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>}</div>
        <CallGraph method={method} calls={calls} indexed={indexed} isCycle={isCycle} onFollow={id => open({ kind: 'method', id })} />
        {calls.slice(0, current.limit).map((site, index) => {
          const evidence = (site.head || site.base)!, caller = indexed.get(evidence.callerId);
          const key = evidence.callerId + ':' + evidence.line + ':' + evidence.column + ':' + index;
          return <article key={key} style={itemStyle}>
            <div style={walkRowStyle}><button type="button" style={linkStyle} disabled={!caller} data-walk-focus={'site:' + key}
              onClick={() => open({ kind: 'source', id: evidence.callerId, call: site })}>{caller ? methodLabel(caller) : evidence.callerId}</button>
              {!baselineOnly && <span>{callLabels[site.status]}</span>}<span style={walkMutedStyle}>{evidence.certainty === 'candidate' ? '候选匹配' : '静态匹配'}</span></div>
            <div style={{ ...walkRowStyle, marginBlock: 3 }}>
              {(['base', 'head'] as const).map(side => {
                if (baselineOnly && side === 'head') return null;
                const location = site[side];
                return location && <span key={side} style={walkMutedStyle}>{side === 'base' ? '基准' : '目标'} {location.path}:{location.line}:{location.column}</span>;
              })}
            </div>
            {(site.status === 'modified' && site.base && site.head ? [site.base, site.head] : [evidence]).map((location, i) =>
              <div key={i} style={{ marginBlock: 5 }}>
                {site.status === 'modified' && <span style={walkMutedStyle}>{i ? '目标' : '基准'} · {location.certainty === 'candidate' ? '候选' : '静态匹配'} </span>}
                <code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{location.expression}</code>
                {location.guard && <div style={walkMutedStyle}>条件 · <code>{location.guard}</code></div>}
              </div>)}
            <div style={walkRowStyle}><button type="button" style={actionStyle} disabled={!caller} data-walk-focus={'source:' + key}
              onClick={() => open({ kind: 'source', id: evidence.callerId, call: site })}>定位调用点</button>{upButton(evidence.callerId, 'up:' + key)}</div>
          </article>;
        })}
        {!calls.length && <p role="status">{method.incoming.length ? '此筛选下没有调用点。' : '已分析的源码中没有识别到此方法的调用者。'}</p>}
        {more(calls.length)}
      </>}
      {page.kind === 'source' && method && <>
        <div style={{ ...walkRowStyle, paddingBottom: 8 }}><h3 ref={heading} tabIndex={-1} style={{ margin: 0, overflowWrap: 'anywhere' }}>{methodLabel(method)}</h3>
          {(page.call || page.flow) && upButton(method.id, 'up')}{page.call && <span style={walkMutedStyle}>{callLabels[page.call.status]}</span>}
          {page.flow && <span style={walkMutedStyle}>{page.flow.branch}</span>}</div>
        <WalkthroughSource method={method} call={page.call} flow={page.flow} report={report} scroll={current.scroll}
          onAppend={text => appendWalkthroughQuestion(sessionId, execKey, workingDir, text)} />
      </>}
    </div>
  </div>;
};
