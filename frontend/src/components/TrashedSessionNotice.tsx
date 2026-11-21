import React, { useRef, useState } from 'react';
import { api } from '../api';
import { uuid } from '../utils/uuid';
import { WorkflowButton } from './WorkflowControls';

export const TrashedSessionNotice: React.FC<{ session: any }> = ({ session }) => {
  const [busy, setBusy] = useState(false), [unknown, setUnknown] = useState(false), [error, setError] = useState('');
  const request = useRef<{ id: string; revision: number }>();
  const restore = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      request.current ||= { id: uuid(), revision: session.trashRevision || 0 };
      const result = unknown ? await api.sessionTrashStatus(session.id, session.execKey)
        : await api.sessionTrashRestore(session.id, request.current.revision, request.current.id, session.execKey);
      if (result.status === 'pending') { setUnknown(true); setError('操作仍在核对中，请稍后查询。'); return; }
      if (result.status === 'conflict') {
        await api.sessionTrashStatus(session.id, session.execKey);
        setError(result.message || '状态已变化，请核对后重试。');
      } else if (result.status !== 'ok') setError(result.message || '恢复未成功。');
      else if (result.session?.isTrashed) setError('会话仍在回收站，可再次点击恢复。');
      setUnknown(false); request.current = undefined;
    } catch (cause: any) {
      setUnknown(!cause?.notSubmitted && !cause?.serverRejected);
      setError(cause?.notSubmitted || cause?.serverRejected ? cause.message : '恢复结果未确认，请核对状态；不会自动重复提交。');
    } finally { setBusy(false); }
  };
  return <section aria-label="回收站会话" style={{ padding: '16px 18px', borderTop: '1px solid var(--theme-border)', fontSize: 13 }}>
    <strong>此会话在回收站中</strong>
    <p>聊天记录、原生会话和工作目录已保留。恢复后可继续使用；队列、定时和 LOOP 自动执行需要手动重新开启。</p>
    {session.isArchived && <p>原会话已归档，恢复后仍为归档状态。</p>}
    <WorkflowButton disabled={busy} onClick={() => void restore()}>{busy ? '正在核对…' : unknown ? '核对恢复状态' : '恢复会话'}</WorkflowButton>
    {error && <p role="alert">{error}</p>}
  </section>;
};
