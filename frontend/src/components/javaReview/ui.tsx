import React from 'react';
import { WorkbenchButton, workbenchFieldStyle } from '../WorkbenchChrome';
import { addedWrites, type Entry, type Side } from '../../utils/javaReview';

export const paper = 'var(--theme-panel-solid, var(--theme-bg, #171d28))';
export const layer = 'var(--theme-sidebar-solid, var(--theme-bg-secondary, #202838))';
export const ink = 'var(--theme-text, #e4eafa)';
export const line = '1px solid var(--theme-border, #374256)';
export const accent = 'var(--theme-accent, #79b7ff)';
export const tone = 'var(--theme-accent-bg, rgba(96,165,250,.13))';
export const muted = 'color-mix(in srgb, ' + ink + ' 73%, ' + paper + ')';
export const red = 'color-mix(in srgb, #f05252 70%, ' + ink + ')';
export const green = 'color-mix(in srgb, #18aa88 70%, ' + ink + ')';
export const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 };
export const column: React.CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 };
export const heading: React.CSSProperties = { color: muted, fontWeight: 600, fontSize: 12, marginBottom: 7 };
export const section: React.CSSProperties = { padding: '14px 16px', borderBottom: line, minWidth: 0 };
export const field: React.CSSProperties = { ...workbenchFieldStyle, color: ink, border: line, background: paper, borderRadius: 6 };
export const item: React.CSSProperties = { ...column, background: paper, color: ink, border: line, padding: '9px 11px', width: '100%', textAlign: 'left',
  font: 'inherit', cursor: 'pointer', borderRadius: 7, gap: 2, overflowWrap: 'anywhere', boxSizing: 'border-box' };
export const link: React.CSSProperties = { ...item, background: 'transparent', color: accent, border: 'none', padding: '4px 0', display: 'inline', width: 'auto' };
export const Button: typeof WorkbenchButton = ({ style, ...props }) => {
  const active = props['aria-pressed'] === true;
  return <WorkbenchButton {...props} style={{ border: line, borderRadius: 6, color: ink, background: layer,
    ...(active ? { borderColor: accent, background: tone, color: accent, fontWeight: 600 } : {}), ...style }} />;
};
export const sideName: Record<Side, string> = { base: '基线', head: '待审' };
export const stateName: Record<Entry['status'], string> = { added: '新增', removed: '移除', changed: '受影响', unchanged: '未变', unknown: '待核实' };
export const stateColor: Record<Entry['status'], string> = { added: green, removed: red, changed: accent, unchanged: muted, unknown: muted };
export function featureName(text: string): string {
  const names: Record<string, string> = { READ: '读', WRITE: '写', PARALLEL: '并行流', LOOP: '循环深度', LOCK: '同步锁',
    QUEUE: '队列', CONCURRENT: '并发', CONVERT: '转换', EXTERNAL: '外部调用', INNER: '内部类', LOW_COMMENT: '低注释', COND: '条件分支' };
  const [kind, ...values] = text.split(':');
  return [names[kind] || kind, ...values].join(' ');
}
export function describeChanges(entry: Entry): string[] {
  const depth = (items: string[]) => items.find(v => v.startsWith('LOOP:'))?.slice(5);
  const from = depth(entry.featuresRemoved), to = depth(entry.featuresAdded);
  const writes = addedWrites(entry);
  const technical = (f: string) => !['READ', 'WRITE'].includes(f) && !(from && to && f.startsWith('LOOP:'));
  return [
    ...(writes.length ? ['新增写入 · ' + writes.slice(0, 4).join(', ') + (writes.length > 4 ? ' 等 ' + writes.length + ' 项' : '')] : []),
    ...entry.reasons.filter(v => !/^(新增写入|(新增|移除)特征) · /.test(v))
      .map(v => v.replace(/LOOP:\d+|LOCK|PARALLEL/g, featureName)),
    ...entry.featuresRemoved.filter(technical).map(f => '移除' + featureName(f)),
    ...entry.featuresAdded.filter(technical).map(f => '新增' + featureName(f)),
    ...(from && to ? ['循环最大嵌套 ' + from + ' 层 → ' + to + ' 层'] : []),
  ];
}
export const stepName: Record<string, string> = {
  BOUNDARY: '分析边界',
  CALL: '调用', LAMBDA: '匿名函数内调用', PARALLEL: '并行流', UNKNOWN: '未解析', COND: '判断条件', RETURN: '返回',
  LOOP: '循环', LOCK: '同步锁', TRY: '异常保护', CATCH: '捕获异常', THROW: '抛出异常', BREAK: '跳出', CONTINUE: '下一轮',
  SWITCH: '分支选择', CASE: '分支',
};
export const ruleName: Record<string, string> = { PASS: '通过', UNKNOWN: '待核实', BLOCK: '阻断', NOT_CONFIGURED: '未配置' };
export const Code: React.FC<{ children: React.ReactNode }> = ({ children }) =>
  <code style={{ fontFamily: 'Consolas, monospace', overflowWrap: 'anywhere', fontSize: 12 }}>{children}</code>;
