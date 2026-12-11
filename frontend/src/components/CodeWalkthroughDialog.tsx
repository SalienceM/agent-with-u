import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GitLogCommit } from '../types/git';
import { isBaselineWalk } from '../utils/walkthroughStore';
import { buildSavedWalkFlow, listSavedCodeWalkthroughs, readSavedCodeWalkthrough, runCodeWalkthrough,
  type WalkReport, type WalkVersion } from '../utils/codeWalkthrough';
import { AppModalPortal } from './AppModalPortal';
import { WalkthroughReport, walkControlStyle as control, walkMutedStyle as muted, walkRowStyle as row } from './WalkthroughReport';

interface Props {
  sessionId: string; execKey: string; workingDir: string; commits: GitLogCommit[]; initialCommit?: string;
  online?: boolean; loadingCommits: boolean; logError: string; hasMore: boolean; onLoadMore: () => void; onRefresh: () => void;
  onClose: () => void;
}
type Saved = Awaited<ReturnType<typeof listSavedCodeWalkthroughs>>;
const versionLabel = (version: string, kind: WalkVersion['kind']) => kind === 'worktree' ? '工作区 ' + version.replace(/^worktree[:-]?/i, '').slice(0, 12) : version.slice(0, 12);
const baselineOnlyOption = 'BASE_ONLY';
function reportLabel(base: string, baseKind: WalkVersion['kind'], head: string, headKind: WalkVersion['kind']) {
  return base === head && baseKind === headKind ? '基准 · ' + versionLabel(base, baseKind)
    : versionLabel(base, baseKind) + ' → ' + versionLabel(head, headKind);
}
const btn: React.CSSProperties = { ...control, cursor: 'pointer' };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const Coverage: React.FC<{ report: WalkReport }> = ({ report }) => {
  const single = isBaselineWalk(report);
  const sides = single ? [report.base] : [report.base, report.head];
  return <details style={{ ...muted, flexShrink: 0, maxHeight: '20vh', overflow: 'auto', padding: '4px 0' }}>
    <summary style={{ cursor: 'pointer' }}>分析范围 · 基准 {sides[0].files.length}{!single && ' / 目标 ' + sides[1].files.length} 个 Java 文件
      {sides.some(side => !side.complete) && ' · 快照收录不全'}
      {sides.some(side => side.warnings.length || side.analysis.warnings.length) && ' · 有分析提示'}</summary>
    {sides.map((side, i) => <div key={i} style={{ margin: '5px 0' }}><strong>{i ? '目标' : '基准'}</strong> · {side.analysis.methods.length} 个方法 · {side.analysis.calls.length} 条静态调用匹配
      {[...new Set([...side.warnings, ...side.analysis.warnings])].map(warning => <div key={warning}>{warning}</div>)}</div>)}
    <div>调用者来自已收录的 Java 源码。候选匹配需要核对源码，运行时分派、反射和外部依赖可能缺失。</div>
    {report.scopePath && <div>仅分析子目录 {report.scopePath} 内的源码，目录外调用者未收录。</div>}
  </details>;
};

