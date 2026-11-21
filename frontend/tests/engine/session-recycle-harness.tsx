import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../src/api';
import { TrashedSessionNotice } from '../../src/components/TrashedSessionNotice';

export function mountRecycleFixture() {
  const session = { id: 'original', title: '保留原会话', execKey: 'remote-owning-node', isTrashed: true,
    isArchived: true, trashRevision: 1, messages: ['历史消息仍在'] };
  const f = { session, mode: 'success', writes: [] as any[], reads: [] as any[], change: () => {} };
  (window as any).recycleFixture = f;
  api.sessionTrashRestore = async (id, revision, request, executor) => {
    f.writes.push({ id, revision, request, executor });
    if (f.mode === 'offline') throw Object.assign(Error('所属节点离线，未提交'), { notSubmitted: true });
    if (f.mode === 'unknown') throw Error('reply lost');
    session.isTrashed = false; session.trashRevision++;
    f.change();
    return { status: 'ok', session };
  };
  api.sessionTrashStatus = async (id, executor) => {
    f.reads.push({ id, executor });
    if (f.mode === 'pending') return { status: 'pending', session };
    return { status: 'ok', session };
  };
  function Fixture() {
    const [, update] = useState(0);
    f.change = () => update(x => x + 1);
    return <main style={{ maxWidth: 720, margin: '30px auto' }}>
      <p>{session.messages[0]}</p>
      {session.isTrashed ? <TrashedSessionNotice session={session} /> : <p>已恢复原会话 · 仍已归档</p>}
    </main>;
  }
  createRoot(document.getElementById('root')!).render(<Fixture />);
}
