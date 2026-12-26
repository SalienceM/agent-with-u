import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { methodLabel, type Entry, type JavaReviewClient, type Review, type Side } from '../../utils/javaReview';
import { uuid } from '../../utils/uuid';
import { accent, Button, column, field, ink, line, link, muted, paper, red, row, sideName, tone } from './ui';

export type OfflineQuestions = { offline: Record<Side, Record<string, Record<number, string[]>>> };
interface Props {
  client: JavaReviewClient | OfflineQuestions;
  review: Review;
  entry?: Entry;
  method: string;
  mode: Side | 'both';
  focus?: { side: Side; line: number; file?: string };
  narrow: boolean;
  close: () => void;
  select: (method: string, side: Side, line: number, file?: string) => void;
}
interface Route {
  backendId: string; label: string; type: string; model: string;
  reasoningEffort: string; serviceTier: string; inherit: boolean;
}
interface Fact { id: string; method: string; side: Side; line: number; file?: string; text: string }
interface Evidence { contextDigest: string; facts: Fact[]; limits: string[] }
interface Options extends Evidence { routes: Route[]; runs: Run[] }
interface Preview { approval: string; requestId: string; contextDigest: string; content: string; constraints: string; route: Route }
interface Claim { kind: keyof typeof kinds; text: string; refs: string[] }
interface Run extends Evidence {
  route: Route; requestId: string; createdAt: number; state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  task: 'summary' | 'baseline' | 'question'; answer?: { requestId?: string; claims: Claim[] }; reason?: string;
}
const kinds = { FACT: '事实', INFERENCE: '推断', ADVICE: '建议', UNKNOWN: '未知' };
const routeText = (r: Route) => [r.label, r.model === 'default' ? '默认模型' : r.model].filter(Boolean).join(' · ');
const scopeOf = ({ review, entry, method, mode, focus }: Props) =>
  ({ reviewId: review.reviewId, entry: entry?.id ?? '', method: method || entry?.id || '', mode, focus });
const message = (e: unknown) => e instanceof Error ? e.message : '未能读取问答记录';
const hint: React.CSSProperties = { color: muted, fontSize: 12 };

// 选择变化时卸载草稿和预览，旧请求只在原来的走查上下文中显示。
export const Assistant: React.FC<Props> = props => {
  const { focus, review, method, mode } = props;
  let selected: Props | undefined = props;
  if (focus?.file) {
    // 文件中的另一方法或 XML 映射不能沿用旧方法。
    const matches = review[focus.side].methods.filter(m => (
      m.file === focus.file && m.line <= focus.line && m.end >= focus.line
    ) || m.features.some(f => f.file === focus.file && f.line <= focus.line && (f.end ?? f.line) >= focus.line));
    const symbol = matches.find(m => m.id === method) ?? (matches.length === 1 ? matches[0] : undefined);
    selected = symbol && (mode === 'both' || mode === focus.side) ? { ...props, method: symbol.id } : undefined;
  }
  const scope = selected && scopeOf(selected);
  return <aside aria-label="AI 对话" style={{ ...column, height: '100%', boxSizing: 'border-box', background: paper,
    color: ink, overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.6, padding: props.narrow ? 12 : 16, gap: 10, overflow: 'auto' }}>
    <header style={{ ...row, justifyContent: 'space-between' }}>
      <strong>AI 对话</strong>
      <button style={{ ...link, fontSize: 13 }} onClick={props.close}>关闭对话</button>
    </header>
    {!selected || !scope ? <div>当前行无法唯一对应到方法，请选择方法内的一行。</div>
      : !scope.method ? <div>请先选择一个方法。</div>
      : 'offline' in selected.client ? <SampleQuestion key={JSON.stringify(scope)} method={scope.method}
        focus={scope.focus} sample={selected.client} />
      : <Context key={JSON.stringify(scope)} {...selected} client={selected.client} />}
  </aside>;
};

