import React, { useMemo, useState } from 'react';
import { affected, methodLabel, reachable, sides, type Entry, type Graph, type Side } from '../../utils/javaReview';
import { businessIndex, causeSummary, impactedModules, outOfScope, sharedResources, signaturePair, spine, trigger, type Glossary } from '../../utils/javaReviewBusiness';
import { accent, Button, featureName, heading, layer, line, link, muted, row, section, sideName, stateName, tone } from './ui';

interface Props {
  glossary?: Glossary; graph: Graph; mode: Side | 'both'; focus?: Entry; entries: Entry[];
  all: Entry[]; choose: (entry: Entry, id: string) => void; inspect: (id: string, entry?: Entry) => void;
}
const views = ['业务主线', '功能清单', '技术边界'];
const categories = { http: 'HTTP 接口', job: '调度', other: '其他入口' };
const text = (list: string[]) => list.slice(0, 3).join('、') + (list.length > 3 ? ' 等 ' + list.length + ' 项' : '');

interface ManualProps {
  id: string; model: ReturnType<typeof businessIndex>; inspect: Props['inspect'];
}

// 人工指定只决定从哪里开始阅读。分支与调用方严格取自本侧已解析的调用点。
const ManualBranches: React.FC<ManualProps & { trail: string[] }> = ({ id, model, inspect, trail }) => {
  const [open, setOpen] = useState(false), [limit, more] = useState(24);
  const calls = model.index.methods.get(id)?.calls || [];
  if (trail.includes(id)) return <small>递归回边</small>;
  if (!calls.length) return null;
  return <div style={{ borderLeft: line, paddingLeft: 12 }}>
    <Button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}调用分支 · {calls.length} 处</Button>
    {open && calls.slice(0, limit).map((call, i) => <div key={i}>
      <div style={row}><small style={{ color: muted }}>L{call.line} {call.context}</small>→
        <button style={link} title={call.target} onClick={() => inspect(call.target)}>{methodLabel(call.target)}</button>
        {model.index.methods.get(call.target)?.unknowns?.length ? <small>有解析缺口</small> : null}
      </div>
      <ManualBranches id={call.target} model={model} inspect={inspect} trail={[...trail, id]}/>
    </div>)}
    {open && calls.length > limit && <Button onClick={() => more(n => n + 24)}>更多分支 · 剩余 {calls.length - limit} 处</Button>}
  </div>;
};

const ManualEvidence: React.FC<ManualProps & { side: Side }> = ({ id, model, inspect, side }) => {
  const [limit, more] = useState(24);
  const method = model.index.methods.get(id);
  const callers = model.index.callers.get(id) || [];
  const steps = useMemo(() => spine(model, { id, before: [], after: [] }, side, true), [id, model, side]);
  if (!method) return <div>{sideName[side]} · 未找到对应方法，无法还原路径</div>;
  return <section aria-label={sideName[side] + '人工入口证据'} style={{ borderTop: line, paddingBlock: 8 }}>
    <div style={row}><strong>{sideName[side]} · 一条静态路径</strong>
      <button style={link} onClick={() => inspect(id)}>查看方法逻辑 · {method.file} L{method.line}</button>
      {!!method.unknowns?.length && <small>有 {method.unknowns.length} 项待核实</small>}
    </div>
    <div style={{ ...row, marginBottom: 6 }}>
      {steps.map((step, i) => <React.Fragment key={i}>
        {!!i && <small>→ {step.condition}</small>}
        <button style={{ ...link, padding: '3px 7px', background: tone }} title={step.ids.join('\n')}
          onClick={() => inspect(step.ids[0])}>{step.label}{step.recursive && ' ↻'}
          {!!step.effects.length && ' · ' + text(step.effects.map(featureName))}</button>
      </React.Fragment>)}
    </div>
    <ManualBranches id={id} model={model} inspect={inspect} trail={[]}/>
    <details style={{ marginTop: 5 }}>
      <summary style={{ cursor: 'pointer' }}>直接调用方 {new Set(callers.map(c => c.id)).size} 个 · {callers.length} 处调用</summary>
      {!callers.length && <small>未发现已解析的调用点，框架或外部触发仍需核实。</small>}
      {callers.slice(0, limit).map((call, i) => <div key={i} style={row}>
        <button style={link} onClick={() => inspect(call.id)}>{call.id}</button>
        <small>调用位置 · {model.index.methods.get(call.id)?.file} L{call.line}</small>
      </div>)}
      {callers.length > limit && <Button onClick={() => more(n => n + 24)}>更多调用方 · 剩余 {callers.length - limit} 处调用</Button>}
    </details>
  </section>;
};

