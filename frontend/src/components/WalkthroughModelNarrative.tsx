import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getPreviewIdentity } from '../api';
import { readCodeWalkNarrative, saveCodeWalkNarrative, type WalkReport } from '../utils/codeWalkthrough';
import type { JavaFlowDiff } from '../utils/javaFlowTypes';
import { baselineFields, findNarrative, narrativePacket, narrativePrompt, parseNarrative,
  type NarrativeClaim, type NarrativePacket, type WalkNarrative } from '../utils/walkthroughNarrative';
import { appendWalkthroughQuestion, subscribeWalkthroughChat, walkthroughChatMessages, walkthroughRuntimeLabel } from '../utils/walkthroughQuestion';

interface Props {
  report: WalkReport; flow: JavaFlowDiff | null; sessionId: string; execKey: string; workingDir: string;
  openMethod: (id: string) => void;
}
const buttonStyle: React.CSSProperties = { font: 'inherit', cursor: 'pointer', color: 'var(--theme-accent)',
  background: 'var(--theme-bg-secondary)', border: '1px solid var(--theme-border)', borderRadius: 4, padding: '3px 8px' };
const noteStyle: React.CSSProperties = { color: 'var(--theme-text-muted)', fontSize: 12, overflowWrap: 'anywhere' };
const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' };
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

