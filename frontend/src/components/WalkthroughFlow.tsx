import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WalkReport } from '../utils/codeWalkthrough';
import type { FlowDelta, FlowSite, JavaFlowDiff } from '../utils/javaFlow';
import type { WalkFlowGroup, WalkFlowGrouping } from '../utils/walkFlowGroups';
import { isWalkthroughTestPath } from '../utils/walkthroughMainPaths';
import { appendWalkthroughQuestion } from '../utils/walkthroughQuestion';
import { FlowGroupSuggestions } from './FlowGroupSuggestions';
import { WalkthroughFlowGraph, type FlowBranch } from './WalkthroughFlowGraph';
import { WalkthroughImpact } from './WalkthroughImpact';
import { useWalkFlowGroups, WalkthroughGroupEditor } from './WalkthroughGroupEditor';

const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 };
const mutedStyle: React.CSSProperties = { color: 'var(--theme-text-muted)', fontSize: 12, overflowWrap: 'anywhere' };
const buttonStyle: React.CSSProperties = { font: 'inherit', cursor: 'pointer', padding: '5px 9px', minHeight: 30,
  background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 3px)' };
const labelFor = { added: '新增', removed: '移除', changed: '变化', unchanged: '保留' };
const changeFor = { condition: '条件变化', order: '顺序变化', expression: '表达式变化' };
const kindFor = { call: '方法调用', return: '返回', queue: '队列交接线索（按名称推测）', database: '数据库操作线索（按名称推测）', external: '外部请求线索（按名称推测）' };
const colors = { added: 'var(--theme-success, var(--theme-accent))', removed: 'var(--theme-error, var(--theme-accent))',
  changed: 'var(--theme-accent)', unchanged: 'var(--theme-text-muted)' };
const branchName = (branch: FlowBranch) => branch.from.id === branch.to.id ? branch.from.label + '（模块内部）' : branch.from.label + ' → ' + branch.to.label;
function changeTitle(branch: FlowBranch) {
  const subject = '「' + branch.from.label + '」', step = '「' + branch.to.label + '」';
  if (branch.status === 'unchanged') return branchName(branch) + ' · 两版均收录';
  if (branch.candidate) return branchName(branch) + ' · ' + branch.label + '，含待核实关系';
  if (branch.from.id === branch.to.id) return subject + '内部的步骤发生变化';
  if (branch.status === 'added') return subject + '新增了' + step + '这一步';
  if (branch.status === 'removed') return subject + '移除了原有的' + step + '步骤';
  if (branch.label.includes('条件变化')) return subject + '进入' + step + '的条件发生变化';
  if (branch.label.includes('顺序变化')) return subject + '调整了执行' + step + '的顺序';
  return subject + '与' + step + '的交互发生变化';
}

// 阅读顺序只影响默认入口。配对的条件、顺序及调用变化优先，保留分支与测试仍能从目录进入。
function reviewRank(delta: FlowDelta): number {
  if (delta.status === 'unchanged') return 100;
  const site = (delta.head ?? delta.base)!;
  const isTest = isWalkthroughTestPath(site.path);
  const constrained = delta.changes.includes('condition') || delta.changes.includes('order');
  const accessor = /#(?:get|set)[A-Z_][^#(]*\(/.test(site.targetMethodId ?? site.methodId);
  let rank = 3;
  if (constrained) rank = 0;
  else if (site.kind === 'return') rank = 6;
  else if (accessor) rank = 5;
  else if (delta.changes.includes('expression')) rank = 1;
  else if (site.kind !== 'call') rank = 2;
  else if (delta.base && delta.head) rank = 4;
  return rank + (site.certainty === 'candidate' ? 7 : 0) + (isTest ? 14 : 0);
}

