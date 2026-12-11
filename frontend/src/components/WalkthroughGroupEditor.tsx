import React, { useEffect, useMemo, useRef, useState } from 'react';
import { readCodeWalkGroups, saveCodeWalkGroups, type WalkReport } from '../utils/codeWalkthrough';
import type { JavaFlowDiff } from '../utils/javaFlowTypes';
import { applyWalkFlowGroups, moveWalkMembers, restoreWalkFlowGroups, suggestWalkFlowGroups, type WalkFlowGroup, type WalkFlowGrouping } from '../utils/walkFlowGroups';
import { uuid } from '../utils/uuid';

interface GroupState { model: WalkFlowGrouping; grouping: WalkFlowGrouping; revision: number; error: string; adjusted?: boolean }
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function useWalkFlowGroups(report: WalkReport, sessionId: string, execKey: string, workingDir: string, flow: JavaFlowDiff) {
  const model = useMemo(() => suggestWalkFlowGroups(report, flow), [report, flow]);
  const [state, setState] = useState<GroupState | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller; active.current = controller;
    const load = async () => {
      try {
        if (!report.savedId) throw new Error('本设备未保存此报告，无法保存模块分组。');
        const saved = await readCodeWalkGroups(sessionId, execKey, workingDir, report.savedId, signal);
        const restored = saved ? restoreWalkFlowGroups(model, saved.groups) : { grouping: model, adjusted: false };
        if (!signal.aborted) setState({ model, ...restored, revision: saved?.revision ?? 0, error: '' });
      } catch (error) {
        if (!signal.aborted) setState({ model, grouping: model, revision: 0, error: message(error) });
      }
    };
    void load();
    return () => controller.abort();
  }, [model, report.savedId, sessionId, execKey, workingDir]);
  const current = state?.model === model ? state : null;
  const save = async (draft: WalkFlowGroup[]) => {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || !current || current.error || !report.savedId) throw new Error('当前报告尚未就绪。');
    const grouping = applyWalkFlowGroups(model, draft);
    const revision = await saveCodeWalkGroups(sessionId, execKey, workingDir, report.savedId, grouping.groups, current.revision, signal);
    if (!signal.aborted) setState({ model, grouping, revision, error: '' });
  };
  const info = current?.adjusted ? '此次收录的步骤有变化。仍可定位的步骤沿用原分组，新增步骤可在「调整模块」中核对。' : '';
  return { grouping: current?.grouping ?? model, save, error: current?.error || info, ready: !!current && !current.error };
}

interface Props {
  grouping: WalkFlowGrouping;
  save: (groups: WalkFlowGroup[]) => Promise<void>;
  ready: boolean;
  error: string;
  renderSuggestions?: (draft: WalkFlowGroup[], replaceDraft: (groups: WalkFlowGroup[]) => void) => React.ReactNode;
}

const controlStyle: React.CSSProperties = { border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-sm, 3px)',
  color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)', padding: '4px 8px', font: 'inherit', minHeight: 30, maxWidth: '100%' };
const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' };
const mutedStyle: React.CSSProperties = { color: 'var(--theme-text-muted)', overflowWrap: 'anywhere' };

