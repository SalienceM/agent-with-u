import React, { useEffect, useRef, useState } from 'react';
import { shortRef, type JavaReviewClient, type Review, type Side } from '../../utils/javaReview';
import { outOfScope, type Calibration, type Glossary } from '../../utils/javaReviewBusiness';
import { uuid } from '../../utils/uuid';
import { accent, Button, Code, column, field, green, layer, line, link, muted, paper, red, row, section, tone } from './ui';

interface Props {
  review: Review; client: JavaReviewClient; narrow: boolean; close: () => void; refresh: () => void;
  select?: (id: string, side: Side, line: number) => void;
}
interface Pointer { version: string; generation: number; branch: string }
interface Target { status: 'BLOCK' | 'UNKNOWN'; rule: string; entry: string; resource: string }
interface RecordInfo { author: string; stamp: number; reason?: string; kind?: 'approve' | 'changes' | 'comment' }
interface Hit { method: string; line: number; taken?: 'true' | 'false' }
interface Case {
  name: string; result: 'passed' | 'failed' | 'skipped'; lines: Hit[]; branches: Hit[];
  traces: { runId: string; path: string[] }[]; assertions: { name: string; passed: boolean }[];
}
interface Status extends Glossary {
  active: Pointer; pinned: Pointer; fixedData: Calibration | null; current: boolean; publisher: boolean;
  latest: boolean; catalogCurrent: boolean; liveHead?: 'stale' | 'matched' | 'unverified';
  evidenceDigest: string; approvalDigest: string; policyDigest: string; overlayId: string;
  driftCount: number; missing: string[]; publishable: boolean;
  blocking: Target[]; blockingCount: number; exceptions: { author: string; target: Target; expires: number; reason: string }[];
  tests: { state?: 'matched' | 'unverified' | 'stale'; cases?: Case[]; binding?: { buildId: string } };
  suggestions: { entry: string; label: string; checks: string[]; target: string[] }[];
  testCounts: Record<'lines' | 'branches' | 'traces' | 'assertions' | 'executed' | 'failed', number>;
  decision: Partial<RecordInfo>; decisionStale: boolean;
  versions: (RecordInfo & { version: string; commit: string; report: string })[];
  history: (RecordInfo & { seq: number; op: string })[]; more: boolean; inspection?: object;
}
type Write = (op: string, payload: object) => void;
interface SectionProps { state: Status; busy: boolean; submit: Write; review: Review; locate: (id: string, line?: number) => React.ReactNode }
const sections = { decision: '走查意见', tests: '测试证据', baseline: '基线与历史' };
const verbs: Record<string, string> = {
  save: '保存校准', tests: '导入测试证据', decision: '记录意见', exception: '批准例外', publish: '发布基线', rollback: '切换基线',
};
const kinds = { approve: '批准', changes: '要求修改', comment: '评论' };
const stamp = (seconds: number) => new Date(seconds * 1000).toLocaleString('zh-CN');
const pointer = (pin: Pointer) => (pin.version ? shortRef(pin.version) : '未发布') + ' · 第 ' + pin.generation + ' 次更新';
const blockStyle: React.CSSProperties = { ...column, ...section, gap: 10, flexShrink: 0 };
const targetName = (target: Target) => [target.rule, target.entry, target.resource].filter(Boolean).join(' · ');
const Json: React.FC<{ value: unknown }> = ({ value }) =>
  <pre style={{ margin: 0, padding: 10, fontSize: 12, background: layer, whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere', maxHeight: '36vh', overflow: 'auto' }}>{JSON.stringify(value, null, 2)}</pre>;

const Decision: React.FC<SectionProps> = ({ state, busy, submit, review, locate }) => {
  const [reason, setReason] = useState(''), [expiry, setExpiry] = useState('');
  const [target, setTarget] = useState<Target>();
  const previous = state.decision;
  const time = Math.floor(new Date(expiry).getTime() / 1000);
  const outside = outOfScope(review.entries, state.data);
  return <>
    <section style={blockStyle}>
      <strong>{previous.kind ? '上次意见 · ' + kinds[previous.kind] : '还没有走查意见'}</strong>
      {previous.kind && <div style={{ whiteSpace: 'pre-wrap' }}>
        <div style={{ color: state.decisionStale ? red : muted }}>
          {previous.author} · {stamp(previous.stamp!)} · {state.decisionStale ? '已过期，需重新评审' : '仅对应这份走查证据'}
        </div>{previous.reason}
      </div>}
      <div>变更意图 · {state.data?.intent || '未提供，可在校准中补充'}</div>
      {!!outside.length && <details><summary>所选主入口之外，另有 {outside.length} 个入口受影响，请核对预期</summary>
        {outside.map(entry => <div key={entry.id}>{entry.label} · {locate(entry.id)}</div>)}
      </details>}
      <details><summary>本次规则范围</summary>
        <div>R01 限制新增写入 · {review.policy?.readOnlyEntries?.join('、') || '未配置'}</div>
        <div>R02 限制新增直连 · {review.policy?.serviceOnlyEntries?.join('、') || '未配置'}</div>
        <div>适用 DAO 方法 · {review.policy?.daoMethods?.join('、') || '未配置'}</div>
      </details>
      {!!state.blockingCount && <div style={{ color: red }}>有 {state.blockingCount} 项阻断或待核实，暂不可批准。</div>}
      {state.blocking.map((v, i) => <div style={row} key={i}>
        <b>{v.status === 'BLOCK' ? '阻断' : '待核实'} · {v.rule}</b>{locate(v.entry)}{v.resource && <Code>{v.resource}</Code>}
        {v.status === 'BLOCK' && v.resource && state.publisher && state.current &&
          <Button onClick={() => setTarget(v)} aria-pressed={target === v}>指定例外</Button>}
      </div>)}
      {state.blockingCount > state.blocking.length && <div>这里只显示前 {state.blocking.length} 项。</div>}
      {state.exceptions.map((v, i) => <div key={i}>例外 · {targetName(v.target)} · {v.author} 批准至 {stamp(v.expires)} · {v.reason}</div>)}
    </section>
    <section style={blockStyle}>
      {target && <div style={row}><b>仅放行 {targetName(target)}</b>
        <label>到期时间 <input style={field} type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)}/></label>
        <Button onClick={() => setTarget(undefined)}>取消例外</Button>
      </div>}
      <textarea aria-label={target ? '例外原因' : '走查意见正文'} rows={4} maxLength={target ? 1000 : 2000}
        style={{ ...field, width: '100%', resize: 'vertical' }} placeholder={target ? '说明例外原因和适用范围' : '记录判断依据、要回归的入口或修改建议'}
        value={reason} onChange={e => setReason(e.target.value)} />
      <div style={row}>
        {target ? <Button disabled={busy || !reason.trim() || reason.length > 1000 || !(time > Date.now() / 1000)}
          onClick={() => submit('exception', { reason, expires: time, target })}>确认限时例外</Button>
          : (['comment', 'changes', 'approve'] as const).map(kind =>
            <Button key={kind} disabled={busy || !reason.trim() || kind === 'approve' && (!state.current || !!state.blockingCount)}
              onClick={() => submit('decision', { reason, kind, approvalDigest: state.approvalDigest })}>{kinds[kind]}</Button>)}
      </div>
      <div style={{ color: muted }}>意见只保存在当前会话。批准时会重新核对当前提交，工作区还会检查磁盘内容。此操作不会合并代码。</div>
    </section>
  </>;
};