// 只展示练习工程在生成 HTML 时提取的事实。离线分支不持有模型客户端或提交入口。
const SampleQuestion: React.FC<{ method: string; focus: Props['focus']; sample: OfflineQuestions }> = ({ method, focus, sample }) => {
  const [question, write] = useState('');
  const [preview, show] = useState(false);
  const facts = focus && sample.offline[focus.side][method]?.[focus.line];
  return <>
    <div style={hint}>{methodLabel(method)}{focus && ' · ' + sideName[focus.side] + '第 ' + focus.line + ' 行'}</div>
    <div style={{ flex: 1, minHeight: 60, overflow: 'auto' }}>
      {preview && <>
        <p style={{ whiteSpace: 'pre-wrap' }}>{question}</p>
        {facts?.map((text, i) => <p key={i} style={{ fontSize: 12 }}>{text}</p>)}
      </>}
    </div>
    <div style={hint}>离线示例，仅预览问题和证据，不会发送或调用模型。</div>
    {preview ? <button style={link} onClick={() => show(false)}>返回编辑</button> : <>
      <textarea aria-label="问题" rows={3} maxLength={800} value={question} onChange={e => write(e.target.value)}
        placeholder="这次改动会影响谁？" style={{ ...field, fontSize: 14, resize: 'vertical', padding: '8px 10px' }} />
      <Button style={{ alignSelf: 'flex-end', color: accent }} disabled={!question.trim() || !facts?.length}
        onClick={() => show(true)}>预览发送内容</Button>
    </>}
  </>;
};