function branchesFor(flow: JavaFlowDiff, grouping: WalkFlowGrouping): FlowBranch[] {
  const result = new Map<string, FlowBranch>();
  function pair(site: FlowSite | undefined) {
    if (!site) return;
    const from = grouping.byMember.get(site.flowMethodId ?? site.methodId), to = grouping.byMember.get(site.targetId);
    if (from && to) return { from, to, key: JSON.stringify([from.id, to.id]) };
  }
  function add(route: NonNullable<ReturnType<typeof pair>>, site: FlowDelta) {
    let branch = result.get(route.key);
    if (!branch) {
      branch = { ...route, sites: [], candidate: false, status: 'unchanged', label: '' };
      result.set(route.key, branch);
    }
    branch.sites.push(site);
    if (site.base?.certainty === 'candidate' || site.head?.certainty === 'candidate') branch.candidate = true;
  }
  for (const site of flow.sites) {
    const base = pair(site.base), head = pair(site.head);
    if (base && head && base.key !== head.key) {
      add(base, { ...site, status: 'removed', changes: [], head: undefined });
      add(head, { ...site, status: 'added', changes: [], base: undefined });
    } else if (head || base) add((head ?? base)!, site);
  }
  for (const branch of result.values()) {
    const sites = branch.sites;
    const hasBase = sites.some(s => s.base), hasHead = sites.some(s => s.head);
    branch.status = !hasBase ? 'added' : !hasHead ? 'removed' : sites.some(s => s.status !== 'unchanged') ? 'changed' : 'unchanged';
    const changes = [...new Set(sites.flatMap(s => s.changes))];
    branch.label = branch.status === 'changed' ? changes.map(c => changeFor[c]).join('、') ||
      (sites.some(s => !s.base || !s.head) ? '调用点增减' : '静态匹配变化') : labelFor[branch.status];
    sites.sort((a, b) => reviewRank(a) - reviewRank(b));
  }
  const priority = { changed: 0, added: 1, removed: 2, unchanged: 3 };
  return [...result.values()].sort((a, b) => reviewRank(a.sites[0]) - reviewRank(b.sites[0]) || priority[a.status] - priority[b.status]);
}

// 默认保留变化两端的上下游。切换到其他模块时复用这张冻结的图，无须再分析项目。
function neighborhood(branches: FlowBranch[], focus: FlowBranch | undefined, module: string) {
  const primary = module || focus?.from.id;
  if (!primary) return [];
  const relevant = branches.filter(b => b.from.id === primary || b.to.id === primary);
  const selected = focus && relevant.includes(focus) ? [focus, ...relevant.filter(b => b !== focus)] : relevant;
  const direct = selected.slice(0, 6);
  const peers = new Set(direct.flatMap(b => [b.from.id, b.to.id]));
  const nearby = branches.filter(b => b.from.id !== primary && b.to.id !== primary && (peers.has(b.from.id) || peers.has(b.to.id)));
  return [...direct, ...nearby].slice(0, 7);
}

function ordersInScope(branches: FlowBranch[], source: string, active?: FlowBranch) {
  type Member = { base: FlowSite; head: FlowSite; name: string; branchKey: string };
  const blocks = new Map<string, Member[]>();
  for (const branch of branches) {
    if (branch.from.id !== source) continue;
    for (const { changes, base, head } of branch.sites) {
      if (!changes.includes('order') || !base?.block || !head?.block) continue;
      const key = JSON.stringify([base.methodId, base.block, base.guard, head.methodId, head.block, head.guard]);
      const group = blocks.get(key) ?? [];
      group.push({ base, head, name: branch.to.label, branchKey: branch.key });
      blocks.set(key, group);
    }
  }
  // 默认只展示一个完整可比的语句块，绝不将不同方法或互斥条件拼成线性顺序。
  const block = [...blocks.values()].find(members => members.length >= 2 && (!active || members.some(member => member.branchKey === active.key)));
  if (!block) return;
  const sequence = (side: 'base' | 'head') => [...block].sort((a, b) => a[side].order - b[side].order).map(m => m.name);
  const before = sequence('base'), after = sequence('head');
  if (before.join('\u0000') === after.join('\u0000')) return;
  const format = (steps: string[]) => steps.slice(0, 8).join(' → ') + (steps.length > 8 ? ' …' : '');
  return { base: format(before), head: format(after), guard: block[0].head.guard, methodId: block[0].head.methodId };
}

const shortMethod = (id: string) => {
  const [owner, method] = id.split('#');
  return method ? owner.split('.').at(-1) + '.' + method : id;
};

function comparisonSites(branch: FlowBranch, flow: JavaFlowDiff) {
  const site = branch.sites[0];
  if (site.base && site.head) return { site };
  const anchor = (site.head ?? site.base)!;
  // 只在同一方法恰有一增一删时并列另一条证据，避免把多条路径或不同条件解释为替代关系。
  const changes = flow.sites.filter(delta => delta.status !== 'unchanged' &&
    (delta.base?.methodId === anchor.methodId || delta.head?.methodId === anchor.methodId));
  if (changes.length !== 2) return { site };
  const other = changes.find(delta => site.head ? delta.status === 'removed' : delta.status === 'added');
  const companion = site.head ? other?.base : other?.head;
  return { site, companion: companion?.guard === anchor.guard ? companion : undefined };
}

