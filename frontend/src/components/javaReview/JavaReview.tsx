import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { GitLogCommit } from '../../types/git';
import { activeJob, shortRef, type JavaReviewClient, type Job, type Review, type SavedReview, type StartRequest } from '../../utils/javaReview';
import { uuid } from '../../utils/uuid';
import { AppModalVisibilityContext, WorkbenchInteractionContext } from '../AppModalPortal';
import { WorkbenchChromeStyles } from '../WorkbenchChrome';
import { accent, Button, column, field, ink, line, muted, paper, red, row, tone } from './ui';
import { ReviewViews } from './ReviewViews';
import type { ReviewTarget } from './ReviewWorkspaceContext';
import type { ReviewAttentionSink } from '../../utils/javaReviewAttention';

interface Props extends ReviewTarget { online: boolean; onAttentionChange?: ReviewAttentionSink }

const refValid = (value: string) => value === 'HEAD' || /^[a-f\d]{40}([a-f\d]{24})?$/i.test(value);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const date = (time: number) => new Date(time * 1000).toLocaleString('zh-CN');
const refName = (ref: string) => ref === 'HEAD' ? '当前提交' : shortRef(ref);
const quiet: React.CSSProperties = { background: 'transparent', border: 0, color: muted, fontSize: 13 };
const loadingReview = '正在读取走查…';

