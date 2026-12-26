import React, { useEffect, useMemo, useRef, useState } from 'react';
import { sides, type Entry, type JavaReviewClient, type Review, type Side } from '../../utils/javaReview';
import { uuid } from '../../utils/uuid';
import { Button, Code, accent, column, featureName, field, heading, ink, item, layer, line, link, muted, paper, red, row, section, sideName, tone } from './ui';

interface Props {
  review: Review; client: JavaReviewClient; entry?: Entry; method: string; mode: Side | 'both'; narrow: boolean;
  close: () => void; select: (id: string, side: Side, line: number, file?: string) => void;
}
interface Definition {
  id: string; language: 'java'; name: string; kind: string; enabled: boolean;
  minimum?: number; maximum?: number; target?: string;
}
interface Catalog {
  active: string; selected: string; fixed: string; definitions: Definition[];
  history: { revision: string; number: number; author: string; time: number; event: string; origin: string }[];
}
const statuses = { added: '新增', removed: '移除', changed: '变化', kept: '保留', unknown: '未知', absent: '未命中' };
type Change = keyof typeof statuses;
interface Hit {
  method: string; value: string; file: string; line: number; context?: string; anchor: string;
  path: string[]; scope: 'local' | 'downstream'; truncated: boolean;
}
interface Summary {
  local: number; downstream: number; unknown: boolean; present: boolean; values: string[]; evidence?: Hit[];
}
type Pair = Record<Side, Summary> & { status: Change };
interface Projection {
  supported: boolean; reason?: string; counts: Record<Change, number>; hits: Record<Side, number>; sources: Record<Side, number>;
  entries: (Pair & { id: string; label: string })[]; modules: (Pair & { name: string })[];
  focus?: Pair; total: number; offset: number;
}
const fields = { ...field, maxWidth: '100%', width: '100%', minWidth: 0, boxSizing: 'border-box' as const };
const boundaries: Record<string, string> = {
  CALL: '按完整声明签名统计已解析的调用点。反射、未解析的实现和运行时分派可能遗漏。',
  LOOP: '每个方法取显式循环的最大嵌套深度，平级循环不累加。上限 0 表示不限。',
  WRITE: '静态 SQL 写目标。动态 SQL 和不能解析的映射需复核。', READ: '静态 SQL 读目标。动态 SQL 和不能解析的映射需复核。',
  LOW_COMMENT: '至少 20 个非空行且注释行占比低于 10% 的方法。仅提示可读性。',
  COND: 'if、条件表达式、短路条件和 switch，按语法节点统计。',
  LOCK: 'synchronized 方法、语句块和部分 JDK 显式锁调用。', INNER: '嵌套类中的可执行方法，按方法标记。',
  PARALLEL: '可解析的 parallelStream 或 parallel 调用。实际并行度与调度未知。',
  CONCURRENT: '可解析的 JDK 并发 API，不能据此判断线程数或竞态。',
  QUEUE: '静态类型可识别的 JDK 队列调用。', CONVERT: '显式类型转换和部分已解析的 JDK 转换 API。',
  EXTERNAL: '部分已解析的 JDK 网络调用。自定义客户端需按签名补充。',
};
function describe(s: Summary): string {
  return (!s.present ? '无对应方法' : '本地 ' + s.local + ' · 下游 ' + s.downstream) + (s.unknown ? '（覆盖不全）' : '');
}
const Compare: React.FC<{ pair: Pair }> = ({ pair }) => <div style={{ ...column, gap: 2 }}>
  {sides.map(side => <div key={side} style={{ color: muted, fontSize: 12 }}>
    {sideName[side]} · {describe(pair[side])}
    {!!pair[side].values.length && <div style={{ color: ink }}><Code>{pair[side].values.join('、')}</Code></div>}
  </div>)}
</div>;