const BranchComparison: React.FC<{ branch: FlowBranch; flow: JavaFlowDiff; sequence: ReturnType<typeof ordersInScope> }> =
  ({ branch, flow, sequence }) => {
    const { site, companion } = useMemo(() => comparisonSites(branch, flow), [branch, flow]);
    const anchor = (site.head ?? site.base)!;
    return <section aria-label="当前关系对比" style={{ padding: '8px 10px', borderLeft: '3px solid var(--theme-accent)',
      background: 'var(--theme-bg-secondary)', marginBlock: 8, overflowWrap: 'anywhere' }}>
      <div style={rowStyle}><strong>{changeTitle(branch)}</strong><span style={mutedStyle}>{shortMethod(sequence?.methodId ?? anchor.methodId)}
        {!sequence && branch.sites.length > 1 && ' · 选取其中一处'}</span></div>
      {sequence ? <div aria-label="动作顺序对比">
        {sequence.guard && <div style={mutedStyle}>条件 · {sequence.guard}</div>}
        <div>原来（基准顺序） · {sequence.base}</div><div>现在（目标顺序） · {sequence.head}</div></div> :
        (['base', 'head'] as const).map(side => {
          const located = site[side] ?? companion;
          return <div key={side} style={{ marginTop: 3 }}><b>{side === 'base' ? '原来' : '现在'}</b> · {located ? <>
            {!site[side] && (side === 'base' ? '同一方法中已移除的动作 ' : '同一方法中新增的动作 ')}
            {located.guard && <>条件 <code>{located.guard}</code> 下，</>}
            <code>{located.expression}</code>
            {located.certainty === 'candidate' && <span style={mutedStyle}> · 候选匹配</span>}
          </> : <span>此版本已收录的源码中未匹配到这一处</span>}</div>;
        })}
    </section>;
  };

interface Props {
  report: WalkReport; flow: JavaFlowDiff; sessionId: string; execKey: string; workingDir: string; changedMethods: number;
  openMethod: (id: string) => void;
  openSource: (site: FlowDelta, branch: string) => void;
}