const Tests: React.FC<SectionProps> = ({ state, busy, submit, review, locate }) => {
  const [input, setInput] = useState(''), [error, setError] = useState('');
  const { tests, testCounts, suggestions } = state;
  const labels = { matched: '已匹配到本次版本 · 人工提供', stale: '报告已过期', unverified: '缺少构建关联，无法验证' };
  const outcomes = { passed: '通过', failed: '失败', skipped: '跳过' };
  const template = { reviewId: review.reviewId, headCommit: review.head.commit, headId: review.head.id,
    buildId: '', cases: [{ name: '', result: '', lines: [], branches: [], traces: [], assertions: [] }] };
  return <>
    <section style={blockStyle}>
      <b>{tests.state ? labels[tests.state] : '未导入测试报告，覆盖情况未知'}</b>
      {tests.state === 'matched' && <>
        <div>构建 {tests.binding?.buildId} · 执行 {testCounts.executed} 项 · 失败 {testCounts.failed} 项</div>
        <div>行记录 {testCounts.lines} · 分支记录 {testCounts.branches} · 单次轨迹 {testCounts.traces || '未知'} · 断言 {testCounts.assertions || '未知'}</div>
        {tests.cases?.map((c, index) => <details key={index}>
          <summary>{outcomes[c.result]} · {c.name}</summary>
          {c.lines.map((v, i) => <div key={i}>命中行 {locate(v.method, v.line)}</div>)}
          {c.branches.map((v, i) => <div key={i}>分支 {locate(v.method, v.line)} → {v.taken}</div>)}
          {c.traces.map(t => <div key={t.runId}>轨迹 {t.runId} · <Code>{t.path.join(' → ')}</Code></div>)}
          {c.assertions.map((v, i) => <div key={i}>断言{v.passed ? '通过' : '失败'} · {v.name}</div>)}
        </details>)}
      </>}
      <span style={{ color: muted }}>仅展示人工导入的记录，未向 CI 验证来源。行和分支命中不能证明单次经过整条调用链。</span>
      <details><summary>建议回归的入口 · 最多显示 64 个</summary>
        {suggestions.map(v => <div key={v.entry} style={{ marginTop: 8 }}><b>{v.label}</b> · {v.checks.join('，')}
          <div>{v.target.map((id, i) => <React.Fragment key={i}>{i ? ' → ' : ''}{locate(id)}</React.Fragment>)}</div></div>)}
        {!suggestions.length && <div>没有识别到新增或变化的入口</div>}
      </details>
    </section>
    <section style={blockStyle}>
      <b>导入同一构建的测试证据</b>
      <span>提交新清单后，旧清单保留在历史中。证据发生变化时原批准失效。请核实报告中的版本与下方字段一致。</span>
      <details><summary>查看本次走查的 JSON 模板和格式</summary><Json value={template}/>
        <div>填写真实 buildId、用例名称及结果 passed、failed 或 skipped。可选记录示例</div>
        <Json value={{ lines: [{ method: '完整方法签名', line: 7 }], branches: [{ method: '完整方法签名', line: 7, taken: 'true' }],
          traces: [{ runId: '单次执行 ID', path: ['入口签名', '被调方法签名'] }], assertions: [{ name: '业务断言', passed: true }] }}/>
      </details>
      <textarea aria-label="测试证据 JSON" style={{ ...field, fontFamily: 'monospace', resize: 'vertical' }} rows={6}
        value={input} onChange={e => { setInput(e.target.value); setError(''); }} placeholder="粘贴测试报告 JSON，最多 48 KiB" />
      {error && <span role="alert" style={{ color: red }}>{error}</span>}
      <div><Button disabled={busy || !input.trim()} onClick={() => {
        try {
          const data = JSON.parse(input);
          if (new TextEncoder().encode(JSON.stringify(data)).length > 49152) throw new Error();
          submit('tests', { data });
        } catch { setError('请检查 JSON 格式和大小。'); }
      }}>导入测试证据</Button></div>
    </section>
  </>;
};