const NarrativeView: React.FC<Props & { packet: NarrativePacket }> = ({ report, sessionId, execKey, workingDir, openMethod, packet }) => {
  const messages = useSyncExternalStore(subscribeWalkthroughChat, () => walkthroughChatMessages(sessionId, execKey, workingDir));
  const runtime = useSyncExternalStore(subscribeWalkthroughChat, () => walkthroughRuntimeLabel(sessionId, execKey, workingDir));
  const candidate = useMemo(() => findNarrative(messages, packet), [messages, packet]);
  const [saved, setSaved] = useState<WalkNarrative | undefined>();
  const [revision, setRevision] = useState<number | null>(null);
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [edited, setEdited] = useState<WalkNarrative>(), [editing, setEditing] = useState(false), [draft, setDraft] = useState('');
  const [selected, setSelected] = useState(''), [reviewNew, setReviewNew] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctl = new AbortController(); active.current = ctl;
    if (report.savedId) void readCodeWalkNarrative(sessionId, execKey, workingDir, report.savedId, ctl.signal).then(result => {
      if (ctl.signal.aborted) return;
      setRevision(result?.revision ?? 0);
      if (result?.narrative.review === packet.review) setSaved(parseNarrative(JSON.stringify(result.narrative), packet));
    }).catch(e => { if (!ctl.signal.aborted) setNotice(errorText(e)); });
    return () => ctl.abort();
  }, [report.savedId, packet, sessionId, execKey, workingDir]);
  const fresh = edited ?? candidate.value;
  const value = (reviewNew ? fresh : saved) ?? fresh ?? saved;
  const pending = !!value && JSON.stringify(value) !== JSON.stringify(saved);
  const newer = !!fresh && !!saved && JSON.stringify(fresh) !== JSON.stringify(saved);
  const evidence = packet.evidence.find(e => e.ref === selected);
  function ask() {
    const result = appendWalkthroughQuestion(sessionId, execKey, workingDir, narrativePrompt(packet));
    setNotice(result.ok ? '冻结源码和问题已加入当前普通对话草稿。发送并收到回复后，重新打开走查即可预览。' : result.reason);
  }
  async function adopt() {
    const signal = active.current?.signal;
    if (!value || !signal || signal.aborted || !report.savedId || report.savedAt === undefined || revision === null || busy) return;
    setBusy(true);
    try {
      const next = await saveCodeWalkNarrative(sessionId, execKey, workingDir, report.savedId, report.savedAt, value, revision, signal);
      if (!signal.aborted) { setSaved(value); setRevision(next); setReviewNew(false); setNotice('已保存到本设备的这对历史版本。'); }
    } catch (e) { if (!signal.aborted) setNotice(errorText(e)); }
    finally { if (!signal.aborted) setBusy(false); }
  }
  function edit() {
    setDraft(value ? JSON.stringify(value, null, 2) : ''); setEditing(true);
  }
  function previewEdit() {
    try { setEdited(parseNarrative(draft, packet)); setReviewNew(true); setEditing(false); setNotice('已校验证据编号，确认内容后可采用。'); }
    catch (e) { setNotice(errorText(e)); }
  }
  const claim = (c: NarrativeClaim | null) => c && <>{c.text}{c.refs.map(ref => <button type="button" key={ref}
    aria-label={'查看冻结证据 ' + ref} onClick={() => setSelected(ref)}
    style={{ ...buttonStyle, border: 0, fontSize: 11, marginInlineStart: 4, padding: '1px 4px' }}>{ref}</button>)}</>;
  const askButton = <button type="button" style={buttonStyle} disabled={!packet.evidence.length} onClick={ask}>用当前对话模型梳理业务</button>;
  return <section aria-label="模型业务归纳" style={{ padding: '8px 0', borderBottom: '1px solid var(--theme-border)', overflowWrap: 'anywhere' }}>
    {!value ? <div style={rowStyle}><strong>{candidate.error ? '模型已回复 · 待核对' : '静态分析 · 未调用模型'}</strong>{askButton}<span style={noteStyle}>
      {runtime ? '会话配置 ' + runtime + ' · ' : ''}按此会话发送时的模型设置。{packet.evidence.length ? '抽取 ' + packet.evidence.length + ' 条冻结证据（最多 28 条）。' : '冻结报告没有可引用的源码。'}</span></div> : <>
      <div style={rowStyle}><strong>{pending ? '模型业务归纳 · 待确认' : '已采用的业务归纳'}</strong><span style={noteStyle}>引用本次抽取的 {packet.evidence.length} 条冻结证据</span></div>
      <div style={{ display: 'grid', gap: 5, marginBlock: 6 }}>
        {value.baseline.task && <div><strong>基准业务任务　</strong>{claim(value.baseline.task)}</div>}
        {value.core && <div><strong>核心变化　</strong>{claim(value.core)}</div>}
        <details open><summary>基准版怎么跑</summary>
          {(Object.keys(baselineFields) as (keyof typeof baselineFields)[]).filter(k => k !== 'task').map(k => <div key={k}>
            <strong>{baselineFields[k]}　</strong>{claim(value.baseline[k]) ?? <span style={noteStyle}>材料不足</span>}</div>)}</details>
        {value.steps.length > 0 && <div><strong>在基准上受影响的步骤</strong><ol style={{ paddingInlineStart: 22, margin: '3px 0' }}>
          {value.steps.map((s, i) => <li key={i}><div>{claim(s.impact)}</div>{s.before && <div>原来　{claim(s.before)}</div>}{s.after && <div>现在　{claim(s.after)}</div>}</li>)}</ol></div>}
        {value.branches.length > 0 && <details><summary>独立入口和支线</summary>{value.branches.map((c, i) => <div key={i}>{claim(c)}</div>)}</details>}
        {value.limits.length > 0 && <div><strong>盲区与待核实事项　</strong>{value.limits.join('；')}</div>}
      </div>
      {evidence && <div aria-label={'冻结证据 ' + evidence.ref} style={{ borderInlineStart: '2px solid var(--theme-accent)', paddingInlineStart: 10, marginBlock: 8 }}>
        <div style={rowStyle}><strong>{evidence.ref} · {evidence.role}</strong>
          {evidence.method && <button type="button" style={buttonStyle} onClick={() => openMethod(evidence.method!)}>打开方法</button>}
          <button type="button" style={buttonStyle} onClick={() => setSelected('')}>收起证据</button></div>
        {(['base', 'head'] as const).map(s => { const side = evidence[s]; return side && <div key={s}><div>{s === 'base' ? '基准' : '目标'} · {side.path}</div>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 220, overflowY: 'auto' }}>{[...(side.declarations ?? []), ...side.lines].join('\n')}</pre></div>; })}
      </div>}
      <div style={rowStyle}>
        {pending && <button type="button" style={buttonStyle} disabled={busy || revision === null || !report.savedId} onClick={() => void adopt()}>采用到这份报告</button>}
        {pending && !report.savedId && <span style={noteStyle}>本次报告未保存，只能在当前视图预览。</span>}
        {newer && !pending && <button type="button" style={buttonStyle} onClick={() => setReviewNew(true)}>查看本次对话的新归纳</button>}
        {pending && saved && <button type="button" style={buttonStyle} onClick={() => setReviewNew(false)}>看已采用的版本</button>}
        <button type="button" style={buttonStyle} onClick={edit}>修订归纳</button>{askButton}
      </div>
    </>}
    {!value && candidate.error && <div style={rowStyle}><span style={noteStyle}>{candidate.error}</span><button type="button" style={buttonStyle} onClick={edit}>手动核对回复</button></div>}
    {editing && <div><label>带冻结证据编号的业务归纳<textarea value={draft} onChange={e => setDraft(e.target.value)} maxLength={48001}
      style={{ width: '100%', boxSizing: 'border-box', minHeight: 120, font: 'inherit' }} /></label>
      <button type="button" style={buttonStyle} onClick={previewEdit}>预览修订</button> <button type="button" style={buttonStyle} onClick={() => setEditing(false)}>取消</button></div>}
    {notice && <div role="status" style={noteStyle}>{notice}</div>}
  </section>;
};

export const WalkthroughModelNarrative: React.FC<Props> = props => {
  const { owner, mode, realm, epoch } = getPreviewIdentity();
  const identity = JSON.stringify([mode, realm, owner, props.sessionId, props.execKey, props.workingDir]);
  const packet = useMemo(() => narrativePacket(props.report, props.flow, identity), [props.report, props.flow, identity]);
  return <NarrativeView key={JSON.stringify([epoch, props.report.savedAt, packet.review])} {...props} packet={packet} />;
};