export const WalkthroughFlow: React.FC<Props> = ({ flow, report, sessionId, execKey, workingDir, changedMethods, openMethod, openSource }) => {
  const { grouping, save, ready, error } = useWalkFlowGroups(report, sessionId, execKey, workingDir, report.flow ?? flow);
  const branches = useMemo(() => branchesFor(flow, grouping), [flow, grouping]);
  const [selection, setSelection] = useState(''), [expanded, setExpanded] = useState(''), [module, setModule] = useState('');
  const [siteLimit, setSiteLimit] = useState(25);
  const mapRef = useRef<HTMLElement>(null), jumpTarget = useRef('');
  const focus = useMemo(() => branches.find(b => b.key === selection) || branches.find(b => b.from.id === module || b.to.id === module) || branches[0], [branches, selection, module]);
  const selectedModule = grouping.groups.find(g => g.id === module);
  const visible = useMemo(() => neighborhood(branches, focus, selectedModule?.id ?? ''), [branches, focus, selectedModule]);
  const active = visible.find(b => b.key === expanded);
  const impactFocus = active ?? focus;
  const changed = useMemo(() => branches.filter(b => b.status !== 'unchanged'), [branches]);
  const modules = useMemo(() => {
    const impacted = new Map<string, { group: WalkFlowGroup; count: number; rank: number }>();
    for (const branch of changed) {
      const hasAction = branch.sites.some(s => (s.head || s.base)!.kind !== 'return');
      for (const group of !hasAction || branch.from.id === branch.to.id ? [branch.from] : [branch.from, branch.to]) {
        const row = impacted.get(group.id);
        if (row) row.count++; else impacted.set(group.id, { group, count: 1, rank: reviewRank(branch.sites[0]) });
      }
    }
    return [...impacted.values()].sort((a, b) => a.rank - b.rank || b.count - a.count).map(({ group, count }) => {
      const method = group.memberIds.find(id => !id.startsWith('return:') && !id.startsWith('api:'));
      const origin = method ? shortMethod(method) + (group.memberIds.length > 1 ? ' 等' : '') : '';
      return { ...group, count, origin };
    });
  }, [changed]);
  const [moduleLimit, setModuleLimit] = useState(8), [moduleSearch, setModuleSearch] = useState('');
  const matchingModules = modules.filter(g => (g.label + ' ' + g.origin + ' ' + g.memberIds.join(' ')).toLowerCase().includes(moduleSearch.trim().toLowerCase()));
  const selectModule = (id: string) => {
    setModule(value => value === id ? '' : id); setSelection(''); setExpanded(''); setFindOpen(false);
  };
  const [findOpen, setFindOpen] = useState(false), [search, setSearch] = useState(''), [showAll, setShowAll] = useState(false), [limit, setLimit] = useState(50);
  const matches = useMemo(() => {
    if (!findOpen) return [];
    const query = search.trim().toLowerCase();
    return (showAll || !changed.length ? branches : changed).filter(b => !query || (branchName(b) + b.label).toLowerCase().includes(query));
  }, [findOpen, search, showAll, branches, changed]);
  const selectBranch = (b: FlowBranch) => {
    setExpanded(value => value === b.key ? '' : b.key);
    setSiteLimit(25);
  };
  const jump = (b: FlowBranch) => {
    jumpTarget.current = b.key;
    setSelection(b.key); setExpanded(b.key); setModule(''); setSiteLimit(25); setFindOpen(false);
  };
  useLayoutEffect(() => {
    const key = jumpTarget.current;
    if (!key) return;
    jumpTarget.current = '';
    const button = Array.from(mapRef.current?.querySelectorAll<HTMLButtonElement>('button[data-walk-focus]') ?? [])
      .find(el => el.dataset.walkFocus === 'branch:' + key);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selection, expanded, module, findOpen]);
  const sequence = useMemo(() => impactFocus?.sites.some(s => s.changes.includes('order'))
    ? ordersInScope(branches, impactFocus.from.id, impactFocus) : undefined, [branches, impactFocus]);
  const append = (text: string) => appendWalkthroughQuestion(sessionId, execKey, workingDir, text);
  return <>
    <div aria-label="整体流程变化" style={{ ...rowStyle, marginBlock: '4px 6px' }}><strong style={{ fontSize: 15 }}>{changed.length
      ? '已收录的源码中有 ' + changed.length + ' 条交互变化'
      : branches.length ? '已收录的流程交互没有识别到变化' : '当前范围没有可归纳的流程交互'}</strong>
      {!!changed.length && <span style={mutedStyle}>涉及 {modules.length} 个流程模块</span>}</div>
    {flow.warnings.length > 0 && <details style={{ ...mutedStyle, marginBlock: 5 }}><summary>静态分析的覆盖范围与限制（{flow.warnings.length} 条提示）</summary>
      {flow.warnings.map((warning, index) => <div key={index}>{warning}</div>)}</details>}
    {!changed.length && changedMethods > 0 && <p role="status">{changedMethods} 个方法有代码或调用差异，可从「方法总览」核查内部实现。</p>}
    {impactFocus && (!!changed.length || active) && <BranchComparison branch={impactFocus} flow={flow} sequence={sequence} />}
    {modules.length > 0 && <nav aria-label="受影响模块" style={{ ...rowStyle, marginBlock: 8 }}>
      <strong>按流程模块查看</strong>
      {modules.length > 8 && <input type="search" aria-label="搜索受影响模块" placeholder="搜索模块" value={moduleSearch} style={buttonStyle}
        onChange={e => { setModuleSearch(e.target.value); setModuleLimit(8); }} />}
      {matchingModules.slice(0, moduleLimit).map(g => <button key={g.id} type="button" aria-pressed={g.id === module}
        data-walk-focus={'nav:' + g.id} onClick={() => selectModule(g.id)} style={{ ...buttonStyle, maxWidth: '100%', textAlign: 'left',
          overflowWrap: 'anywhere', borderColor: g.id === module ? 'var(--theme-accent)' : undefined }}>
        {g.label} · {g.count} 条变化{g.origin && <small style={{ display: 'block', color: 'var(--theme-text-muted)' }}>{g.origin}</small>}</button>)}
      {matchingModules.length > moduleLimit && <button type="button" style={buttonStyle} onClick={() => setModuleLimit(moduleLimit + 30)}>更多模块（{matchingModules.length - moduleLimit}）</button>}
      {!matchingModules.length && <span role="status">没有匹配的模块。</span>}
    </nav>}
    {visible.length > 0 && <section aria-label="版本流程图" ref={mapRef}>
      <div style={{ ...mutedStyle, marginBlock: 5 }}>{selectedModule ? selectedModule.label + ' · ' : ''}局部流程 · 显示 {visible.length} / {branches.length} 条交互</div>
      <WalkthroughFlowGraph branches={visible} active={active?.key ?? ''} module={module} onBranch={selectBranch} onModule={selectModule} />
      <div style={{ ...rowStyle, marginBlock: 8 }}>
        {visible.map(b => <button type="button" key={b.key} aria-expanded={active?.key === b.key}
          aria-label={(active?.key === b.key ? '收起分支 · ' : '展开分支 · ') + branchName(b) + ' · ' + b.label}
          data-walk-focus={'branch:' + b.key} onClick={() => selectBranch(b)} style={{ ...buttonStyle, textAlign: 'left', overflowWrap: 'anywhere',
            borderColor: active?.key === b.key ? 'var(--theme-accent)' : undefined, background: active?.key === b.key ? 'var(--theme-accent-bg)' : undefined }}>
          <span style={{ color: colors[b.status] }}>{b.label}</span> · {branchName(b)}{b.candidate && ' · 待核实'}</button>)}
      </div></section>}
    {active && <section role="region" aria-label="分支详情" style={{ borderLeft: '3px solid var(--theme-accent)', paddingLeft: 10, marginBlock: '10px 14px' }}>
      <div style={rowStyle}><strong>{branchName(active)}</strong><span>{active.label}</span><span style={mutedStyle}>{active.sites.length} 处证据</span></div>
      {active.sites.slice(0, siteLimit).map(site => {
        const current = (site.head || site.base)!;
        const caller = current.targetMethodId ?? current.methodId;
        return <div key={site.id} style={{ borderBottom: '1px solid var(--theme-border)', paddingBlock: 7 }}>
          <div>{labelFor[site.status]} · {kindFor[current.kind]}{site.changes.length > 0 && ' · ' + site.changes.map(c => changeFor[c]).join('、')}</div>
          {(['base', 'head'] as const).map(side => {
            const at = site[side];
            if (!at) return null;
            return <div key={side} style={{ marginBlock: 3, overflowWrap: 'anywhere' }}>
              <span style={mutedStyle}>{side === 'base' ? '基准' : '目标'} {at.path}:{at.line}:{at.column} · {at.certainty === 'candidate' ? '待核实' : '静态定位'}</span>
              {at.guard && <span> · 条件 <code>{at.guard}</code></span>} <code>{at.expression}</code>
            </div>;
          })}
          <div style={rowStyle}><button type="button" data-walk-focus={'flow-source:' + site.id} style={buttonStyle}
            onClick={() => openSource(site, branchName(active) + ' · ' + active.label)}>查看两版源码</button>
            <button type="button" data-walk-focus={'flow-method:' + site.id} style={buttonStyle} onClick={() => openMethod(caller)}>
              {current.targetMethodId ? '谁调用此方法' : '谁调用所在方法'}</button></div>
        </div>;
      })}
      {active.sites.length > siteLimit && <button type="button" style={buttonStyle} onClick={() => setSiteLimit(siteLimit + 25)}>更多证据</button>}
    </section>}
    {impactFocus && impactFocus.status !== 'unchanged' && <WalkthroughImpact branches={branches} focus={impactFocus} onBranch={jump} />}
    {branches.length > 0 && <div style={{ marginBlock: 10 }}>
      <button type="button" style={buttonStyle} aria-expanded={findOpen} data-walk-focus="branches" onClick={() => setFindOpen(!findOpen)}>
        {findOpen ? '收起分支目录' : '分支目录'}（{branches.length}）</button>
      {findOpen && <div style={{ paddingBlock: 8 }}>
        <div style={rowStyle}><input aria-label="搜索流程分支" value={search} placeholder="搜索模块或分支" style={buttonStyle}
          onChange={e => { setSearch(e.target.value); setLimit(50); }} />
          {!!changed.length && <label><input type="checkbox" checked={showAll} onChange={e => { setShowAll(e.target.checked); setLimit(50); }} /> 含保留分支</label>}</div>
        <div style={{ ...rowStyle, marginTop: 6 }}>{matches.slice(0, limit).map(b => <button key={b.key} type="button" style={buttonStyle} onClick={() => jump(b)}>{branchName(b)} · {b.label}</button>)}</div>
        {!matches.length && <span role="status">没有匹配的分支。</span>}
        {matches.length > limit && <button type="button" style={buttonStyle} onClick={() => setLimit(limit + 50)}>更多分支</button>}
      </div>}
    </div>}
    {grouping.groups.length > 0 && <WalkthroughGroupEditor grouping={grouping} save={save} ready={ready} error={error}
      renderSuggestions={(draft, replaceDraft) => <FlowGroupSuggestions contextKey={JSON.stringify([sessionId, execKey, workingDir])}
        report={report} members={grouping.members} draft={draft} replaceDraft={replaceDraft} onAppend={append} />} />}
  </>;
};
