import React, { useMemo, useState } from 'react';
import { flowSuggestionPacket, flowSuggestionPrompt, previewFlowSuggestion } from '../utils/flowGroupSuggestions';
import type { WalkReport } from '../utils/walkthroughStore';
import type { WalkFlowGroup, WalkFlowMember } from '../utils/walkFlowGroups';
import type { WalkthroughDraftResult } from '../utils/walkthroughQuestion';

interface Props {
  report: WalkReport; contextKey: string; members: Map<string, WalkFlowMember>; draft: WalkFlowGroup[];
  replaceDraft: (groups: WalkFlowGroup[]) => void; onAppend: (text: string) => WalkthroughDraftResult;
}
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 };
const control: React.CSSProperties = { font: 'inherit', color: 'var(--theme-text)', background: 'var(--theme-bg-secondary)',
  padding: '4px 8px', border: '1px solid var(--theme-border)', borderRadius: 3, maxWidth: '100%' };

const SuggestionForm: React.FC<Props> = ({ report, contextKey, members, draft, replaceDraft, onAppend }) => {
  const [scope, setScope] = useState('');
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const packet = useMemo(() => flowSuggestionPacket(report, contextKey, draft, members, scope), [report, contextKey, draft, members, scope]);
  const [preview, setPreview] = useState<{ data: ReturnType<typeof previewFlowSuggestion>; key: string } | null>(null);
  const visible = preview?.key === packet.review ? preview.data : null;
  const ask = () => {
    const result = onAppend(flowSuggestionPrompt(packet));
    setNotice(result.ok ? '问题已加入当前对话草稿。关闭走查后可编辑、选择模型并发送。' : result.reason);
  };
  const parse = () => {
    try {
      const data = previewFlowSuggestion(text, packet, draft);
      setPreview({ data, key: packet.review }); setNotice(data.proposed.length ? '' : '模型建议保留当前分组。');
    } catch (e) { setPreview(null); setNotice(e instanceof Error ? e.message : '无法读取这份建议。'); }
  };
  return <div style={{ display: 'grid', gap: 7, marginTop: 8 }}>
    <div style={row}><label>建议范围 <select style={control} value={scope} onChange={e => { setScope(e.target.value); setNotice(''); }}>
      <option value="">当前流程</option>{draft.map(g => <option key={g.id} value={g.id}>{g.label}</option>)}
    </select></label>
      <button type="button" style={control} disabled={!packet.entries.length} onClick={ask}>带到当前对话</button>
      <button type="button" style={control} disabled={!packet.entries.length} onClick={async () => {
        try { await navigator.clipboard.writeText(flowSuggestionPrompt(packet)); setNotice('分组问题已复制。'); }
        catch { setNotice('未能写入剪贴板。可使用「带到当前对话」。'); }
      }}>复制分组问题</button>
    </div>
    {packet.total > packet.entries.length && <span>本次提供 {packet.entries.length} / {packet.total} 个动作，优先包含有变化的成员。可缩小建议范围。</span>}
    <label>模型返回的分组建议<textarea style={{ ...control, display: 'block', width: '100%', boxSizing: 'border-box' }}
      rows={3} value={text} maxLength={64001} onChange={e => { setText(e.target.value); setPreview(null); setNotice(''); }}
      placeholder="粘贴模型返回的 JSON" /></label>
    <div style={row}><button type="button" style={control} disabled={!text.trim()} onClick={parse}>预览建议</button></div>
    {visible && visible.proposed.length > 0 && <div aria-label="分组建议预览">
      <ul style={{ margin: '4px 0 8px', paddingInlineStart: 22 }}>{visible.proposed.map(g =>
        <li key={g.id}><strong>{g.label}</strong> · {g.memberIds.map(id => members.get(id)?.label ?? id).join('、')}</li>)}</ul>
      <button type="button" style={control} onClick={() => {
        replaceDraft(visible.next); setPreview(null); setText(''); setNotice('已放入编辑草案，确认后可保存分组。');
      }}>采用到分组草案</button></div>}
    {notice && <span role="status">{notice}</span>}
  </div>;
};

export const FlowGroupSuggestions: React.FC<Props> = props => {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)} style={{ marginBlock: 8 }}>
    <summary style={{ cursor: 'pointer' }}>让 AI 建议分组</summary>
    {open && <SuggestionForm {...props} />}
  </details>;
};
