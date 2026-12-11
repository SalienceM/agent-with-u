import React, { useMemo, useState } from 'react';
import type { FlowBranch } from './WalkthroughFlowGraph';

type Side = 'base' | 'head';
type Direction = 'up' | 'down';
interface Step { previous: string; branch: FlowBranch; depth: number; candidate: boolean }
interface PathResult { steps: Map<string, Step>; destinations: string[]; limited: boolean }

// 先按真实成员标识求可达，再把结果投影成业务名。共享展示分组不能创造调用边。
function tracePaths(branches: FlowBranch[], focus: FlowBranch, side: Side, direction: Direction): PathResult {
  const starts = new Set<string>(), adjacent = new Map<string, Map<string, FlowBranch>>();
  for (const branch of branches) {
    for (const delta of branch.sites) {
      const site = delta[side];
      if (!site) continue;
      const from = site.flowMethodId ?? site.methodId, to = site.targetId;
      if (branch.key === focus.key && delta.status !== 'unchanged') starts.add(direction === 'up' ? from : to);
      const origin = direction === 'up' ? to : from, next = direction === 'up' ? from : to;
      if (!adjacent.has(origin)) adjacent.set(origin, new Map());
      adjacent.get(origin)!.set(next, branch);
    }
  }
  const queue = [...starts], seen = new Set(queue), steps = new Map<string, Step>();
  const destinations: string[] = [], modules = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    for (const [next, branch] of adjacent.get(queue[i]) ?? []) {
      if (seen.has(next) || branch.key === focus.key) continue;
      if (steps.size === 1000) return { steps, destinations, limited: true };
      const prior = steps.get(queue[i]);
      seen.add(next); queue.push(next);
      steps.set(next, { previous: queue[i], branch, depth: (prior?.depth ?? 0) + 1,
        candidate: branch.candidate || !!prior?.candidate });
      const group = direction === 'up' ? branch.from : branch.to;
      if (modules.has(group.id) || group.id === focus.from.id || group.id === focus.to.id ||
          group.memberIds.every(member => member.startsWith('return:'))) continue;
      modules.add(group.id); destinations.push(next);
    }
  }
  return { steps, destinations, limited: false };
}

function EvidencePaths({ result, direction, onBranch }: { result: PathResult; direction: Direction; onBranch: (b: FlowBranch) => void }) {
  const [limit, setLimit] = useState(5);
  const [openId, setOpenId] = useState(''), [pathLimit, setPathLimit] = useState(40);
  const title = direction === 'up' ? '可到达该分支的上游' : '该分支可通往的下游';
  return <section aria-label={title} style={{ marginBlock: 6 }}><strong>{title}（{result.destinations.length}）</strong>
    {!result.destinations.length && <div>在这个版本已收录的关系中未找到其他模块。</div>}
    {result.destinations.slice(0, limit).map(id => {
      const last = result.steps.get(id)!;
      const endpoint = direction === 'up' ? last.branch.from : last.branch.to;
      const path: FlowBranch[] = [], expanded = openId === id;
      if (expanded) {
        for (let step = result.steps.get(id); step; step = result.steps.get(step.previous)) path.push(step.branch);
        if (direction === 'down') path.reverse();
      }
      return <div key={id} style={{ marginBlock: 4 }}>
        <button type="button" style={pathButton} aria-expanded={expanded} onClick={() => {
          setOpenId(expanded ? '' : id); setPathLimit(40);
        }}>{endpoint.label} · {last.depth} 段关系{last.candidate ? ' · 含待核实关系' : ''}</button>
        {expanded && <ol style={{ paddingInlineStart: 25, marginBlock: 4 }}>{path.slice(0, pathLimit).map((branch, index) =>
          <li key={index}><button type="button" style={pathButton} onClick={() => onBranch(branch)}>
            {branch.from.label} → {branch.to.label}</button></li>)}</ol>}
        {expanded && path.length > pathLimit && <button type="button" style={pathButton} onClick={() => setPathLimit(pathLimit + 40)}>展开后续路径段</button>}
      </div>;
    })}
    {limit < result.destinations.length && <button type="button" style={pathButton} onClick={() => setLimit(limit + 10)}>更多路径</button>}
    {result.limited && <div>已达到追溯上限，仅列出部分路径。</div>}
  </section>;
}
const pathButton: React.CSSProperties = { color: 'var(--theme-accent)', background: 'transparent', border: 0,
  padding: '3px 0', font: 'inherit', textAlign: 'left', cursor: 'pointer', overflowWrap: 'anywhere' };
interface Props { branches: FlowBranch[]; focus: FlowBranch; onBranch: (branch: FlowBranch) => void }
const ImpactPaths: React.FC<Props> = ({ branches, focus, onBranch }) => {
  const sides = (['base', 'head'] as const).filter(side => focus.sites.some(s => s.status !== 'unchanged' && s[side]));
  const [choice, setChoice] = useState<Side>('head');
  const side = sides.includes(choice) ? choice : sides[0];
  const paths = useMemo(() => ({ up: tracePaths(branches, focus, side, 'up'), down: tracePaths(branches, focus, side, 'down') }),
    [branches, focus, side]);
  return <div style={{ paddingInlineStart: 12 }}>
    <div style={{ marginBlock: 6 }}>{focus.from.label} → {focus.to.label} · {sides.length === 1 ? (side === 'base' ? '基准版本' : '目标版本') :
      <select aria-label="影响路径版本" value={side} onChange={e => setChoice(e.target.value as Side)}>
        <option value="head">目标版本</option><option value="base">基准版本</option></select>}</div>
    <div style={{ color: 'var(--theme-text-muted)' }}>每个模块列出一条静态可达路径。实际执行条件和业务影响仍需核对。</div>
    <EvidencePaths key={side + 'up'} result={paths.up} direction="up" onBranch={onBranch} />
    <EvidencePaths key={side + 'down'} result={paths.down} direction="down" onBranch={onBranch} />
  </div>;
};

export const WalkthroughImpact: React.FC<Props> = props => {
  const [open, setOpen] = useState(false);
  return <details style={{ marginBlock: 10 }} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary style={{ cursor: 'pointer' }}>可能受影响的上下游</summary>
    {open && <ImpactPaths key={props.focus.key} {...props} />}
  </details>;
};
