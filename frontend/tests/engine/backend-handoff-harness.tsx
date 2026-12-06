import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../../src/components/ChatInput';
import { Sidebar } from '../../src/components/Sidebar';
import { BackendHandoffNotice } from '../../src/components/BackendHandoff';
import { api } from '../../src/api';

export function mountHandoffFixture() {
  const backends = [{ id: 'dsh', label: 'DSH', type: 'deepseek-harness' },
    { id: 'codex', label: 'Codex', type: 'codex-office' },
    { id: 'image', type: 'dashscope-image' }, { id: 'disabled', enabled: false }];
  const packet = { version: 1, includedMessages: 11, messageCount: 42, truncated: true, omittedAttachments: 2,
    notice: '完整记录保留在来源 Session。', workingDir: 'C:\\fixture',
    messages: [{ id: 'goal', role: 'user', text: '保留最初目标' }, { id: 'reply', role: 'assistant', text: '完成一部分', failed: true }],
    evidence: [{ name: 'exec', status: 'done', input: 'test', output: 'actual observation' }] };
  const source: any = { id: 'old', title: '来源任务', backendId: 'dsh', execKey: 'local', workingDir: 'C:/fixture', relationKind: 'task', parentSessionId: 'parent' };
  let next: any = { id: 'new', title: '来源任务', backendId: 'codex', execKey: 'local', workingDir: source.workingDir, handoffSourceId: 'old', createdAt: 2 };
  const f = { writes: [] as any[], switches: [] as any[], sidebar: (_v: boolean) => {}, reads: [] as string[], opens: [] as string[], gets: 0, previews: 0, sends: 0,
    mode: 'success', status: 'succeeded', focus: (_v: boolean) => {}, select: (_id: string) => {}, finish: () => {} };
  api.listSessionSkillCommands = async () => ({ status: 'ok', commands: [] }) as any;
  api.listSessions = async () => [source, next, { id: 'parent', title: '父任务', backendId: 'dsh', pinned: true, execKey: 'local' }];
  api.getBackends = async () => backends;
  api.listPrompts = async () => [];
  api.listSkills = async () => [];
  api.peekSessionMeta = id => id === 'old' ? source : next;
  api.followupSuggestionSettings = async () => ({ version: 1, enabled: false }) as any;
  api.sessionBackendHandoffPreview = async sid => { f.previews++; return { status: 'ok', fingerprint: 'frozen', packet,
    targets: sid === 'new' ? [{ id: 'old', backendId: 'dsh', title: '来源任务', checkpoint: 'old-rev' }] : [] }; };
  api.sessionBackendHandoffSwitch = async (sourceId, executor, dest, request) => {
    f.switches.push([sourceId, executor, dest, request.fingerprint, request.checkpoint]);
    Object.assign(source, { handoffIncomingId: sourceId, handoffIncomingTitle: '本次 Codex 来源', handoffSelectedAt: 1 });
    Object.assign(packet, { userNote: request.note });
    return { status: 'succeeded', session: source };
  };
  api.sessionBackendHandoffGet = async () => { f.gets++; return { status: 'ok', packet }; };
  api.sessionBackendHandoffCreate = async (sourceId, executor, request) => {
    f.writes.push({ sourceId, executor, ...request });
    if (f.mode === 'offline') throw Object.assign(new Error('节点离线，未提交'), { notSubmitted: true });
    next = { ...next, backendId: request.targetBackendId }; Object.assign(packet, { userNote: request.note });
    if (f.mode === 'unknown') throw new Error('lost reply');
    if (f.mode === 'delay') await new Promise<void>(resolve => { f.finish = resolve; });
    return { status: 'succeeded', session: next };
  };
  api.sessionBackendHandoffStatus = async (_source, _executor, request) => {
    f.reads.push(request);
    if (f.status === 'offline') throw new Error('offline status');
    return f.status === 'succeeded' ? { status: 'succeeded', session: next } : { status: f.status };
  };
  function Fixture() {
    const [selected, setSelected] = useState('old'), [active, setActive] = useState(true);
    const [sidebar, setSidebar] = useState(false), [switchRequest, setSwitchRequest] = useState(false);
    f.sidebar = value => { setSelected('new'); setSidebar(value); };
    f.focus = setActive; f.select = setSelected;
    const open = (id: string) => { f.opens.push(id); setSelected(id); };
    const session = selected === 'old' ? source : next;
    return <main onClick={() => setSelected(selected)} style={{ maxWidth: 900, margin: 'auto', padding: 8 }}>
      <h3 data-testid="selected" data-active={active}>{selected}</h3>
      {sidebar && <Sidebar activeSessionId={selected} activeExecKey="local" streamingSessions={new Set()} onNewSession={() => {}}
        onSelectSession={open} onSwitchBackend={id => { open(id); setSwitchRequest(true); }} />}
      {(session.handoffIncomingId || session.handoffSourceId) && <BackendHandoffNotice key={`${selected}:${session.handoffSelectedAt || ''}`} session={session} onOpenSession={open} />}
      <ChatInput key={selected} sessionId={selected} execKey="local" historyKey={`fixture:${selected}`} workingDir="C:\\fixture"
        backends={backends} activeBackendId={selected === 'old' ? 'dsh' : 'codex'} isStreaming={false} isFocused={active}
        backendHandoffEnabled backendSwitchRequested={switchRequest} onBackendSwitchOpened={() => setSwitchRequest(false)}
        onSend={() => { f.sends++; }} onAbort={() => {}} onOpenSession={open} />
    </main>;
  }
  (window as any).handoffFixture = f;
  createRoot(document.getElementById('root')!).render(<Fixture />);
}