interface HistoryProps extends SectionProps { offset: number; load: (offset: number, seq?: number) => void }
const History: React.FC<HistoryProps> = ({ state, busy, submit, review, offset, load }) => {
  const [reason, setReason] = useState(''), [confirmed, setConfirmed] = useState(false);
  const [recover, setRecover] = useState('');
  return <>
    <section style={blockStyle}>
      <div>本报告固定 · <b>{pointer(state.pinned)}</b></div>
      <div>当前活动 · {state.active.branch || '未配置主干'} · {pointer(state.active)}</div>
      <div>本次校准 · {state.source === 'manual' ? '人工草稿' : state.source === 'baseline' ? '继承自固定基线' : '尚未保存'}
        {state.data && ' · ' + state.data.modules.length + ' 个业务模块 · ' + state.data.primary.length + ' 个主入口'}</div>
      {!!state.data?.pending.length && <div>仍需确认 · {state.data.pending.join('、')}</div>}
      {!!state.missing.length && <div style={{ color: red }}>待审侧无法定位 · {state.missing.join('、')}</div>}
      {!!state.driftCount && <details open><summary>基线变化 · {state.driftCount} 项</summary>
        {state.drift.map((text, i) => <div key={i}>{text}</div>)}
      </details>}
      <details><summary>核对版本与标注</summary><Json value={{ reviewId: review.reviewId, head: review.head.commit,
        policyDigest: state.policyDigest, evidenceDigest: state.evidenceDigest, catalogRevision: review.catalogRevision,
        overlayId: state.overlayId, fixed: state.fixedData, candidate: state.data }}/></details>
      {!state.publisher && <span style={{ color: muted }}>当前身份可保存本地校准。发布、回退和例外需要执行端配置主干与发布者。</span>}
      {state.publisher && !state.publishable && <div>发布需在已合入的主干选择 HEAD 重新分析，保存完整校准，并处理阻断及失效锚点。</div>}
    </section>
    <section style={blockStyle}>
      <b>已发布版本</b>
      {state.versions.map(v => <div key={v.version} style={row}><Code>{shortRef(v.version)}</Code>
        <span>提交 {shortRef(v.commit)} · {v.author} · {stamp(v.stamp)}</span>
        {v.version === state.active.version ? <b style={{ color: green }}>活动</b> : state.publisher &&
          <Button aria-pressed={recover === v.version} disabled={busy} onClick={() => setRecover(v.version)}>选择回退版本</Button>}
      </div>)}
      {!state.versions.length && <span>本页无已发布版本</span>}
      {state.publisher && (state.publishable || recover) && <>
        {recover ? <div style={row}>回退到 <Code>{recover}</Code><Button onClick={() => setRecover('')}>取消回退</Button></div>
          : !!state.driftCount && <label><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/> 已核实全部基线变化</label>}
        <textarea style={field} rows={2} maxLength={1000} aria-label="基线变更原因" placeholder="说明基线变更的原因"
          value={reason} onChange={e => setReason(e.target.value)}/>
        <div><Button disabled={busy || !reason.trim() || !recover && !!state.driftCount && !confirmed}
          onClick={() => submit(recover ? 'rollback' : 'publish',
            { expected: state.active, reason, version: recover, confirmedDrift: confirmed })}>
          {recover ? '确认回退基线' : '确认发布到 ' + state.active.branch}</Button></div>
        <span style={{ color: muted }}>只切换走查基线。已打开的报告保留原版本，新的分析才会采用切换后的基线。</span>
      </>}
    </section>
    <section style={blockStyle}>
      <b>本报告操作记录</b>
      {state.history.map(h => <div style={{ ...row, borderBottom: line }} key={h.seq}>
        <button type="button" style={link} disabled={busy} onClick={() => load(offset, h.seq)}>
          #{h.seq} {h.kind ? kinds[h.kind] : verbs[h.op]}</button>
        <span>{h.author} · {stamp(h.stamp)}</span>{h.reason}
      </div>)}
      {!state.history.length && <span>本页无操作记录</span>}
      {state.inspection && <Json value={state.inspection}/>}
      <div style={row}><Button disabled={!offset || busy} onClick={() => load(offset - 30)}>上一页</Button>
        <span>第 {offset / 30 + 1} 页</span><Button disabled={!state.more || busy} onClick={() => load(offset + 30)}>下一页</Button></div>
    </section>
  </>;
};

