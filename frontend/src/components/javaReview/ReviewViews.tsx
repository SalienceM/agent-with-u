import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AppModalVisibilityContext, WorkbenchInteractionContext } from '../AppModalPortal';
import { ReviewDirectoryHost } from './ReviewWorkspaceContext';
import { methodLabel, shortRef, sides, type JavaReviewClient, type Review, type Side } from '../../utils/javaReview';
import { fileLocation, followCall, lineLocation, methodChoices, reviewProject, type Location } from '../../utils/javaReviewOverview';
import { javaReviewAttention, type ReviewAttentionSink, type ReviewSource } from '../../utils/javaReviewAttention';
import { CallPath, ProcessingFlow } from './ProcessingFlow';
import { ReviewDirectory } from './ReviewDirectory';
import { Source } from './Source';
import { canReindent } from './reviewCode';
import { useReviewChanges } from './useReviewChanges';
import { accent, column, field, ink, line, link, muted, paper, row } from './ui';

export type TrialReader = Pick<JavaReviewClient, 'source'>;
interface Props {
  review: Review;
  client: TrialReader;
  onAttentionChange?: ReviewAttentionSink;
  example?: string;
  back?: () => void;
  backLabel?: string;
  snapshot?: Record<Side, Record<string, string>>;
}
const tab = (active: boolean): React.CSSProperties => ({ ...link, padding: '6px 2px 5px', fontSize: 12,
  borderRadius: 0, color: active ? accent : muted, borderBottom: '2px solid ' + (active ? accent : 'transparent') });