const JavaReview: React.FC<Props> = props => {
  const { session, executor, workingDir, online, onAttentionChange } = props;
  const visible = useContext(AppModalVisibilityContext), frozen = useContext(WorkbenchInteractionContext);
  const [client, setClient] = useState<JavaReviewClient>();
  const [history, setHistory] = useState<SavedReview[]>([]);
  const [job, setJob] = useState<Job>();
  const [readOnly, setReadOnly] = useState(false);
  const [review, setReview] = useState<Review>();
  const [base, setBase] = useState(props.initialBase || 'HEAD'), [head, setHead] = useState(props.initialHead || 'WORKTREE');
  const [untracked, setUntracked] = useState(false), [mergeBase, setMergeBase] = useState(!!props.initialMergeBase);
  const [showRange, setShowRange] = useState(!!(props.initialBase || props.initialHead));
  const [showHistory, setShowHistory] = useState(false);
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [commits, setCommits] = useState<GitLogCommit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [logError, setLogError] = useState('');
  const [loadingLog, setLoadingLog] = useState(false);
  const [offset, setOffset] = useState(0);
  const turn = useRef(0), current = useRef<JavaReviewClient>();
  const enabled = visible && online && !frozen;
  const publishAttention = useCallback<ReviewAttentionSink>(focus => {
    onAttentionChange?.(focus && { ...focus, sessionId: session, execKey: executor, workingDir });
  }, [onAttentionChange, session, executor, workingDir]);

  // 走查空间独立于 Git 日志。只有用户展开版本范围后才读取提交。
  useEffect(() => {
    if (!enabled || !showRange || readOnly || review || !client || offset < commits.length) return;
    let alive = true;
    setLoadingLog(true); setLogError('');
    void api.gitLog(workingDir, 50, offset, executor).then(result => {
      if (!alive) return;
      if (!Array.isArray(result?.commits)) throw Error('执行端没有返回提交列表');
      setCommits(old => offset ? [...old, ...result.commits] : result.commits);
      setHasMore(result.hasMore && !!result.commits.length);
    }).catch(e => { if (alive) setLogError(message(e)); }).finally(() => { if (alive) setLoadingLog(false); });
    return () => { alive = false; };
  }, [enabled, showRange, readOnly, review, client, workingDir, executor, offset, commits.length]);

  useEffect(() => {
    let alive = true;
    setOffset(0); setCommits([]); setHasMore(false); setLogError(''); setLoadingLog(false);
    setClient(undefined); setHistory([]); setJob(undefined); setReview(undefined); setReadOnly(false); setError('');
    if (online) {
      setBusy('正在载入…');
      void api.javaReview(session, executor, workingDir, () => alive).then(async apiClient => {
        if (!alive) return;
        const list = await apiClient.list();
        if (!alive) return;
        current.current = apiClient;
        setClient(apiClient); setHistory(list.reviews); setJob(list.job); setReadOnly(!!list.readOnly);
      }).catch(e => { if (alive) setError(message(e)); }).finally(() => { if (alive) setBusy(''); });
    } else {
      setBusy('');
    }
    return () => { alive = false; current.current = undefined; ++turn.current; };
  }, [session, executor, workingDir, online, refresh]);

  const open = useCallback(async (reviewId: string) => {
    const owner = current.current;
    if (!owner) return;
    const ticket = ++turn.current;
    setError(''); setBusy(loadingReview);
    try {
      const data = await owner.get(reviewId, () => ticket === turn.current);
      if (ticket === turn.current) setReview(data);
    } catch (e) { if (ticket === turn.current) setError(message(e)); }
    finally { if (ticket === turn.current) setBusy(''); }
  }, []);

  // 回执只按原 requestId 核对。取消、切换版本或离开工作台后，旧回包不能抢走选择。
  useEffect(() => {
    if (!client || !enabled || review || !job || !activeJob(job) || busy || error) return;
    let alive = true;
    const ticket = turn.current;
    const timer = window.setTimeout(async () => {
      try {
        const result = await client.job('status', job.requestId);
        if (!alive || ticket !== turn.current) return;
        setJob(result);
        if (result.state === 'succeeded') void open(result.reviewId!);
      } catch (e) { if (alive && ticket === turn.current) setError(message(e)); }
    }, 1200);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [client, enabled, review, job, busy, error, open]);

  async function submit(cancel = false) {
    if (!client || !enabled || busy || (!cancel && (readOnly || activeJob(job)))) return;
    const ticket = ++turn.current;
    setBusy(cancel ? '请求取消…' : '提交分析…'); setError('');
    const payload: StartRequest = { base, head, requestId: uuid(), includeUntracked: head === 'WORKTREE' && untracked,
      mergeBase: head !== 'WORKTREE' && mergeBase };
    try {
      const result = cancel ? await client.job('cancel', job!.requestId) : await client.start(payload);
      if (ticket !== turn.current) return;
      setJob(result);
      if (result.state === 'succeeded') void open(result.reviewId!);
    } catch (e) {
      if (ticket !== turn.current) return;
      // 不自动重发写请求。丢失回执时只读原请求或历史。
      try {
        const result = await client.job('status', cancel ? job!.requestId : payload.requestId);
        if (ticket !== turn.current) return;
        setJob(result);
        if (result.state === 'succeeded') void open(result.reviewId!);
      } catch { if (ticket === turn.current) setError(message(e)); }
    } finally { if (ticket === turn.current) setBusy(''); }
  }

  const active = activeJob(job);
  const valid = refValid(base) && (refValid(head) || head === 'WORKTREE');
  const original = base === props.initialBase && head === props.initialHead && mergeBase === !!props.initialMergeBase;
  const version = (title: string, value: string, change: (v: string) => void, allowWorkspace = false) =>
    <label style={{ ...column, flex: '1 1 204px', gap: 5 }}>
      <span style={{ color: muted }}>{title}</span>
      <select aria-label={title} value={value} onChange={e => change(e.target.value)}
        style={{ ...field, width: '100%', height: 36, cursor: 'pointer', fontSize: 13 }}>
        {allowWorkspace && <option value="WORKTREE">工作区</option>}
        <option value="HEAD">当前提交 (HEAD)</option>
        {value !== 'HEAD' && value !== 'WORKTREE' && !commits.some(c => c.hash === value) && <option value={value}>{value}</option>}
        {commits.map(commit => <option key={commit.hash} value={commit.hash}>{commit.shortHash} · {commit.message}</option>)}
      </select>
    </label>;
  const versions = <>
    {showRange && original && props.initialOrigin && <div>{props.initialOrigin}</div>}
    {showRange ? <>
      <div style={row}>{version('基线版本', base, setBase)}{version('待审版本', head, setHead, true)}</div>
      <div style={row}>
        {head === 'WORKTREE' ? <label><input type="checkbox" checked={untracked} onChange={e => setUntracked(e.target.checked)} /> 包含未跟踪文件</label>
          : <label><input type="checkbox" checked={mergeBase} onChange={e => setMergeBase(e.target.checked)} /> 从唯一共同祖先比较</label>}
        {hasMore && <Button style={quiet} onClick={() => setOffset(commits.length)} disabled={loadingLog}>加载更早提交</Button>}
        {loadingLog && <span>正在加载提交…</span>}
      </div>
      {logError && <div role="alert">{logError}</div>}
      <details>
        <summary style={{ cursor: 'pointer', color: muted }}>手动输入完整提交哈希</summary>
        <div style={{ ...row, marginTop: 8 }}>
          <input aria-label="基线哈希" style={{ ...field, flex: 1 }} value={base} onChange={e => setBase(e.target.value.trim())}/>
          <input aria-label="待审哈希" style={{ ...field, flex: 1 }} value={head} onChange={e => setHead(e.target.value.trim())}/>
        </div>
      </details>
      {!valid && <span role="alert">请使用完整提交哈希、HEAD 或待审侧 WORKTREE</span>}
    </> : <div style={{ ...row, justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 16, fontWeight: 500 }}>{refName(base)} → {refName(head)}</strong>
      <Button style={quiet} onClick={() => { setShowRange(true); setShowHistory(false); }}>更改范围</Button>
    </div>}
    {head === 'WORKTREE' && <div style={{ color: muted }}>
      {untracked ? '比较已保存的改动，含未跟踪文件。' : '只比较已保存、已跟踪的文件。'}
    </div>}
    {!showRange && head !== 'WORKTREE' && mergeBase && <div style={{ color: muted }}>从唯一共同祖先比较</div>}
  </>;
  const project = workingDir.split(/[\\/]/).filter(Boolean).pop();
  return <section aria-label="Java 架构走查" style={{ ...column, flex: 1, background: paper, color: ink, fontSize: 13,
    lineHeight: 1.5, overflow: 'hidden', overflowWrap: 'anywhere' }}>
    <WorkbenchChromeStyles />
    {client && review && online ? <ReviewViews key={review.reviewId} review={review} client={client}
      onAttentionChange={enabled && !readOnly && onAttentionChange ? publishAttention : undefined} backLabel="版本与历史"
      back={() => { setReview(undefined); setRefresh(n => n + 1); }} />
      : <div style={{ overflow: 'auto', flex: 1 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', maxWidth: 720, margin: '0 auto',
          gap: 14, padding: 'clamp(20px, 6vh, 56px) clamp(16px, 4vw, 40px)' }}>
          <header style={{ ...row, borderBottom: line, paddingBottom: 14, flexWrap: 'nowrap' }}>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Java 走查</h2>
            <span title={workingDir} style={{ flex: 1, color: muted, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{project}</span>
          </header>
          {!online ? <span role="status">执行端离线，暂时无法读取走查记录。</span> : <>
            {readOnly ? <span role="status">{history.length ? '当前只读，可查看历史走查。' : '当前只读，暂无历史走查。'}</span>
              : !active && versions}
            {error && <div role="alert" style={row}><span style={{ color: red }}>{error}</span>
              <Button style={quiet} onClick={() => setRefresh(n => n + 1)}>重新核对状态</Button></div>}
            <div style={{ ...row, marginTop: 4 }}>
              {history.length > 0 && !showHistory && <Button style={{ ...quiet, color: accent, paddingInline: 0 }} disabled={!!busy || !enabled}
                onClick={() => void open(history[0].reviewId)}>最近一次走查</Button>}
              {!!history.length && <Button style={{ ...quiet, paddingInline: 0 }} aria-expanded={showHistory}
                onClick={() => { setShowHistory(!showHistory); if (valid) setShowRange(false); }}>历史走查</Button>}
              <span style={{ flex: 1 }} />
              {busy ? <span role="status">{busy}</span> : job && !error && job.state !== 'succeeded' &&
                <span role="status" style={{ color: job.error ? red : muted }}>{job.error || job.phase || '正在分析…'}</span>}
              {busy === loadingReview ? <Button onClick={() => { ++turn.current; setBusy(''); }}>停止载入</Button>
                : active ? <Button disabled={!!busy || !enabled} onClick={() => void submit(true)}>取消分析</Button>
                : <Button style={{ background: tone, border: 0, color: accent, padding: '8px 18px', fontWeight: 600, fontSize: 14 }}
                  disabled={!client || !!busy || !enabled || !valid || readOnly || !!error} onClick={() => void submit()}>开始分析</Button>}
            </div>
            {showHistory && !!history.length && <div style={{ borderTop: line, paddingTop: 8 }}>
              {history.map(saved => <Button key={saved.reviewId} disabled={!!busy || !enabled} title={saved.reviewId}
                style={{ ...row, ...quiet, color: ink, width: '100%', justifyContent: 'space-between', padding: '9px 0' }} onClick={() => void open(saved.reviewId)}>
                <span>{refName(saved.base)} → {refName(saved.head)}</span>
                <span style={{ color: muted }}>{date(saved.createdAt)}</span>
              </Button>)}
            </div>}
          </>}
        </div>
      </div>}
  </section>;
};

export default JavaReview;