export const Governance: React.FC<Props> = ({ review, client, narrow, close, refresh, select }) => {
  const [page, setPage] = useState<keyof typeof sections>('decision');
  const [state, setState] = useState<Status>(), [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const serial = useRef(0);
  const send = async (op: string, payload: object, start = 0) => {
    const id = ++serial.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await client.extension<Status>('governance', review.reviewId, { op, ...payload });
      if (id !== serial.current) return;
      setState(value); setOffset(start);
      if (op !== 'get') { setNotice(verbs[op] + '已完成'); refresh(); }
    } catch (e) {
      if (id === serial.current) setError(e instanceof Error ? e.message : '未收到回执，请重新核对状态。');
    } finally { if (id === serial.current) setBusy(false); }
  };
  const load = (start = 0, seq?: number) => void send('get', { offset: start, seq }, start);
  useEffect(() => {
    setState(undefined); load();
    return () => { ++serial.current; };
  }, [review.reviewId, client]);
  const submit: Write = (op, payload) => {
    if (!state || busy) return;
    void send(op, { requestId: uuid(), revision: state.revision, evidenceDigest: state.evidenceDigest, ...payload });
  };
  const symbols = React.useMemo(() => new Map(review.head.methods.map(m => [m.id, m.line])), [review]);
  const locate = (id: string, line?: number) => {
    const start = line || symbols.get(id);
    return select && start ? <button style={link} onClick={() => select(id, 'head', start)}>
      <Code>{id} L{start}</Code></button> : <Code>{id}</Code>;
  };
  const props = state && { state, busy, review, submit, locate };
  return <div style={{ ...column, flex: 1, background: paper }} aria-label="走查结论与版本">
    <div style={{ ...section, ...row, background: layer, padding: narrow ? 8 : '9px 14px', flexShrink: 0 }}>
      <Button onClick={close}>返回走查</Button>
      {(Object.keys(sections) as (keyof typeof sections)[]).map(key =>
        <Button key={key} aria-pressed={page === key} onClick={() => setPage(key)}>{sections[key]}</Button>)}
    </div>
    <div style={{ overflow: 'auto', flex: 1 }}>
      <div style={{ maxWidth: 940, margin: '0 auto', overflowWrap: 'anywhere' }}>
        <div style={{ ...section, ...row, background: tone }}>
          <strong>待审 {shortRef(review.head.ref === 'WORKTREE' ? review.head.id : review.head.commit)}</strong>
          {state && <span>{state.latest ? '' : '已有更新的分析 · '}{state.catalogCurrent ? '' : '特征清单已更新 · '}
            {!state.current && '历史或待核实版本 · '}{state.liveHead === 'matched' ? '当前提交一致'
              : state.liveHead === 'stale' ? '当前提交或磁盘已变化' : state.liveHead === 'unverified' ? '无法验证当前提交' : '尚未核对当前提交'}</span>}
          <Button disabled={busy} onClick={() => void send('get', { verifyHead: true })}>核对最新状态</Button>
          <span role="status" style={{ color: accent }}>{busy ? '正在核对…' : notice}</span>
          {error && <span role="alert" style={{ color: red }}>{error}</span>}
        </div>
        {props && <div key={props.state.revision + ':' + props.state.active.generation}>
          <div hidden={page !== 'decision'}><Decision {...props}/></div>
          <div hidden={page !== 'tests'}><Tests {...props}/></div>
          <div hidden={page !== 'baseline'}><History {...props} offset={offset} load={load}/></div>
        </div>}
      </div>
    </div>
  </div>;
};
