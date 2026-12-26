import React, { useState } from 'react';
import { methodLabel } from '../../utils/javaReview';
import { directCalls, type Location, type Project } from '../../utils/javaReviewOverview';
import { accent, ink, line, link, muted, row } from './ui';

interface Props {
  project: Project;
  point: Location;
  path: string[];
  move: (id: string, direction: 'caller' | 'target' | 'path', line?: number) => void;
}

type Call = { id: string; line: number; context?: string; entry?: string };
const Choices: React.FC<{ name: string; calls: Call[]; choose: (call: Call) => void }> = ({ name, calls, choose }) => {
  const [count, more] = useState(5);
  return <section aria-label={name} style={{ flex: '1 1 145px', minWidth: 0 }}>
    <div style={{ fontSize: 12, color: muted, marginBottom: 3 }}>{name === '调用方' ? '谁调用它' : '它调用谁'}</div>
    {!calls.length && <span style={{ color: muted }}>未识别到</span>}
    {calls.slice(0, count).map((call, i) => <button key={i} style={{ ...link, ...row, width: '100%', flexDirection: 'row',
      color: ink, gap: 6, borderRadius: 0, paddingBlock: 2 }} title={[call.id, call.context].filter(Boolean).join('\n')} onClick={() => choose(call)}>
      <span style={{ overflowWrap: 'anywhere', color: accent }}>{methodLabel(call.id)}</span>
      <span style={{ fontSize: 12, color: muted }}>L{call.line}</span>
      {call.entry && <span style={{ fontSize: 12, color: muted }}>{call.entry}</span>}
    </button>)}
    {calls.length > count && <button style={link} onClick={() => more(n => n + 20)}>更多调用</button>}
  </section>;
};

export const CallPath: React.FC<Omit<Props, 'project'>> = ({ point, path, move }) =>
  <nav aria-label="已走路径" style={{ ...row, padding: '3px 10px', overflow: 'auto', maxHeight: '18%' }}>
    {path.map((id, i) => <React.Fragment key={id}>
      {!!i && <span style={{ color: muted }}>→</span>}
      <button aria-current={id === point.method ? 'step' : undefined} title={id} onClick={() => move(id, 'path')}
        style={{ ...link, fontWeight: id === point.method ? 600 : 400, color: id === point.method ? ink : accent, fontSize: 12 }}>
        {methodLabel(id)}
      </button>
    </React.Fragment>)}
  </nav>;

export const ProcessingFlow: React.FC<Omit<Props, 'path'>> = ({ project, point, move }) => {
  const links = directCalls(project, point);
  if (!links) return <p style={{ margin: 14, color: muted }}>
    {project[point.side].methodsByFile.has(point.file) ? '在上方选择方法，或点击方法内的行号。' : '这个版本没有识别到方法。'}
  </p>;
  const { callers, calls, partial } = links;
  return <div style={{ padding: '0 10px 5px', borderBottom: line, overflow: 'auto', maxHeight: '32%', flexShrink: 0 }}>
    <div key={point.method} style={{ ...row, alignItems: 'flex-start', gap: 14 }}>
      <Choices name="调用方" calls={callers} choose={c => move(c.id, 'caller', c.line)} />
      <Choices name="调用方法" calls={calls} choose={c => move(c.id, 'target')} />
    </div>
    {partial &&
      <div style={{ color: muted, fontSize: 12, marginTop: 5 }}>部分调用未解析，路径可能不完整。</div>}
  </div>;
};