const shortened: React.CSSProperties = { whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', minWidth: 0 };

export const ReviewViews: React.FC<Props> = ({ review, client, onAttentionChange, example, back, backLabel, snapshot }) => {
  const sidebar = useContext(ReviewDirectoryHost);
  const visible = useContext(AppModalVisibilityContext);
  const frozen = useContext(WorkbenchInteractionContext);
  const inventory = useMemo(() => reviewProject(review), [review]);
  const [point, select] = useState(inventory.initial);
  const [path, setPath] = useState(() => point?.method ? [point.method] : []);
  const [flow, setFlow] = useState(false);
  const [indent, setIndent] = useState(0);
  const [browse, setBrowse] = useState(false);
  const [changesOnly, setChangesOnly] = useState(inventory.changes.length > 0 || inventory.formatOnly.size > 0);
  const reviewingChanges = changesOnly && !flow;
  const file = point?.file || '';
  const { project, compared, remaining, unknown, counts, observe } = useReviewChanges(inventory, review, client,
    reviewingChanges && visible && !frozen && !snapshot, file);
  const [width, resize] = useState(() => snapshot ? 1100 : window.innerWidth);
  const host = useRef<HTMLDivElement>(null);
  const outsideList = reviewingChanges && !project.changed.has(file);
  const onFocusChange = useMemo(() => {
    if (!onAttentionChange || !visible || frozen || !point || outsideList) return;
    const focus = { review, project: inventory, point, path, flow };
    return (source: ReviewSource | null) => onAttentionChange(source && javaReviewAttention(focus, source));
  }, [onAttentionChange, visible, frozen, point, outsideList, review, inventory, path, flow]);
  // 过滤掉当前文件后，右侧不能继续展示它。只在没有有效选择时定位，后续结果不抢焦点。
  useEffect(() => {
    if (!outsideList || !visible || frozen) return;
    const next = project.changes.find(path => path > file && !unknown.has(path))
      ?? project.changes.find(path => !unknown.has(path));
    if (!next) return;
    const location = fileLocation(project, next);
    select(location);
    setPath(location.method ? [location.method] : []);
  }, [outsideList, project, file, visible, frozen, unknown]);
  const version = flow ? point?.side : undefined;
  const choices = useMemo(() => methodChoices(project, file, version), [project, file, version]);
  const methods = useMemo(() => {
    const seen = new Set<string>(), repeats = new Set<string>();
    for (const p of choices) {
      const label = methodLabel(p.method);
      if (seen.has(label)) repeats.add(label);
      seen.add(label);
    }
    return choices.map(p => repeats.has(methodLabel(p.method)) ? p.method : methodLabel(p.method));
  }, [choices]);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) resize(entry.contentRect.width);
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const compact = width < 760;
  const overlay = compact && !sidebar && browse;
  const versions = shortRef(review.base.commit) + ' → ' + (review.head.ref === 'WORKTREE'
    ? '工作区快照 ' + shortRef(review.head.id) : shortRef(review.head.commit));
  const same = review.base.id === review.head.id;
  const go = (next: Location, trail?: string[]) => {
    const unchanged = next.method === point?.method && next.side === point?.side && next.file === file;
    setBrowse(false);
    if (next.file !== file && !project.changed.has(next.file)) setChangesOnly(false);
    select(next);
    setPath(trail ?? (unchanged ? path : next.method ? [next.method] : []));
  };
  const move = (id: string, direction: 'caller' | 'target' | 'path', at?: number) => {
    if (!point) return;
    const side = point.side, method = project[side].methods.get(id);
    const trail = direction === 'path' ? path : followCall(project, point, path, id, direction === 'caller');
    if (!method || !trail?.includes(id)) return;
    const next = trail[trail.indexOf(id) + 1];
    const sites = method.calls.filter(call => call.target === next);
    go({ method: id, file: method.file, side, line: at ?? (sites.length === 1 ? sites[0].line : method.line) }, trail);
  };
  const switchSide = (side: Side) => {
    if (!point || side === point.side) return;
    const method = project[side].methods.get(point.method);
    go(method && method.file === file ? { file, side, method: method.id, line: method.line } : fileLocation(project, file, side));
  };

  const tree = <ReviewDirectory project={project} file={file} changesOnly={changesOnly}
    changeView={changes => { setChangesOnly(changes); if (changes) setFlow(false); }}
    remaining={remaining} unknown={unknown} counts={counts} observe={observe}
    docked={!!sidebar} compact={compact} hidden={!sidebar && compact && !browse}
    open={next => {
      setBrowse(false);
      if (changesOnly) setFlow(false);
      if (next !== file) go(fileLocation(project, next, changesOnly ? undefined : version));
    }} />;
  return <div ref={host} style={{ ...column, flex: 1, color: ink, background: paper, overflowWrap: 'anywhere', fontSize: 12, lineHeight: '16px' }}>
    <div style={{ ...row, paddingInline: 10, borderBottom: line, columnGap: 12, rowGap: 0 }}>
      {compact && !sidebar && <button style={link} aria-expanded={browse}
        onClick={() => setBrowse(!browse)}>{browse ? '收起' : changesOnly ? '变更 ' + project.changes.length : '工程目录'}</button>}
      <button style={tab(!flow)} aria-pressed={!flow} onClick={() => { setFlow(false); setBrowse(false); }}>Diff</button>
      <button style={tab(flow)} aria-pressed={flow} onClick={() => {
        setFlow(true); setBrowse(false); setChangesOnly(false);
      }}>处理流</button>
      {!compact && <span style={{ ...shortened, color: muted, fontSize: 12 }}>{example || versions}</span>}
      <span style={{ flex: 1 }} />
      {back && <button style={link} onClick={back}>{backLabel || '切换报告'}</button>}
    </div>
    {compact && <div style={{ ...shortened, color: muted, fontSize: 12, padding: '4px 12px' }}>{example || versions}</div>}
    <div style={{ display: 'flex', minHeight: 0, flex: 1 }}>
      {sidebar ? createPortal(<div hidden={!visible} {...(frozen ? { inert: '' } : {})}
        style={{ ...column, flex: 1, display: visible ? 'flex' : 'none' }}>{tree}</div>, sidebar) : tree}
      <section aria-label="代码走查" style={{ ...column, flex: 1, display: overlay ? 'none' : 'flex' }}>
        {outsideList || !point ? <div role="status" style={{ color: muted, padding: 20, margin: 'auto' }}>
          {!outsideList ? project.files.length ? '请从工程目录选择文件' : same ? '两侧是同一份代码' : '报告中没有可查看的文件。'
            : remaining || project.changes.length > unknown.size ? '正在核对变更…'
            : unknown.size ? '部分文件未能核对，请从列表选择文件' : '没有正文改动'}
        </div>
          : <>
            <header style={{ ...row, padding: '3px 9px', gap: 6, borderBottom: line, minHeight: 25 }}>
              <strong title={file} style={{ ...shortened, flex: '1 1 130px', fontWeight: 500, direction: 'rtl', textAlign: 'left' }}>
                <bdi>{file}</bdi>
              </strong>
              <select aria-label="源码缩进" value={indent} onChange={e => setIndent(Number(e.target.value))}
                title={canReindent(file) ? '按语法调整显示缩进，保留原始源码与行号' : '调整 Tab 宽度和缩进引导线，保留原始空格'}
                style={{ ...field, width: 'auto', padding: '2px 4px', fontSize: 12 }}>
                <option value={0}>原始缩进</option>
                {[2, 4, 8].map(n => <option value={n} key={n}>{canReindent(file) ? '缩进' : 'Tab'} {n} 格</option>)}
              </select>
              {(choices.length > 1 || choices.length && !point.method) ? <select aria-label="选择方法" title={point.method}
                style={{ ...field, maxWidth: compact ? '58%' : '40%', minWidth: 0, width: 'auto', padding: '2px 4px', fontSize: 12 }}
                value={point.method} onChange={e => {
                  const target = choices.find(choice => choice.method === e.target.value);
                  if (target) go(target);
                }}>
                {!point.method && <option value="" disabled>选择方法</option>}
                {choices.map((p, i) => <option key={p.method} value={p.method}>{methods[i]}</option>)}
              </select> : !flow && path.length < 2 && point.method && <span style={{ ...shortened, color: muted }} title={point.method}>{methodLabel(point.method)}</span>}
              {flow && !same && <div style={{ ...row, gap: 12 }}>{sides.map(side =>
                <button key={side} style={{ ...link, color: point.side === side ? accent : muted }} aria-pressed={point.side === side}
                  onClick={() => switchSide(side)}>{side === 'base' ? '改动前' : '改动后'}</button>)}</div>}
            </header>
            {!!path.length && (flow || path.length > 1) && <CallPath point={point} path={path} move={move}/>}
            {flow && <ProcessingFlow key={point.side} project={project} point={point} move={move} />}
            <Source key={file} client={client} reviewId={review.reviewId} point={point} flow={flow} indent={indent}
              onCompared={compared} changesOnly={reviewingChanges} onFocusChange={onFocusChange}
              narrow={width - (!sidebar && !compact ? Math.max(190, width * .18) : 0) < 640}
              select={origin => go(lineLocation(project, origin, point.method))}
              snapshot={snapshot && { base: snapshot.base[file] ?? null, head: snapshot.head[file] ?? null }} />
          </>}
      </section>
    </div>
  </div>;
};
