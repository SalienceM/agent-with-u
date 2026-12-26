import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { isTrialFilePath, staticTrialFrame, trialFrame, trialSnapshot } from '../utils/developmentFileTrial';
import { uuid } from '../utils/uuid';
import { WorkbenchButton, workbenchNoticeStyle } from './WorkbenchChrome';
import { WorkflowButton } from './WorkflowControls';

interface Props {
  session: string;
  executor: string;
  workingDir: string;
  owner: string;
  path: string;
  previousPath?: string;
  close: () => void;
}

type LoadState = { status: 'loading' } | { status: 'error'; message: string }
  | { status: 'ready'; snapshot: ReturnType<typeof trialSnapshot> };

const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', minWidth: 0 };

const FileVersion: React.FC<Props> = ({ session, executor, workingDir, owner, path }) => {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [srcDoc, setSrcDoc] = useState('');
  const preview = React.useMemo(() => load.status === 'ready' && !srcDoc ? staticTrialFrame(load.snapshot.html) : '', [load, srcDoc]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const read = async () => {
      const client = await api.workspaceDocuments(session, executor, workingDir, () => active);
      if (!active) return;
      if (!client.supported) throw new Error('当前执行端不支持安全读取试用文件。');
      const { target, identity } = client;
      if (target.session !== session || target.executor !== executor || target.workingDir !== workingDir
          || target.user !== owner || identity.ownerId !== owner || identity.sessionId !== session) {
        throw new Error('试用所属工作区已变化。');
      }
      // preview 模式只返回 256 KiB。完整读取也不调用任何文档写入接口。
      const result = await client.read(path, uuid());
      if (active) setLoad({ status: 'ready', snapshot: trialSnapshot(result) });
    };
    void read().catch(error => {
      if (active) setLoad({ status: 'error', message: error instanceof Error ? error.message : '无法读取试用文件' });
    });
    return () => { active = false; };
  }, [session, executor, workingDir, owner, path, revision]);
  return <>
    {(srcDoc || load.status === 'error') && <div style={{ ...workbenchNoticeStyle, ...row, flexWrap: 'nowrap' }}>
      <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={[workingDir, path, load.status === 'ready' && load.snapshot.hash].filter(Boolean).join('\n')}>
        {path.split('/').pop()}
      </span>
      <WorkflowButton tone="quiet" icon="refresh" style={{ flexShrink: 0 }} onClick={() => {
        setSrcDoc(''); setLoad({ status: 'loading' }); setRevision(n => n + 1);
      }}>重新加载</WorkflowButton>
    </div>}
    {load.status === 'loading' && <div role="status" style={workbenchNoticeStyle}>正在读取试用文件…</div>}
    {load.status === 'error' && <div role="alert" style={workbenchNoticeStyle}>试用文件读取失败。{load.message}</div>}
    {load.status === 'ready' && (srcDoc || preview
      ? <>
        {preview && <div style={{ ...workbenchNoticeStyle, ...row }}>
          <span title={load.snapshot.hash} style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{path} · 仅为可信文件启用脚本</span>
          <WorkflowButton onClick={() => setSrcDoc(trialFrame(load.snapshot.html))}>启用页面脚本</WorkflowButton>
        </div>}
        <iframe key={srcDoc ? 'active' : 'static'} title={srcDoc ? '离线试用' : '静态试用'} sandbox={srcDoc ? 'allow-scripts' : ''}
        referrerPolicy="no-referrer" srcDoc={srcDoc || preview}
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
        style={{ display: 'block', border: 0, flex: 1, width: '100%', minHeight: 0, background: 'white' }} />
      </>
      : <div style={{ padding: 22, overflow: 'auto', margin: 'auto', maxWidth: 460, textAlign: 'center', overflowWrap: 'anywhere' }}>
        <strong style={{ fontSize: 17 }}>打开离线试用</strong>
        <div title={load.snapshot.hash} style={{ color: 'var(--theme-text-muted)', marginTop: 6 }}>{path}</div>
        <p>页面与聊天隔离。请只为信任的文件启用脚本。</p>
        <WorkflowButton tone="primary" onClick={() => setSrcDoc(trialFrame(load.snapshot.html))}>启用页面脚本</WorkflowButton>
      </div>)}
  </>;
};

const Versions: React.FC<Props> = props => {
  const [selected, select] = useState<'new' | 'old'>('new');
  const [visitedOld, setVisitedOld] = useState(false);
  const versionPane = (path: string, version: 'new' | 'old') =>
    <div style={{ display: selected === version ? 'flex' : 'none', flexDirection: 'column', minHeight: 0, minWidth: 0, flex: 1 }}>
      <FileVersion {...props} path={path} />
    </div>;
  return <>
    {props.previousPath && <div style={{ ...workbenchNoticeStyle, ...row }} role="group" aria-label="试用版本">
      <WorkbenchButton aria-pressed={selected === 'new'} onClick={() => select('new')}>新版</WorkbenchButton>
      <WorkbenchButton aria-pressed={selected === 'old'} onClick={() => { setVisitedOld(true); select('old'); }}>原版</WorkbenchButton>
    </div>}
    {/* 仅在明确选择后读取原版。两侧分别确认，切换时保留当前页面交互。 */}
    {versionPane(props.path, 'new')}
    {props.previousPath && visitedOld && versionPane(props.previousPath, 'old')}
  </>;
};

const DevelopmentFileTrial: React.FC<Props> = props => {
  const { path, previousPath, owner, executor, session, workingDir } = props;
  if (![owner, executor, session, workingDir].every(value => value?.trim())) {
    return <div role="alert" style={workbenchNoticeStyle}>无法确认当前工作区，请重新打开会话。</div>;
  }
  if (!isTrialFilePath(path) || (previousPath !== undefined && (!isTrialFilePath(previousPath) || previousPath === path))) {
    return <div role="alert" style={workbenchNoticeStyle}>试用文件路径无效。请使用当前工作区内的 .awu-trial.html 文件。</div>;
  }
  return <Versions key={JSON.stringify([owner, executor, session, workingDir, path, previousPath])} {...props} />;
};

export default DevelopmentFileTrial;
