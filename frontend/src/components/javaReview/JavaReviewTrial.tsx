import React, { useLayoutEffect, useRef, useState } from 'react';
import { api, getCurrentUserProfile } from '../../api';
import { shortRef, type JavaReviewClient, type Review, type SavedReview } from '../../utils/javaReview';
import { ReviewViews, type TrialReader } from './ReviewViews';
import { Button, column, ink, link, muted, paper, red, row } from './ui';
import { WorkflowButton } from '../WorkflowControls';

interface Props {
  session: string; executor: string; workingDir: string; owner: string; close: () => void;
  onReadingChange?: (reading: boolean) => void;
  children?: React.ReactNode;
}

// 只交给试用视图指定报告的读取能力，不能传入动作、扩展参数或其他报告的标识。
function readerFor(client: JavaReviewClient, review: Review, current: () => boolean): TrialReader {
  const id = review.reviewId;
  const read = async <T,>(request: () => Promise<T>) => {
    if (!current()) throw new Error('已退出此报告');
    const result = await request();
    if (!current()) throw new Error('已退出此报告');
    return result;
  };
  return {
    source: (requested, side, file) => read(() => {
      if (id !== requested) throw new Error('试用报告已变化');
      return client.source(id, side, file);
    }),
  };
}

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const Reports: React.FC<Props> = ({ owner, session, executor, workingDir, onReadingChange, children }) => {
  const [reports, setReports] = useState<SavedReview[]>();
  const [snapshot, setSnapshot] = useState<{ review: Review; reader: TrialReader }>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ message: string; retry?: SavedReview }>();
  const [refresh, reload] = useState(0);
  const [limit, more] = useState(10);
  const client = useRef<JavaReviewClient>();
  const request = useRef(0);
  useLayoutEffect(() => { onReadingChange?.(!!snapshot); }, [snapshot, onReadingChange]);
  useLayoutEffect(() => {
    let active = true;
    const current = () => active && !!owner && owner === getCurrentUserProfile().userId;
    setFailure(undefined); setReports(undefined);
    void (async () => {
      if (!current()) { setFailure({ message: '当前账号已切换，请退出试用。' }); return; }
      try {
        const remote = await api.javaReview(session, executor, workingDir, current);
        if (!current()) return;
        const list = await remote.list();
        if (!current()) return;
        if (list.reviews.some(saved => ![saved?.reviewId, saved?.base, saved?.head].every(s => typeof s === 'string' && s)
          || !Number.isFinite(saved.createdAt) || !Number.isSafeInteger(saved.total) || !Number.isSafeInteger(saved.affected))) {
          throw new Error('走查报告列表不完整，请重新读取。');
        }
        client.current = remote;
        setReports(list.reviews);
      } catch (reason) {
        if (current()) setFailure({ message: message(reason) });
      }
    })();
    return () => { active = false; client.current = undefined; ++request.current; };
  }, [session, executor, owner, workingDir, refresh]);

  const open = async (saved: SavedReview) => {
    const remote = client.current;
    if (!remote || loading || owner !== getCurrentUserProfile().userId) return;
    const ticket = ++request.current;
    const current = () => request.current === ticket && client.current === remote && owner === getCurrentUserProfile().userId;
    setFailure(undefined); setLoading(true);
    try {
      const review = await remote.get(saved.reviewId, current);
      if (!current()) return;
      // 工作区报告的列表摘要用 WORKTREE 标识，不能将它误当作提交哈希。
      const head = review.head.ref === 'WORKTREE' ? 'WORKTREE' : review.head.commit;
      if (review.reviewId !== saved.reviewId || review.base.commit !== saved.base || head !== saved.head
        || review.entries.length !== saved.total) throw new Error('执行端返回的报告与所选报告不符');
      setSnapshot({ review, reader: readerFor(remote, review, current) });
    } catch (reason) {
      if (current()) setFailure({ message: message(reason), retry: saved });
    } finally { if (current()) setLoading(false); }
  };
  const back = () => { ++request.current; setSnapshot(undefined); setLoading(false); };
  if (snapshot) return <ReviewViews key={snapshot.review.reviewId} review={snapshot.review} client={snapshot.reader} back={back} />;
  // 列表按创建时间倒序返回。仅展示摘要，点击具体报告后才读取其内容。
  const reportButton = (saved: SavedReview, latest: boolean) => {
    const date = new Date(saved.createdAt * 1000).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const versions = shortRef(saved.base) + ' → ' + shortRef(saved.head);
    return <button key={saved.reviewId} disabled={loading} title={versions} onClick={() => void open(saved)}
      style={{ ...link, ...row, width: '100%', justifyContent: 'space-between', padding: '8px 0', fontSize: 14 }}>
      <span>{latest ? '查看最近一次走查' : date}</span>
      <span style={{ color: muted, fontSize: 12 }}>{versions}</span>
    </button>;
  };
  return <div style={{ flex: '1 1 auto', overflow: 'auto', minHeight: 0 }}>
    <div style={{ maxWidth: 560, margin: '0 auto', padding: '14px 16px' }}>
      <div style={{ ...row, justifyContent: 'space-between', marginBottom: 6 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Java 走查 <span style={{ color: muted, fontSize: 12, fontWeight: 400 }}>只读</span></h2>
        {reports && <WorkflowButton tone="quiet" icon="refresh" aria-label="刷新列表" title="刷新列表"
          disabled={loading} onClick={() => reload(n => n + 1)} />}
      </div>
      {failure ? <div role="alert" style={{ ...row, marginBottom: 10 }}>
        <span style={{ color: red }}>{failure.message}</span>
        <Button onClick={() => failure.retry ? void open(failure.retry) : reload(n => n + 1)}>重试</Button>
      </div> : !reports ? <div role="status">读取当前会话的走查报告…</div>
        : !reports.length ? <div>当前会话还没有走查报告。<div style={{ color: muted, marginTop: 4 }}>请在左侧「扩展」下方打开「走查」，先做一次 Java 架构走查。</div></div>
        : loading && <div style={{ ...row, marginBottom: 10 }} role="status">
          正在读取报告…<Button onClick={back}>取消载入</Button>
        </div>}
      {reports?.[0] && <>
        {reportButton(reports[0], true)}
        {reports.length > 1 && <details style={{ marginTop: 12 }}>
          <summary style={{ cursor: 'pointer' }}>更早的报告（{reports.length - 1}）</summary>
          {reports.slice(1, limit + 1).map(saved => reportButton(saved, false))}
          {reports.length > limit + 1 && <Button style={{ marginTop: 8 }} onClick={() => more(n => n + 10)}>更多报告</Button>}
        </details>}
      </>}
      {children}
    </div>
  </div>;
};

const JavaReviewTrial: React.FC<Props> = props =>
  <div style={{ ...column, flex: '1 1 auto', fontSize: 13, lineHeight: 1.5, color: ink, background: paper, overflowWrap: 'anywhere' }}>
    <Reports key={JSON.stringify([props.owner, props.executor, props.session, props.workingDir])} {...props} />
  </div>;

export default JavaReviewTrial;