const Context: React.FC<Props & { client: JavaReviewClient }> = props => {
  const { client, select } = props;
  const scope = scopeOf(props);
  const [options, setOptions] = useState<Options>();
  const [runs, setRuns] = useState<Run[]>([]);
  const [question, setQuestion] = useState('');
  // 服务端只保留回答，问题原文随本次面板关闭而清除。
  const [sent, setSent] = useState<Record<string, string>>({});
  const [follow, setFollow] = useState(true);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const latest = useRef<HTMLElement>(null);
  const route = options?.routes.find(r => r.inherit);
  const running = runs.find(r => r.state === 'running');
  const previous = runs.find(r => r.state === 'succeeded' && r.task === 'question' && r.answer);
  const bound = running?.requestId || pending;
  const request = <T,>(op: string, data = {}) => client.extension<T>('assistant', scope.reviewId, { ...scope, ...data, op });
  useEffect(() => {
    let active = true;
    request<Options>('options').then(result => {
      if (!active) return;
      if (!result.contextDigest || result.runs.some(r => r.contextDigest !== result.contextDigest))
        throw new Error('问答上下文已变化，请重新打开对话。');
      setOptions(result);
      setRuns(result.runs);
    }).catch(e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [client]);
  useLayoutEffect(() => {
    const item = latest.current, log = item?.parentElement;
    if (item && log) log.scrollTop += item.getBoundingClientRect().top - log.getBoundingClientRect().top;
  }, [runs[0]?.requestId, runs[0]?.state, preview]);

  function receive(run: Run, id: string) {
    if (!options || run.contextDigest !== options.contextDigest || run.requestId !== id ||
        (run.answer?.requestId && run.answer.requestId !== id)) throw new Error('问答上下文已变化，请重新打开对话。');
    setPending('');
    setQuestion('');
    if (run.state === 'succeeded') setFollow(true);
    setRuns(old => [run, ...old.filter(r => r.requestId !== id)].slice(0, 10));
  }
  async function status(op: 'cancel' | 'status') {
    if (!bound || busy) return;
    setError('');
    setBusy(true);
    try {
      const { run } = await request<{ run: Run }>(op, { requestId: bound });
      receive(run, bound);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!running || busy || error) return;
    const timer = window.setTimeout(() => void status('status'), 1300);
    return () => window.clearTimeout(timer);
  }, [running, busy, error]);

  async function prepare(send: boolean) {
    if (!route || !question.trim() || bound || busy || (send && !preview)) return;
    setBusy(true);
    setError('');
    const requestId = preview?.requestId ?? uuid();
    const args = { requestId, task: 'question', question: question.trim(), runtime: {}, backendId: '',
      priorRequest: follow && previous ? previous.requestId : '' };
    try {
      if (!send) {
        const result = await request<{ preview: Preview }>('preview', args);
        const value = result.preview;
        if (value.contextDigest !== options?.contextDigest || value.requestId !== requestId ||
            !value.route.inherit || !value.approval || !value.content || !value.constraints) throw new Error('无法核对发送内容，请重新预览。');
        setPreview(value);
      } else {
        setPreview(undefined);
        setSent(old => ({ ...old, [requestId]: args.question }));
        const { run } = await request<{ run: Run }>('start', { ...args, approval: preview!.approval });
        receive(run, requestId);
      }
    } catch (e) {
      // 回执丢失时只核对原请求，不自动重发。
      if (send && !(e as { reasonCode?: string })?.reasonCode) setPending(requestId);
      setError(message(e));
    } finally { setBusy(false); }
  }
  const jump = (fact: Fact) => fact.file
    ? select(fact.method, fact.side, fact.line, fact.file) : select(fact.method, fact.side, fact.line);
  return <>
    <div title={scope.method} style={hint}>{methodLabel(scope.method)}
      {scope.focus ? ' · ' + sideName[scope.focus.side] + '第 ' + scope.focus.line + ' 行'
        : scope.mode === 'both' ? ' · 改动前后' : ' · ' + sideName[scope.mode]}</div>
    {preview ? <>
      <div>发送至 {routeText(preview.route)}<div style={hint}>请核对以下内容，发送后可能产生费用。</div></div>
      <pre tabIndex={0} style={{ flex: 1, minHeight: 100, overflow: 'auto', whiteSpace: 'pre-wrap', margin: 0, fontSize: 12 }}>
        {preview.constraints + '\n\n' + preview.content}
      </pre>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <button style={link} disabled={busy} onClick={() => setPreview(undefined)}>返回编辑</button>
        <Button disabled={busy} onClick={() => void prepare(true)}>确认发送</Button>
      </div>
    </> : <>
      <div role="log" aria-label="问答记录" style={{ flex: 1, minHeight: 56, overflow: 'auto' }}>
        {!options && !error && <span style={hint}>正在读取对话…</span>}
        {[...runs].reverse().map(run => <article key={run.requestId} ref={run === runs[0] ? latest : undefined}
          style={{ marginBottom: 14 }}>
          {sent[run.requestId] ? <div style={{ width: 'fit-content', maxWidth: '88%', marginLeft: 'auto', marginBottom: 10,
            background: tone, padding: '7px 10px', borderRadius: 8, whiteSpace: 'pre-wrap' }}>{sent[run.requestId]}</div>
            : <div style={hint}>{new Date(run.createdAt * 1000).toLocaleString()} · {routeText(run.route)}</div>}
          {run.reason && <div role="status">{run.reason}</div>}
          {run.state === 'succeeded' && run.answer?.claims.map((claim, n) => <div key={n} style={{ marginBottom: 10 }}>
            <span style={hint}>{kinds[claim.kind]}　</span>{claim.text}
            <div style={row}>{claim.refs.map(id => {
              const fact = run.facts.find(f => f.id === id);
              return fact && <button key={id} style={{ ...link, fontSize: 12 }} title={fact.text}
                onClick={() => jump(fact)}>{id} · {sideName[fact.side]} L{fact.line}</button>;
            })}</div>
          </div>)}
        </article>)}
      </div>
      {error && <div role="alert" style={{ color: red }}>{error}</div>}
      {bound ? <div style={row}>
        <span role="status">{pending ? '未确认提交结果，请核对原请求。' : '正在回答…'}</span>
        <Button disabled={busy} onClick={() => void status('cancel')}>取消问答</Button>
        {(error || pending) && <Button disabled={busy} onClick={() => void status('status')}>核对状态</Button>}
      </div> : options && (!route ? <div>当前会话的后端无法回答走查问题。</div> : <>
        <div style={{ ...hint, borderTop: line, paddingTop: 8 }}>
          跟随会话 · {routeText(route)}
          <div>只发送预览中的问题和证据，不发送完整源码。</div>
          {!!options.limits.length && <div>{options.limits.join('，')}</div>}
        </div>
        {previous && <label style={{ ...row, ...hint }}>
          <input type="checkbox" checked={follow} disabled={busy} onChange={e => setFollow(e.target.checked)} />
          带上上次回答继续追问
        </label>}
        <textarea aria-label="问题" style={{ ...field, fontSize: 14, width: '100%', resize: 'vertical', padding: '8px 10px' }}
          disabled={busy} maxLength={800} rows={3} placeholder="这次改动会影响谁？" value={question} onChange={e => setQuestion(e.target.value)} />
        <Button style={{ alignSelf: 'flex-end', color: accent }} disabled={busy || !question.trim()}
          onClick={() => void prepare(false)}>预览发送内容</Button>
      </>)}
    </>}
  </>;
};