export const Business: React.FC<Props> = ({ glossary, graph, mode, focus, entries, all, choose, inspect }) => {
  const [tab, set] = useState(0), [limit, setLimit] = useState(30);
  const [manualId, setManualId] = useState('');
  const data = glossary?.data;
  const models = useMemo(() => ({ base: businessIndex(graph.base, data), head: businessIndex(graph.head, data) }), [graph, data]);
  const causes = useMemo(() => causeSummary(entries), [entries]);
  const modules = useMemo(() => impactedModules(entries, data), [entries, data]);
  const extras = outOfScope(all, data);
  const signatures = mode === 'both' && focus && signaturePair(focus, entries, graph);
  const branches = focus ? sides.filter(side => mode === 'both' || side === mode).map(side => {
    const root = signatures ? signatures[side] : focus;
    return { side, root, steps: spine(models[side], root, side) };
  }) : [];
  const role = (id: string) => data?.roles.filter(r => r.entry === id).map(r => r.name).join(' / ');
  const visible = sides.filter(s => mode === 'both' || mode === s);
  const boundaries = useMemo(() => visible.map(side => {
    const index = graph[side], seen = new Set(entries.filter(e => index.methods.get(e.id)?.entry).map(e => e.id));
    // 迭代新增元素，单侧每个方法最多处理一次。未被调用的 DAO 不算当前范围的资源。
    for (const mid of seen) for (const call of index.methods.get(mid)?.calls || []) seen.add(call.target);
    return { side, channels: sharedResources(entries, side), points: [...seen].flatMap(mid => {
      const method = index.methods.get(mid);
      if (!method) return [];
      const points = method.features.filter(f => ['READ', 'WRITE', 'EXTERNAL', 'QUEUE', 'CONCURRENT'].includes(f.kind))
        .map(f => ({ mid, note: featureName(f.kind + ':' + f.value) + ' · L' + f.line }));
      if (method.unknowns?.length) points.push({ mid, note: '待核实 · ' + method.unknowns[0] });
      return points;
    }) };
  }), [graph, entries, mode]);
  const annotated = [...new Set([...(data?.primary || []), ...(data?.roles.map(r => r.entry) || [])])];
  const manual = annotated.filter(id => !all.some(e => e.id === id));
  const descriptions = (entry: Entry, side: Side) => {
    const reads = side === 'head' ? entry.readsAfter : entry.readsBefore;
    const writes = side === 'head' ? entry.writesAfter : entry.writesBefore;
    return [reads.length && '读 ' + text(reads), writes.length && '写 ' + text(writes)].filter(Boolean).join(' · ')
      || (entry.coverageUnknown ? '证据不全' : '未发现读写');
  };
  return <div style={{ ...section, paddingBlock: 9 }}>
    <div style={{ ...row, gap: 12 }}>{views.map((name, i) => <button key={name} style={{ ...link, fontWeight: i === tab ? 700 : 400,
      color: i === tab ? accent : muted, borderBottom: i === tab ? '2px solid ' + accent : '2px solid transparent', borderRadius: 0 }}
      aria-pressed={tab === i} onClick={() => set(i)}>{name}</button>)}
      <small style={{ color: muted }}>{data ? (glossary?.source === 'manual' ? '人工校准' : '固定基线') + ' · ' + data.pending.length + ' 项待确认' : '按静态证据归纳'}
        {glossary?.drift.length ? ' · 锚点漂移 ' + glossary.drift.length : ''}</small>
    </div>
    {data?.intent && <div style={{ marginBlock: 6 }}>预期 · {data.intent}</div>}
    {!!extras.length && mode === 'both' && <details><summary>核心范围外还有 {extras.length} 个受影响入口</summary>
      {extras.map(e => <div key={e.id}><button style={link} onClick={() => inspect(e.id, e)}>{e.label} · {methodLabel(e.id)}</button></div>)}</details>}
    {!tab && focus && <>
      {!!modules.length && mode === 'both' && <div style={row}>
        <small style={{ color: muted }}>含变化方法的模块</small>
        {modules.map(m => <button style={link} key={m.name}
          title={m.methods.join('\n')} onClick={() => choose(m.roots[0], m.methods[0])}>
          {m.name} · {m.methods.length} 个方法 / {m.roots.length} 个入口
        </button>)}
      </div>}
      <div style={{ ...row, marginBlock: 6 }}>
        <strong>{role(focus.id) || focus.label}</strong>
        {mode === 'both' && !!causes.length && <span style={{ color: muted }}>{causes.length} 个关联变化方法 · {entries.filter(affected).length} 个受影响入口</span>}
        {focus.coverageUnknown && <small>静态路径有缺口</small>}
      </div>
      {signatures && <div style={{ ...row, background: tone, padding: 6 }}>
        <span>同一路由出现不同签名，请核实是否替换</span>
        {sides.map(side => {
          const e = signatures[side], m = graph[side].methods.get(e.id)!;
          return <button key={side} style={{ ...link, overflowWrap: 'anywhere' }} title={e.id}
            onClick={() => inspect(e.id, e)}>{sideName[side]} · {e.id.split('#').pop()} · L{m.line}</button>;
        })}
      </div>}
      {branches.map(({ side, root, steps }) => {
        const calls = root.changes.includes(root.id) ? graph[side].methods.get(root.id)?.calls || [] : [];
        return <div key={side} style={{ ...row, marginBlock: 4, gap: 6 }}>
          <small style={{ color: muted }}>{sideName[side]}{signatures && '候选'}</small>
          {!steps.length && '未识别到该入口'}
          {steps.map((step, i) => <React.Fragment key={i}>
            {!!i && <span style={{ color: muted }} title={step.condition}>→</span>}
            <button style={{ ...link, background: root.changes.some(id => step.ids.includes(id)) && mode === 'both' ? tone : layer,
              padding: '3px 7px', maxWidth: '100%' }} title={[step.condition, ...step.ids].filter(Boolean).join('\n')}
              onClick={() => choose(root, step.ids[0])}>{step.label}{step.recursive && ' ↻ ' + step.ids.length}
              {!!step.effects.length && ' · ' + text(step.effects.map(featureName))}</button>
          </React.Fragment>)}
          {calls.length > 1 && <div style={{ ...row, color: muted, fontSize: 12, width: '100%', paddingLeft: 30 }}>
            入口内的调用点
            {calls.slice(0, 4).map((c, i) => <button key={i} style={link} title={c.target} onClick={() => inspect(c.target, root)}>
              {methodLabel(c.target)} · L{c.line}</button>)}
            {calls.length > 4 && <button style={link} onClick={() => inspect(root.id, root)}>查看全部 {calls.length} 处</button>}
          </div>}
          {steps.some(v => v.details.length) && <div style={{ ...row, width: '100%', fontSize: 12, paddingLeft: 30 }}>
            <span style={{ color: muted }}>沿此分支</span>
            {steps.flatMap(v => v.details).slice(0, 8).map((p, i) => <React.Fragment key={i}>
              {i > 0 && '→'}<button style={{ ...link, padding: 0 }} title={p.id + ' · L' + p.line}
                onClick={() => inspect(p.id, root)}>{p.label}</button>
              {p.alternative && <small style={{ color: muted }}>（{p.alternative}）</small>}
            </React.Fragment>)}
            {steps.flatMap(v => v.details).length > 8 && '…'}</div>}
        </div>;
      })}
      {data?.boundaries.filter(b => b.entry === focus.id).map((b, i) => <div key={i}>约定 · {b.note}</div>)}
      <details><summary style={{ cursor: 'pointer', color: muted, fontSize: 12 }}>主线只展示一条证据路径，查看分支条件、模块成员与其他受影响入口</summary>
        {branches.map(({ side, root, steps }) => <div key={side}>{sideName[side]} · {descriptions(root, side)}
          {steps.map((step, i) => <div key={i}>
            {step.condition && <span>{step.condition} → </span>}
            {step.ids.map(id => <button style={{ ...link, marginRight: 10 }} key={id} onClick={() => inspect(id, root)}>{id}</button>)}</div>)}</div>)}
        {mode === 'both' && causes.slice(0, limit).map(([id, roots]) => <div key={id} style={row}>
          <b>{methodLabel(id)}</b>{roots.length} 个入口
          {roots.slice(0, limit).map(e => <button key={e.id} style={link} onClick={() => choose(e, id)}>{e.label}</button>)}</div>)}
        {(causes.length > limit || causes[0]?.[1].length > limit) && <Button onClick={() => setLimit(n => n + 30)}>更多关联</Button>}
      </details>
    </>}
    {tab === 1 && <>
      <div style={{ ...heading, marginTop: 10 }}>人工补充 {manual.length} 个入口 · 静态识别 {entries.length} 个入口</div>
      {!!manual.length && <p style={{ color: muted }}>人工入口的触发关系未经验证。以下路径仅用于阅读现有调用，不计入静态入口统计，不改变规则或审批。</p>}
      {manual.map(id => <div key={id} style={{ borderTop: line, overflowWrap: 'anywhere' }}>
        <button style={link} aria-expanded={manualId === id} onClick={() => setManualId(manualId === id ? '' : id)}>
          {manualId === id ? '收起' : '展开'}人工入口 · {role(id) && role(id) + ' · '}{id}
        </button>
        {manualId === id && <div style={{ padding: 10, background: layer }}>
          {data?.boundaries.filter(b => b.entry === id).map((b, i) => <div key={i}>人工约定 · {b.note}</div>)}
          {visible.map(side => <ManualEvidence key={side} id={id} model={models[side]} side={side} inspect={inspect}/>)}
        </div>}
      </div>)}
      {entries.slice(0, limit).map(e => <div key={e.id} style={{ ...row, borderTop: line, paddingBlock: 5 }}>
        <button style={link} onClick={() => choose(e, e.id)}>{role(e.id) || categories[trigger(e.label)]} · {e.label}</button>
        {data?.primary.includes(e.id) && <b>核心</b>}
        {mode === 'both' && <b>{stateName[e.status]}</b>}
        {visible.map(side => <small key={side}>{sideName[side]} · {graph[side].methods.get(e.id)?.entry ? descriptions(e, side) : '无入口'}</small>)}
        {e.coverageUnknown && <small>有缺口</small>}
      </div>)}
      {entries.length > limit && <Button onClick={() => setLimit(n => n + 30)}>更多功能</Button>}
      {data?.modules.map(m => <details key={m.name}><summary>{m.name} · {m.members.length} 个方法</summary>
        {m.members.map(id => <div key={id}><button style={link} onClick={() => inspect(id)}>{id}</button></div>)}</details>)}
      {data?.exclusions.map(e => <div key={e.id}>背景 · {e.id} · {e.reason}</div>)}
    </>}
    {tab === 2 && boundaries.map(({ side, points, channels }) => <div key={side} style={{ marginTop: 8 }}>
      <div style={heading}>{sideName[side]} · 当前范围内所有入口可达的边界与缺口 {points.length} 项</div>
      {!!channels.length && <details><summary>可能通过存储衔接 · {channels.length} 个资源</summary>
        <p>这里只确认不同入口可达同一表。读写顺序、状态条件和任务间传递需要人工核对，不计入直接调用。</p>
        {channels.slice(0, limit).map(([table, pair]) => <div key={table} style={{ ...section, background: layer }}>
          <strong>{table}</strong>
          {(['write', 'read'] as const).map(kind => <div key={kind} style={row}>
            <span>{kind === 'write' ? '可写' : '可读'} · {pair[kind].length}</span>
            {pair[kind].slice(0, limit).map(e => <button key={e.id} style={link} onClick={() => inspect(e.id, e)}>
              {role(e.id) || e.label} {data?.boundaries.find(b => b.entry === e.id)?.note}</button>)}
          </div>)}
        </div>)}
        {(channels.length > limit || channels.some(([, p]) => p.read.length > limit || p.write.length > limit)) &&
          <Button onClick={() => setLimit(n => n + 30)}>更多读写关系</Button>}</details>}
      {points.slice(0, limit).map(({ mid, note }, i) => <div key={i}>
        <button style={link} onClick={() => inspect(mid, focus && reachable(graph[side], focus.id).has(mid) ? focus : undefined)}>{methodLabel(mid)} · {note}</button></div>)}
      {points.length > limit && <Button onClick={() => setLimit(n => n + 30)}>更多边界</Button>}
    </div>)}
  </div>;
};
