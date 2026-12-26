import React, { useMemo, useState } from 'react';
import { methodLabel, type JavaReviewClient, type Review } from '../../utils/javaReview';
import { causeSummary, defaults, outOfScope, trigger, type Calibration, type Glossary } from '../../utils/javaReviewBusiness';
import { uuid } from '../../utils/uuid';
import { accent, Button, column, field, heading, layer, line, link, muted, red, row, section } from './ui';

const titles = ['触发方式', '核心入口', '业务模块', '读写边界', '遗漏与意图'];
const prompts = ['这次要走查的功能由什么触发？', '哪些入口属于预期范围？谁会触发它？', '哪些方法一起完成一个业务步骤？',
  '这个入口允许读写哪些资源？', '还缺什么入口？哪些方法只保留作背景？'];
const scopes = { all: '全部', http: 'HTTP 接口', job: '定时任务', role: '角色动作', mixed: '混合触发' };
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(v => v !== id) : [...ids, id];
interface Props {
  client: JavaReviewClient; review: Review; glossary: Glossary; method: string;
  close: () => void; saved: (result: Glossary) => void;
}

export const CalibrationWizard: React.FC<Props> = ({ review, client, glossary, method, close, saved }) => {
  const [draft, set] = useState<Calibration>(() => glossary.data || defaults(review));
  const [page, setPage] = useState(0), [search, setSearch] = useState(''), [text, setText] = useState('');
  const [pick, setPick] = useState(method || review.entries[0]?.id || '');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const selected = review.entries.find(e => e.id === pick);
  const candidates = useMemo(() => [...new Set([...review.entries.map(e => e.id),
    ...review.head.methods.map(m => m.id), ...review.base.methods.map(m => m.id)])], [review]);
  const matches = candidates.filter(id => id.toLowerCase().includes(search.trim().toLowerCase()));
  const suggested = useMemo(() => causeSummary(review.entries), [review]);
  const extras = outOfScope(review.entries, draft);
  const update = (values: Partial<Calibration>) => set(d => ({ ...d, ...values }));
  const edit = (i: number, skip = false) => {
    const pending = draft.pending.filter(v => v !== titles[page]);
    if (skip) pending.push(titles[page]);
    update({ pending });
    setText(''); setSearch(''); setPage(i);
  };
  const add = () => {
    const name = text.trim();
    if (!name || !pick) return;
    if (page === 1) update({ roles: [...draft.roles, { name, entry: pick }] });
    if (page === 2) {
      const modules = draft.modules.filter(m => m.name !== name);
      const old = draft.modules.find(m => m.name === name);
      update({ modules: [...modules, { name, members: [...new Set([...(old?.members || []), pick])] }] });
    }
    if (page === 3) update({ boundaries: [...draft.boundaries.filter(b => b.entry !== pick), { entry: pick, note: name }] });
    if (page === 4) update({ exclusions: [...draft.exclusions.filter(e => e.id !== pick), { id: pick, reason: name }] });
    setText('');
  };
  const save = async (skip: boolean) => {
    setBusy(true); setError('');
    const data = { ...draft, pending: [...draft.pending.filter(v => v !== titles[4]), ...(skip ? [titles[4]] : [])] };
    try {
      const result = await client.extension<Glossary>('governance', review.reviewId, { op: 'save', requestId: uuid(), revision: glossary.revision, data });
      saved(result);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const placeholder = ['', '例如 运营人员导出报表', '例如 订单结算', '例如 仅查询，禁止写入缓存', '排除原因，仍保留全部分析证据'][page];
  return <div style={{ ...column, height: '100%' }}>
    <header style={{ ...section, ...row }}><strong>业务校准 · {page + 1} / 5</strong><span style={{ flex: 1 }} />
      <Button onClick={close}>关闭校准</Button></header>
    <div style={{ ...section, flex: 1, overflow: 'auto' }}>
      <div style={heading}>{titles.map((label, i) => <span key={label} style={{ color: page === i ? accent : muted }}>{i ? '  /  ' : ''}{label}</span>)}</div>
      <h3 style={{ margin: '12px 0' }}>{prompts[page]}</h3>
      {!page ? <>
        <p>识别出 {review.entries.filter(e => trigger(e.label) === 'http').length} 个 HTTP 入口、{review.entries.filter(e => trigger(e.label) === 'job').length} 个调度入口。校准范围只影响导览。</p>
        <div style={row}>{Object.entries(scopes).map(([scope, label]) => <Button key={scope} aria-pressed={scope === draft.scope}
          onClick={() => update({ scope: scope as Calibration['scope'] })}>{label}</Button>)}</div>
        <p style={{ color: muted }}>工具会保留未确认项、原始调用和规则结果。人工命名只用于解释静态路径。关闭窗口会丢弃未保存的编辑。</p>
      </> : <>
        {page === 1 && <div style={{ maxHeight: '26vh', overflow: 'auto' }}>
          {review.entries.filter(e => !['job', 'http'].includes(draft.scope) || trigger(e.label) === draft.scope).map(e =>
            <div key={e.id} style={row}><label><input type="checkbox" checked={draft.primary.includes(e.id)}
              onChange={() => { update({ primary: toggle(draft.primary, e.id) }); setPick(e.id); }} />{e.label} · {methodLabel(e.id)}</label></div>)}
        </div>}
        {page === 2 && <>
          <p style={{ color: muted }}>优先核对共用的变化方法。选择方法后输入模块名，或加入已有模块。一个方法可以服务多个功能。</p>
          {suggested.slice(0, 5).map(([id, entries]) => <div key={id}><button style={link} onClick={() => setPick(id)}>{id} · 关联 {entries.length} 个入口</button></div>)}
        </>}
        {page === 4 && <p>未关联到静态入口的变更方法有 {review.unreachedMethods?.length || 0} 个。可返回第二步补充手工入口。排除时请写明理由。</p>}
        <div style={{ ...column, background: layer, padding: 12, gap: 8, marginBlock: 10 }}>
          <input style={field} aria-label="检索方法" placeholder="按类名或签名查找，包括未关联方法" value={search} onChange={e => setSearch(e.target.value)} />
          <select aria-label="标注方法" style={{ ...field, width: '100%' }} value={pick} onChange={e => setPick(e.target.value)}>
            {pick && <option value={pick}>{pick}</option>}
            {matches.filter(id => id !== pick).slice(0, 200).map(id => <option key={id}>{id}</option>)}
          </select>
          {matches.length > 200 && <small>仅列前 200 项，可继续输入完整签名。</small>}
          {page === 1 && <Button onClick={() => update({ primary: toggle(draft.primary, pick) })}>{draft.primary.includes(pick) ? '移出核心入口' : '设为核心入口'}</Button>}
          {page === 3 && <div>{selected ? '待审可达读 ' + (selected.readsAfter.join('、') || '未检出') + ' · 写 ' + (selected.writesAfter.join('、') || '未检出')
            + (selected.coverageUnknown ? ' · 有解析缺口' : '') : '请选择入口查看其可达读写。'} 人工说明不会自动成为硬规则。</div>}
          <div style={row}><input style={{ ...field, flex: 1, minWidth: 0 }} value={text} placeholder={placeholder} aria-label={placeholder}
            onChange={e => setText(e.target.value)} maxLength={page <= 2 ? 100 : 1000} />
            <Button disabled={!pick || !text.trim()} onClick={add}>{['', '关联角色', '加入模块', '记录边界', '记录排除'][page]}</Button></div>
        </div>
      </>}
      {page === 4 && <label>变更意图<textarea placeholder="可粘贴 Spec 摘要、设计步骤或合并请求说明。上方核心入口用来核对影响范围。" style={{ ...field, display: 'block', width: '100%', minHeight: 60 }}
        maxLength={4000} value={draft.intent} onChange={e => update({ intent: e.target.value })}/></label>}
      <div style={{ ...heading, marginTop: 14 }}>人工标注预览 · {scopes[draft.scope]} · {draft.pending.length} 项待确认</div>
      {draft.primary.map(id => <div key={id} style={row}>{id}<button style={link} onClick={() => update({ primary: toggle(draft.primary, id) })}>移出</button></div>)}
      {draft.roles.map((r, i) => <div key={i} style={row}>{r.name} → {r.entry}<button style={link} onClick={() => update({ roles: draft.roles.filter(v => v !== r) })}>移除</button></div>)}
      {draft.modules.map(m => <div key={m.name} style={{ borderTop: line, paddingBlock: 5 }}><strong>{m.name}</strong>
        {page === 2 && !m.members.includes(pick) && <button style={link} onClick={() => update({ modules: draft.modules.map(v => v === m ? { ...m, members: [...m.members, pick] } : v) })}> ＋ 加入所选方法</button>}
        {m.members.map(id => <div key={id} style={row}>{id}<button style={link}
          onClick={() => update({ modules: draft.modules.map(v => v === m ? { ...m, members: toggle(m.members, id) } : v).filter(v => v.members.length) })}>移除</button></div>)}</div>)}
      {draft.boundaries.map((b, i) => <div key={i} style={row}>{b.entry} · {b.note}<button style={link} onClick={() => update({ boundaries: draft.boundaries.filter(v => v !== b) })}>移除</button></div>)}
      {draft.exclusions.map((e, i) => <div key={i} style={row}>背景 · {e.id} · {e.reason}<button style={link} onClick={() => update({ exclusions: draft.exclusions.filter(v => v !== e) })}>恢复</button></div>)}
      {!!extras.length && <p>核心范围外另有 {extras.length} 个受影响入口，仍会展示。</p>}
    </div>
    {error && <div role="alert" style={{ color: red }}>{error}</div>}
    <div style={{ ...section, ...row }}>
      <Button disabled={!page || busy} onClick={() => { setText(''); setPage(page - 1); }}>上一步</Button>
      <span style={{ flex: 1 }} />
      <Button disabled={busy} onClick={() => page === 4 ? void save(true) : edit(page + 1, true)}>{page === 4 ? '标为待确认并保存' : '暂时跳过'}</Button>
      <Button disabled={busy || !!text.trim()} title={text.trim() ? '请先添加或清空输入内容' : ''} onClick={() => page === 4 ? void save(false) : edit(page + 1)}>{page === 4 ? '保存本地校准' : '下一步'}</Button>
    </div>
  </div>;
};
