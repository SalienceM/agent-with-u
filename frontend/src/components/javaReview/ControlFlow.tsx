import React, { useMemo, useState } from 'react';
import type { Method, Side } from '../../utils/javaReview';
import { Button, Code, accent, column, featureName, heading, layer, line, link, muted, row, sideName, stepName, tone } from './ui';

interface Props {
  method: Method; side: Side; methods?: ReadonlyMap<string, Method>;
  select: (id: string, side: Side, line: number, file?: string) => void;
}

type Edge = NonNullable<Method['flow']>[number];

const Trace: React.FC<Props> = ({ method, side, methods, select }) => {
  const [trail, setTrail] = useState<Edge[]>([]);
  const outgoing = useMemo(() => {
    const nodes = new Map<number, Edge[]>();
    for (const edge of method.flow || []) {
      const list = nodes.get(edge.from) || [];
      list.push(edge);
      nodes.set(edge.from, list);
    }
    return nodes;
  }, [method]);
  if (!outgoing.has(-1)) return <p style={{ color: muted }}>未采集控制流，无法从行号推断执行方向。</p>;
  const first = outgoing.get(-1)![0];
  const at = trail.length ? trail[trail.length - 1].to : first.to;
  const step = method.steps[at];
  const label = (id: number) => {
    const node = method.steps[id];
    return id === -2 ? '结束' : !node ? '分析边界' : (id + 1) + ' · ' + (stepName[node.kind] || featureName(node.kind)) + ' ' + node.label;
  };
  const next = outgoing.get(at) || [];
  const from = Math.max(0, trail.length - 5);
  const target = step?.target ? methods?.get(step.target) : undefined;
  const effects = target?.features.filter(f => f.kind === 'READ' || f.kind === 'WRITE') || [];
  const evidence = method.features.filter(f => step && !f.file && f.line === step.line && ['READ','WRITE'].includes(f.kind));
  return <div role="group" aria-label={sideName[side] + '分支走读 · ' + method.id}
    style={{ ...column, gap: 7, padding: 10, border: line, borderRadius: 8, background: layer }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <strong>{sideName[side]} · 沿分支走读</strong>
      <div style={row}>
        <Button disabled={!trail.length} onClick={() => setTrail(t => t.slice(0, -1))}>上一步</Button>
        <Button disabled={!trail.length} onClick={() => setTrail([])}>回到起点</Button>
      </div>
    </div>
    {!!trail.length && <div style={{ ...row, color: muted, fontSize: 12 }}>
      {from > 0 && '…'}
      {trail.slice(from).map((e, i) => <button key={i} style={link} title={label(e.from)}
        onClick={() => setTrail(t => t.slice(0, from + i))}>{e.from + 1} · {e.kind} →</button>)}
    </div>}
    <div aria-live="polite" style={{ ...column, gap: 4, padding: 9, borderLeft: '3px solid ' + accent, background: tone }}>
      <Code>{label(at)}</Code>
      {step && <div style={row}>
        <button style={link} onClick={() => select(method.id, side, step.line)}>查看{sideName[side]}第 {step.line} 行</button>
        {step.context && <Code>{step.context}</Code>}
      </div>}
      {evidence.map((f, i) => <span key={i}>同行证据 · {featureName(f.kind)} {f.value}</span>)}
      {target && <div style={column}>
        <Code>{target.id}</Code>
        {effects.map((f, i) => <button key={i} style={link} onClick={() => select(target.id, side, f.line, f.file || target.file)}>
          {sideName[side]} · {featureName(f.kind)} {f.value} · 查看声明 {f.file || target.file} 第 {f.line} 行
        </button>)}
        {!!target.unknowns?.length && <small>被调方法存在解析缺口，请核实实现。</small>}
      </div>}
      {at === -3 && <span>此处缺少可验证的后续路径，请核实源码。</span>}
    </div>
    {next.length > 0 && <div style={{ ...heading, marginBottom: 0 }}>选择下一步</div>}
    {next.map((edge, i) => <button key={i} style={{ ...link, textAlign: 'left' }}
      onClick={() => setTrail(t => [...t.slice(-199), edge])}>
      <strong>{edge.kind} → </strong><Code>{label(edge.to)}</Code>
    </button>)}
    <small style={{ color: muted }}>按静态控制流探索，保留最近 200 步。异常分派、回调时机和条件的实际取值需另行核实。</small>
  </div>;
};

export const ControlFlow: React.FC<Props> = props =>
  <Trace key={[props.side, props.method.id, props.method.bodyHash].join('/')} {...props} />;
