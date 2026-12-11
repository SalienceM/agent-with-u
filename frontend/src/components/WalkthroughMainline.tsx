import React, { useMemo, useState } from 'react';
import { isBaselineWalk, type WalkReport } from '../utils/walkthroughStore';
import type { JavaFlowDiff, FlowDelta } from '../utils/javaFlowTypes';
import type { WalkMethod } from '../utils/javaWalkthrough';
import { baselinePaths, mainPaths } from '../utils/walkthroughMainPaths';

interface Props {
  report: WalkReport; flow: JavaFlowDiff | null;
  openMethod: (id: string) => void;
  openSource: (site: FlowDelta, description: string) => void;
}

const link: React.CSSProperties = { cursor: 'pointer', font: 'inherit', color: 'var(--theme-accent)', background: 'transparent',
  border: 0, padding: '3px 0', textAlign: 'left', overflowWrap: 'anywhere' };
const muted: React.CSSProperties = { color: 'var(--theme-text-muted)', fontSize: 12 };
const shortName = (id: string) => {
  const [owner, signature] = id.split('#');
  return owner.split('.').at(-1) + '.' + signature.split('(')[0];
};

function declarationNote(method: WalkMethod, lines?: string[]) {
  if (!lines) return '';
  const preceding = lines.slice(Math.max(0, method.line - 14), method.line - 1).join('\n').trimEnd();
  const start = preceding.lastIndexOf('/**');
  if (start < 0) return '';
  const comment = preceding.slice(start).match(/^\/\*\*([\s\S]*?)\*\/\s*(?:@[\w.]+(?:\([^\n]*\))?\s*)*$/);
  if (!comment) return '';
  return comment[1].split('\n').map(line => line.replace(/^\s*\*?\s*/, '').trim()).filter(Boolean)
    .join(' ').split(/(?:\s@\w+|[。\n])/)[0].slice(0, 94);
}

export const WalkthroughMainline: React.FC<Props> = ({ report, flow, openMethod, openSource }) => {
  const [showChanges, setShowChanges] = useState(false);
  const baselineOnly = isBaselineWalk(report);
  const [query, setQuery] = useState(''), [topic, setTopic] = useState('');
  const paths = useMemo(() => showChanges && flow ? mainPaths(report, flow) : baselinePaths(report, topic), [report, flow, showChanges, topic]);
  const [selected, setSelected] = useState(0);
  const path = paths[selected] ?? paths[0];
  const side = path?.side ?? 'head';
  const steps = useMemo(() => {
    const version = report[side];
    const methods = new Map(version.analysis.methods.map(m => [m.id, m]));
    const lines = new Map<string, string[]>();
    return (path?.methods ?? []).map(id => {
      const method = methods.get(id)!;
      if (!lines.has(method.path)) {
        const file = version.files.find(f => f.path === method.path);
        if (file) lines.set(method.path, file.text.split(/\r\n?|\n/));
      }
      return { id, name: method.owner.split('.').at(-1) + '.' + method.name, note: declarationNote(method, lines.get(method.path)) };
    });
  }, [report, path, side]);
  const changes = path?.sites.filter(site => path.changedSiteIds.includes(site.id)) ?? [];
  return <section aria-label="主干调用路径" style={{ marginBlock: 12 }}>
    <nav aria-label="基准与改动" style={{ display: 'flex', gap: 14, borderBottom: '1px solid var(--theme-border)', marginBottom: 10 }}>
      {(baselineOnly ? [false] : [false, true]).map(change => <button type="button" key={String(change)} disabled={change && !flow}
        aria-pressed={showChanges === change} onClick={() => { setShowChanges(change); setSelected(0); }}
        style={{ ...link, paddingBlock: 7, fontWeight: showChanges === change ? 700 : 400,
          borderBottom: showChanges === change ? '2px solid var(--theme-accent)' : undefined }}>
        {change ? '本次改动影响哪条路径' : '基准版本怎么运行'}</button>)}
    </nav>
    {!showChanges && <form onSubmit={e => { e.preventDefault(); setTopic(query.trim()); setSelected(0); }}
      style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', marginBottom: 7 }}>
      <label>要走查的业务　<input type="search" placeholder="输入业务词、入口或类名" value={query} maxLength={120}
        onChange={e => setQuery(e.target.value)} style={{ maxWidth: '100%' }} /></label>
      <button type="submit" style={link}>查找基准路径</button>
      {topic && <button type="button" style={link} onClick={() => { setQuery(''); setTopic(''); setSelected(0); }}>全部入口</button>}
    </form>}
    {!path ? <p style={muted}>{!showChanges ? (topic ? '基准快照中没有找到与「' + topic + '」匹配的直接调用路径。' : '已收录的基准源码中未找到可直接追溯的生产调用链。可以从方法总览核对入口。')
      : flow?.sites.some(s => s.status !== 'unchanged') ? '已找到局部变化，当前证据不足以串成直接调用链。'
      : '当前快照中没有可串联的调用变化。'}</p> : <>
    <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
      <h4 style={{ margin: 0, fontSize: 14 }}>{steps[0]?.name} 的调用路径</h4>
      <span style={muted}>{side === 'head' ? '目标版本' : '基准版本'} · 同一版本可定位的直接调用</span>
      {paths.length > 1 && <select aria-label="选择调用路径" style={{ maxWidth: '100%' }} value={selected} onChange={e => setSelected(Number(e.target.value))}>
        {paths.map((p, i) => <option key={i} value={i}>{p.side === 'head' ? '目标' : '基准'} · {shortName(p.methods[0])} → {shortName(p.methods.at(-1)!)}</option>)}
      </select>}
    </div>
    <ol style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 8px', listStyle: 'none', padding: 0, margin: '9px 0' }}>
      {steps.map((step, i) => <li key={step.id} style={{ display: 'flex', alignItems: 'stretch', gap: 8, maxWidth: '100%' }}>
        {i > 0 && <span aria-label="调用" style={{ alignSelf: 'center', color: 'var(--theme-text-muted)' }}>→</span>}
        <button type="button" onClick={() => openMethod(step.id)} data-walk-focus={'path-step:' + step.id} title={'查看调用者和源码 · ' + step.name}
          style={{ ...link, padding: '7px 10px', background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)', borderRadius: 4,
            color: 'var(--theme-text)', maxWidth: 260 }}>
          <strong>{step.name}</strong>
          {step.note && <small style={{ ...muted, display: 'block', marginTop: 3 }}>源码注释 · {step.note}</small>}
        </button></li>)}
    </ol>
    <div style={muted}>{path.startsAtGraphRoot ? '从已收录代码可追溯到的最上游开始。' : showChanges ? '显示与本次改动相连的一段路径。' : '显示基准版本中这个入口的一段调用路径。'}
      {path.sites.some(site => !!site[side]?.guard) && '部分调用只在特定条件下进入。'}</div>
    {changes.map(site => {
      const point = site[side]!;
      const label = site.status === 'added' ? '新增调用' : site.status === 'removed' ? '移除调用'
        : site.changes.includes('condition') ? '调用条件改写' : site.changes.includes('order') ? '调用顺序调整' : '调用变化';
      return <div key={site.id}><button type="button" style={link} data-walk-focus={'path-site:' + site.id} onClick={() => openSource(site, label)}>
        {label} · {point.methodId.split('#')[1]?.split('(')[0]} → {point.label} · 核对两版源码</button></div>;
    })}</>}
  </section>;
};