const Panel: React.FC<Props> = ({ review, client, method, entry, narrow, close, select, mode }) => {
  const [catalog, setCatalog] = useState<Catalog>();
  const [draft, setDraft] = useState<Definition[]>([]);
  const [key, setKey] = useState('write');
  const [result, setResult] = useState<Projection>();
  const [filter, setFilter] = useState('all');
  const [focus, setFocus] = useState(method || entry?.id || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<'publish' | 'restore'>();
  const revision = useRef(0);
  const signatures = useMemo(() => [...new Set(sides.flatMap(s => review[s].methods.map(m => m.id)))].sort(), [review]);
  const active = draft.find(d => d.id === key) || draft[0];
  const dirty = !!catalog && JSON.stringify(draft) !== JSON.stringify(catalog.definitions);
  const request = async <T,>(payload: object, done: (value: T) => void) => {
    const ticket = ++revision.current;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirm(undefined);
    try {
      const value = await client.extension<T>('features', review.reviewId, payload);
      if (ticket === revision.current) done(value);
    } catch (err) {
      if (ticket === revision.current) setError(err instanceof Error ? err.message : '请求失败');
    } finally {
      if (ticket === revision.current) setBusy(false);
    }
  };
  function load(op: 'state' | 'publish' | 'restore', selected?: string) {
    const payload = op === 'state' ? { op, revision: selected }
      : { op, expected: catalog?.active, requestId: uuid(), ...(op === 'restore' ? { revision: catalog?.selected } : { definitions: draft }) };
    void request<Catalog>(payload, v => {
      setCatalog(v); setDraft(v.definitions); setResult(undefined); setFilter('all');
      if (op !== 'state') setNotice('已保存新版本 ' + v.selected.slice(0, 8) + '。本报告仍使用固定清单。');
    });
  }
  useEffect(() => {
    load('state');
    return () => { revision.current++; };
  }, [client, review.reviewId]);
  function change(defs: Definition[], selectKey: string) {
    setDraft(defs); setKey(selectKey); setResult(undefined); setFilter('all');
    setConfirm(undefined); setNotice(''); setError('');
  }
  function edit(patch: Partial<Definition>) {
    change(draft.map(d => d.id === active.id ? { ...d, ...patch } : d), active.id);
  }
  function add(kind: string) {
    const id = uuid();
    const def: Definition = { id, language: 'java', enabled: true, kind, name: kind === 'CALL' ? '调用指定方法' : featureName(kind) };
    if (kind === 'CALL') def.target = focus || signatures[0] || '';
    if (kind === 'LOOP') { def.minimum = 1; def.maximum = 0; }
    change([...draft, def], id);
  }
  function project(status = 'all', offset = 0, current = focus) {
    void request<Projection>({ op: 'project', filter: status, offset, method: current, definition: active }, v => {
      setFilter(status); setResult(v); setFocus(current);
    });
  }
  const history = catalog?.history.find(x => x.revision === catalog.selected);
  return <div style={{ ...column, flex: 1, overflow: 'auto', background: paper, color: ink, overflowWrap: 'anywhere' }}>
    <div style={{ ...row, ...section, justifyContent: 'space-between' }}>
      <strong>特征清单 · Java</strong>
      <Button onClick={close}>返回走查</Button>
    </div>
    <div style={{ display: narrow ? 'block' : 'grid', gridTemplateColumns: 'minmax(250px, 30%) minmax(0, 1fr)', minHeight: 0, flex: 1 }}>
      <div style={{ ...section, ...column, gap: 9, overflowY: narrow ? undefined : 'auto', background: layer }}>
        {catalog && active && <>
          <label style={heading}>清单版本
            <select style={fields} disabled={busy || dirty} value={catalog.selected} onChange={e => load('state', e.target.value)}>
              {!catalog.history.some(h => h.revision === catalog.fixed) && <option value={catalog.fixed}>报告固定版本</option>}
              {catalog.history.map(h => <option key={h.revision} value={h.revision}>
                {h.number ? '第 ' + h.number + ' 版' : '内置'}{h.revision === catalog.fixed ? ' · 报告固定' : ''}{h.revision === catalog.active ? ' · 当前' : ''}
              </option>)}
            </select>
          </label>
          {history?.time ? <small style={{ color: muted }}>
            {new Date(history.time * 1000).toLocaleString()} · {history.author}
            {history.event === 'restore' && ' · 恢复自 ' + history.origin.slice(0, 8)}
          </small> : null}
          <label>选择特征{dirty && ' · 未发布'}
            <select style={fields} disabled={busy} value={active.id} onChange={e => change(draft, e.target.value)}>
              {draft.map(d => <option key={d.id} value={d.id}>{d.name}{!d.enabled && '（停用）'}</option>)}
            </select>
          </label>
          <fieldset disabled={busy} style={{ ...column, flexShrink: 0, padding: 0, gap: 8, border: 0, margin: 0 }}>
            <label>显示名称<input style={fields} maxLength={60} value={active.name} onChange={e => edit({ name: e.target.value })} /></label>
            {active.kind === 'CALL' && <label>目标方法签名
              <input style={fields} list={'targets-' + active.id} value={active.target || ''} onChange={e => edit({ target: e.target.value })}/>
              <datalist id={'targets-' + active.id}>{signatures.map(s => <option key={s} value={s} />)}</datalist>
            </label>}
            {active.kind === 'LOOP' && <div style={row}>
              {(['minimum', 'maximum'] as const).map(k => <label key={k} style={{ flex: 1 }}>{k === 'minimum' ? '最少层数' : '最多层数'}
                <input type="number" style={fields} min={k === 'minimum' ? 1 : 0} max={1000} value={active[k] ?? 0}
                  onChange={e => edit({ [k]: Number(e.target.value) })}/></label>)}
            </div>}
            <small style={{ color: muted }}>{boundaries[active.kind]}</small>
            <div style={row}>
              <label><input type="checkbox" checked={active.enabled} onChange={e => edit({ enabled: e.target.checked })}/> 启用</label>
              <Button disabled={draft.length === 1} onClick={() => change(draft.filter(d => d.id !== active.id), '')}>从草稿移除</Button>
            </div>
            <select aria-label="新增特征" style={fields} disabled={draft.length >= 64} value="" onChange={e => add(e.target.value)}>
              <option value="" disabled>＋ 新增特征</option>
              {Object.keys(boundaries).map(k => <option key={k} value={k}>{k === 'CALL' ? '调用指定方法' : featureName(k)}</option>)}
            </select>
            <Button disabled={!active.enabled} onClick={() => project()} style={{ background: tone, color: accent }}>试算两个版本</Button>
            <div style={row}>
              {dirty && <>
                <Button onClick={() => setConfirm('publish')}>发布清单</Button>
                <Button onClick={() => change(catalog.definitions, active.id)}>放弃草稿</Button>
              </>}
              {!dirty && catalog.selected !== catalog.active &&
                <Button onClick={() => setConfirm('restore')}>恢复为新版本</Button>}
            </div>
            {confirm && <div style={{ ...column, gap: 6, padding: 8, border: line }}>
              <span>将{confirm === 'restore' ? '所选历史清单' : '整个草稿'}保存为本会话的新版本，覆盖当前清单 {catalog.active.slice(0,8)}。历史报告保持原样。</span>
              <div style={row}>
                <Button onClick={() => load(confirm)}>确认保存</Button>
                <Button onClick={() => setConfirm(undefined)}>取消</Button>
              </div>
            </div>}
          </fieldset>
        </>}
        {busy && <span role="status">正在读取或计算…</span>}
        {notice && <span role="status">{notice}</span>}
        {error && <div role="alert" style={{ color: red }}>{error} <Button onClick={() => load('state')}>重新读取并放弃草稿</Button></div>}
      </div>
      {/* 结果按自然高度滚动，避免长列表把筛选和证据区收缩到互相遮挡。 */}
      <div style={{ minWidth: 0, minHeight: 0, overflowY: narrow ? undefined : 'auto' }}>
        {!result && <div style={{ ...section, color: muted }}>
          <div style={heading}>同一清单，比较基线与待审版本</div>
          选择特征并试算，查看受影响的入口和来源。试算仅读取本报告的静态证据，清单调整不改变规则结论。
        </div>}
        {result && !result.supported && <div style={section}>{result.reason}</div>}
        {result?.supported && <>
          <div style={{ ...section, ...column, gap: 7 }}>
            <strong>{active.name} · {dirty ? '草稿' : catalog?.selected === catalog?.fixed ? '报告固定版本' : '其他版本'}试算</strong>
            <div style={row}>已知命中入口 {result.hits.base} → {result.hits.head}　原始证据 {result.sources.base} → {result.sources.head}</div>
            <small style={{ color: muted }}>按来源去重，每项展示一条最短可达路径。覆盖不全时，命中数仅代表已知下限。</small>
            <div style={row}>
              <Button disabled={busy} aria-pressed={filter === 'all'} onClick={() => project()}>全部相关入口</Button>
              {(Object.keys(result.counts) as Change[]).map(k =>
                <Button key={k} disabled={busy} aria-pressed={filter === k} onClick={() => project(k)}>{statuses[k]} {result.counts[k]}</Button>)}
            </div>
          </div>
          <div style={section}>
            <label style={heading}>查看方法或入口的来源
              <select style={fields} value={focus} disabled={busy} onChange={e => project(filter, result.offset, e.target.value)}>
                <option value="">请选择方法</option>
                {signatures.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            {result.focus && <>
              <strong>{statuses[result.focus.status]}</strong>
              <Compare pair={result.focus}/>
              <div style={{ display: 'grid', gap: 8, gridTemplateColumns: narrow ? '1fr' : 'repeat(2,minmax(0,1fr))' }}>
                {(mode === 'head' ? ['head','base'] as const : sides).map(s => {
                  const summary = result.focus![s];
                  return <div key={s} style={{ minWidth: 0, paddingTop: 8 }}>
                    {(['local','downstream'] as const).map(group => !!summary[group] && <details key={group} open={summary[group] < 4}>
                      <summary style={{ cursor: 'pointer' }}>{sideName[s]} · {group === 'local' ? '本地' : '下游'} {summary[group]} 处{summary[group] > 40 && '（前 40 处）'}</summary>
                      {summary.evidence?.filter(v => v.scope === group).map(v => <div key={v.anchor} style={{ ...column, gap: 3, padding: '7px 0', borderBottom: line }}>
                        <Code>{v.truncated && '… → '}{v.path.join(' → ')}</Code>
                        <span>{v.value}</span>
                        {v.context && <Code>{v.context}</Code>}
                        <button style={link} onClick={() => select(v.method, s, v.line, v.file)}>{v.file} 第 {v.line} 行</button>
                      </div>)}
                    </details>)}
                  </div>;
                })}
              </div>
            </>}
          </div>
          {result.modules.length > 0 && <details style={section}>
            <summary style={{ cursor: 'pointer' }}>已划分模块 · {result.modules.length}</summary>
            {result.modules.map(m => <div key={m.name} style={{ padding: '6px 0' }}><strong>{m.name} · {statuses[m.status]}</strong><Compare pair={m}/></div>)}
          </details>}
          <div style={{ ...section, ...column, gap: 7 }}>
            <div style={heading}>相关入口 · {result.total}</div>
            {result.entries.map(e => <button key={e.id} style={{ ...item, background: focus === e.id ? tone : layer }}
              disabled={busy} onClick={() => project(filter, result.offset, e.id)}>
              <strong>{e.label} · {statuses[e.status]}</strong><Code>{e.id}</Code><Compare pair={e}/>
            </button>)}
            {result.total > 50 && <div style={row}>
              <Button disabled={busy || !result.offset} onClick={() => project(filter, result.offset - 50)}>上一页</Button>
              <span>{result.offset + 1}–{Math.min(result.total, result.offset + 50)}</span>
              <Button disabled={busy || result.offset + 50 >= result.total} onClick={() => project(filter, result.offset + 50)}>下一页</Button>
            </div>}
          </div>
        </>}
      </div>
    </div>
  </div>;
};

export const Features: React.FC<Props> = props => <Panel key={props.review.reviewId} {...props} />;