export const WalkthroughGroupEditor: React.FC<Props> = ({ grouping, ready, save, error, renderSuggestions }) => {
  const [draft, setDraft] = useState<WalkFlowGroup[] | null>(null);
  const [selected, setSelected] = useState(''), [checked, setChecked] = useState<string[]>([]);
  const [target, setTarget] = useState(''), [name, setName] = useState('');
  const [failure, setFailure] = useState(''), [saving, setSaving] = useState(false);
  const group = draft?.find(item => item.id === selected);
  const checkedIds = useMemo(() => new Set(checked), [checked]);
  const changeSelection = (id: string) => { setSelected(id); setChecked([]); setTarget(''); setName(''); setFailure(''); };
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setDraft(null); requestAnimationFrame(() => trigger.current?.focus()); };
  const replace = (groups: WalkFlowGroup[]) => {
    try {
      const normalized = applyWalkFlowGroups(grouping, groups).groups;
      setDraft(normalized); changeSelection(normalized[0]?.id ?? '');
    } catch (error) { setFailure(message(error)); }
  };
  const move = (destination: Pick<WalkFlowGroup, 'id' | 'label'>) => {
    if (!draft) return;
    setDraft(moveWalkMembers(draft, checked, destination)); changeSelection(destination.id);
  };
  const submit = async () => {
    if (!draft) return;
    setSaving(true); setFailure('');
    try { await save(draft); close(); }
    catch (error) { setFailure(message(error)); }
    finally { setSaving(false); }
  };
  return <div>
    {!draft && <button type="button" ref={trigger} style={controlStyle} disabled={!ready || !grouping.groups.length}
      onClick={() => { setDraft(grouping.groups); changeSelection(grouping.groups[0].id); }}>调整模块</button>}
    {error && <span role="status" style={mutedStyle}> {error}</span>}
    {draft && <section aria-label="调整模块" style={{ borderBlock: '1px solid var(--theme-border)', paddingBlock: 9, display: 'grid', gap: 8 }}>
      <strong>调整两版共用的模块</strong>
      <fieldset disabled={saving} style={{ display: 'grid', gap: 8, padding: 0, margin: 0, minWidth: 0, border: 0 }}>
        <label style={rowStyle}>选择模块
          <select style={controlStyle} value={selected} onChange={e => changeSelection(e.target.value)}>
            {draft.map(item => <option key={item.id} value={item.id}>{item.label} · {item.memberIds.length} 个步骤</option>)}
          </select>
        </label>
        {group && <>
          <label style={rowStyle}>模块名称
            <input style={controlStyle} value={group.label} maxLength={160}
              onChange={e => setDraft(draft.map(item => item.id === selected ? { ...item, label: e.target.value } : item))} />
          </label>
          <div style={rowStyle}><strong>归属步骤</strong>
            <button type="button" style={controlStyle} onClick={() => setChecked(checked.length === group.memberIds.length ? [] : [...group.memberIds])}>
              {checked.length === group.memberIds.length ? '取消全选' : '全选此模块'}</button>
          </div>
          <div style={{ maxHeight: 170, overflowY: 'auto', display: 'grid', gap: 4 }}>
            {group.memberIds.map(id => {
              const member = grouping.members.get(id)!;
              return <label key={id} style={{ display: 'flex', gap: 6, alignItems: 'baseline', overflowWrap: 'anywhere' }}>
                <input type="checkbox" aria-label={'选择步骤 ' + member.origin} checked={checkedIds.has(id)}
                  onChange={e => setChecked(e.target.checked ? [...checked, id] : checked.filter(value => value !== id))} />
                <span>{member.label} <small style={mutedStyle}>{member.origin}</small>
                  {member.groupReason && <small style={{ ...mutedStyle, display: 'block' }}>{member.groupReason}</small>}</span>
              </label>;
            })}
          </div>
          {draft.length > 1 && <div style={rowStyle}><label>合并到 <select style={controlStyle} value={target} onChange={e => setTarget(e.target.value)}>
            <option value="">选择目标模块</option>
            {draft.filter(item => item.id !== selected).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>
            <button type="button" style={controlStyle} disabled={!checked.length || !target}
              onClick={() => move(draft.find(item => item.id === target)!)}>移动所选步骤</button>
          </div>}
          {group.memberIds.length > 1 && <div style={rowStyle}><label>新模块名称 <input style={controlStyle} value={name}
            maxLength={160} onChange={e => setName(e.target.value)} /></label>
            <button type="button" style={controlStyle} disabled={!name.trim() || !checked.length || checked.length === group.memberIds.length}
              onClick={() => move({ id: 'manual:' + uuid(), label: name.trim() })}>拆成新模块</button>
          </div>}
        </>}
        {renderSuggestions?.(draft, replace)}
        {failure && <div role="alert">{failure}</div>}
        <div style={rowStyle}><button type="button" style={controlStyle} onClick={() => void submit()}>{saving ? '正在保存…' : '保存分组'}</button>
          <button type="button" style={controlStyle} onClick={close}>取消</button></div>
      </fieldset>
    </section>}
  </div>;
};