export const CodeWalkthroughDialog: React.FC<Props> = ({ sessionId, execKey, workingDir, commits, initialCommit, loadingCommits, online = true,
  logError, hasMore, onLoadMore, onRefresh, onClose }) => {
  const [baseChoice, setBaseChoice] = useState<string | undefined>(initialCommit), [head, setHead] = useState('WORKTREE');
  const [scopePath, setScopePath] = useState('');
  const base = baseChoice ?? commits[0]?.hash ?? '';
  const listed = (ref: string) => ref === 'WORKTREE' || commits.some(commit => commit.hash === ref);
  const baselineOnly = head === baselineOnlyOption;
  const canAnalyze = online && listed(base) && (baselineOnly || (listed(head) && base !== head));
  const [report, setReport] = useState<WalkReport | null>(null), [number, setNumber] = useState(0);
  const [saved, setSaved] = useState<Saved>([]), [selectedSave, setSelectedSave] = useState('');
  const [returnPair, setReturnPair] = useState('');
  const relatedBaseline = report && !isBaselineWalk(report) && saved.find(item => item.baseKind === report.base.kind &&
    item.headKind === item.baseKind && item.base === item.head && item.base === report.base.version &&
    (item.scopePath ?? '') === (report.scopePath ?? ''));
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const firstControl = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { firstControl.current?.focus(); }, []);
  const begin = (label: string) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller; setBusy(label); setError('');
    return controller.signal;
  };
  useEffect(() => {
    const signal = begin('正在读取上次走查…');
    void (async () => {
      try {
        const history = await listSavedCodeWalkthroughs(sessionId, execKey, workingDir, signal);
        if (signal.aborted) return;
        setSaved(history);
        const id = history[0]?.id;
        const last = id ? await readSavedCodeWalkthrough(sessionId, execKey, workingDir, id, signal) : null;
        if (!signal.aborted) { setReport(last); setSelectedSave(last ? id : ''); }
      } catch (e) { if (!signal.aborted) setError(message(e)); }
      finally { if (!signal.aborted) setBusy(''); }
    })();
    return () => active.current?.abort();
  }, [sessionId, execKey, workingDir]);
  const analyze = async () => {
    if (!canAnalyze) return;
    const signal = begin(baselineOnly ? '正在梳理基准版本…' : '正在比较所选版本的 Java 流程…');
    try {
      const next = await runCodeWalkthrough(sessionId, execKey, workingDir, base, baselineOnly ? base : head, signal, scopePath.trim());
      if (signal.aborted) return;
      setReport(next); setNumber(value => value + 1); setSelectedSave(''); setReturnPair('');
      const history = await listSavedCodeWalkthroughs(sessionId, execKey, workingDir, signal);
      if (!signal.aborted) {
        setSaved(history); setSelectedSave(next.savedId ?? '');
      }
    } catch (e) { if (!signal.aborted) setError(message(e)); }
    finally { if (!signal.aborted) setBusy(''); }
  };
  const addFlow = async () => {
    if (!report || busy) return;
    const signal = begin('正在从冻结源码生成流程图…');
    try {
      const next = await buildSavedWalkFlow(sessionId, execKey, workingDir, report, signal);
      if (!signal.aborted) setReport(next);
    } catch (e) { if (!signal.aborted) setError(message(e)); }
    finally { if (!signal.aborted) setBusy(''); }
  };
  const openSaved = async (id: string) => {
    if (!id) return;
    const signal = begin('正在读取历史走查…');
    try {
      const next = await readSavedCodeWalkthrough(sessionId, execKey, workingDir, id, signal);
      if (signal.aborted) return;
      if (!next) throw new Error('这份走查记录已不可用。');
      setReport(next); setSelectedSave(id); setNumber(value => value + 1);
    } catch (e) { if (!signal.aborted) setError(message(e)); }
    finally { if (!signal.aborted) setBusy(''); }
  };
  const options = <><option value="WORKTREE">当前工作区</option>{commits.map(commit =>
    <option key={commit.hash} value={commit.hash}>{commit.shortHash} · {commit.message}</option>)}</>;
  return <AppModalPortal><div onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    style={{ position: 'fixed', inset: 0, zIndex: 9010, padding: 'min(2vw, 16px)', display: 'grid', placeItems: 'center', background: '#0008' }}>
    <section role="dialog" aria-modal="true" aria-label="Java 代码走查" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
      if (e.key === 'Tab') {
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')).filter(el => el.getClientRects().length);
        if (e.shiftKey && document.activeElement === items[0]) { e.preventDefault(); items.at(-1)?.focus(); }
        else if (!e.shiftKey && document.activeElement === items.at(-1)) { e.preventDefault(); items[0]?.focus(); }
      }
    }} style={{ display: 'flex', flexDirection: 'column', gap: 6, width: 'min(1220px, 100%)', height: 'min(900px, 95dvh)',
      minWidth: 0, minHeight: 0, padding: 'clamp(8px, 1.6vw, 20px)', boxSizing: 'border-box', color: 'var(--theme-text)', background: 'var(--theme-panel-solid)',
      borderRadius: 'var(--ui-radius-lg, 4px)', border: '1px solid var(--theme-border)', boxShadow: '0 18px 60px #0005', fontSize: 13 }}>
      <header style={row}><h2 style={{ flex: 1, margin: 0, fontSize: 18 }}>Java 代码走查</h2>
        <button type="button" ref={firstControl} aria-label="关闭代码走查" onClick={onClose} style={btn}>关闭</button></header>
      <div style={{ ...row, padding: '4px 0 8px', borderBottom: '1px solid var(--theme-border)' }}>
        {(['base', 'head'] as const).map(side => <label key={side} style={{ ...row, gap: 5, minWidth: 0, flex: '1 1 180px' }}>
          {side === 'base' ? '基准版本' : '目标版本'}
          <select aria-label={side === 'base' ? '基准版本' : '目标版本'} style={{ ...control, minWidth: 0, flex: 1 }} disabled={!!busy}
            value={side === 'base' ? base : head} onChange={e => side === 'base' ? setBaseChoice(e.target.value) : setHead(e.target.value)}>
            {side === 'base' && !base && <option value="">选择提交</option>}
            {side === 'head' && <option value={baselineOnlyOption}>仅梳理基准版本</option>}
            {((side === 'base' && base && !listed(base)) || (side === 'head' && !baselineOnly && !listed(head))) &&
              <option disabled value={side === 'base' ? base : head}>提交已移出当前列表，请重新选择</option>}{options}</select></label>)}
        <label style={{ ...row, gap: 5, flex: '0 1 205px' }}>分析子目录
          <input aria-label="分析子目录" placeholder="全部 Java 源码" title="工作目录下的相对路径"
            style={{ ...control, minWidth: 70, flex: 1 }} disabled={!!busy} value={scopePath} onChange={e => setScopePath(e.target.value)} /></label>
        {hasMore && <button type="button" style={btn} disabled={!online || loadingCommits} onClick={onLoadMore}>更多提交</button>}
        <button type="button" style={{ ...btn, fontWeight: 700, color: 'var(--theme-accent)', borderColor: 'var(--theme-accent)' }}
          disabled={!canAnalyze || !!busy} onClick={() => void analyze()}>{baselineOnly ? '分析基准版本' : '分析所选版本'}</button>
      </div>
      {!!saved.length && <label style={row}>历史走查
        <select style={{ ...control, minWidth: 0 }} aria-label="历史走查" value={selectedSave} disabled={!!busy} onChange={e => { setReturnPair(''); void openSaved(e.target.value); }}>
          {!selectedSave && <option value="">选择已保存报告</option>}
          {saved.map(item => <option key={item.id} value={item.id}>{new Date(item.savedAt).toLocaleString()} · {reportLabel(item.base, item.baseKind, item.head, item.headKind)}{item.scopePath && ' · ' + item.scopePath}</option>)}
        </select></label>}
      {!online && <div role="status">执行端离线，可查看本设备已保存的走查。</div>}
      {online && loadingCommits && !commits.length && <div role="status">正在读取 Git 提交列表…</div>}
      {online && logError && <div role="alert">提交列表读取失败 · {logError} <button style={btn} onClick={onRefresh}>重试</button></div>}
      {online && !loadingCommits && !logError && !commits.length && <div style={muted}>当前 Git 日志中没有可选提交。</div>}
      {base && base === head && <div style={muted}>请选择两个不同版本。</div>}
      {busy && <div role="status">{busy}</div>}
      {error && <div role="alert">{error}</div>}
      {report ? <>
        <div style={{ ...row, alignItems: 'baseline' }}><strong>当前报告</strong>
          <code>{reportLabel(report.base.version, report.base.kind, report.head.version, report.head.kind)}</code>
          {report.scopePath && <span style={muted}>范围 {report.scopePath} · 未收录目录外调用者</span>}
          {report.base.kind === 'worktree' || report.head.kind === 'worktree' ? <span style={muted}>工作区源码取自分析时的快照</span> : null}
          {relatedBaseline && <button type="button" style={btn} disabled={!!busy} onClick={() => {
            setReturnPair(report.savedId || ''); void openSaved(relatedBaseline.id);
          }}>查看已保存的基准走查</button>}
          {isBaselineWalk(report) && saved.some(item => item.id === returnPair) && <button type="button" style={btn}
            disabled={!!busy} onClick={() => void openSaved(returnPair)}>返回版本对比</button>}</div>
        {report.storageWarning && <div role="status">{report.storageWarning}</div>}
        <Coverage report={report} />
        {!isBaselineWalk(report) && !report.flow && <div style={row}>
          <span style={muted}>{report.flowError || '这份走查尚未保存流程图。'}</span>
          <button type="button" style={btn} disabled={!!busy} onClick={() => void addFlow()}>从冻结源码生成流程图</button>
        </div>}
        <WalkthroughReport key={number} report={report} flow={report.flow ?? null} flowError={report.flowError ?? ''}
          sessionId={sessionId} execKey={execKey} workingDir={workingDir} />
      </> : !busy && <p style={{ marginBlock: 12 }}>可以先梳理一个基准版本，再选目标版本查看流程变化。</p>}
    </section>
  </div></AppModalPortal>;
};
