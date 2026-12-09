import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

/** Codex visualize 插件生成的内联 HTML 视图。 */
interface Props {
  path: string;
  title?: string;
  execKey?: string;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; html: string }
  | { status: 'error'; message: string };

const FALLBACK_THEME: Record<string, string> = {
  '--theme-bg': '#ffffff',
  '--theme-text': '#1f2328',
  '--theme-border': '#d0d7de',
  '--theme-text-muted': '#656d76',
  '--theme-accent': '#0969da',
};

function themeValue(source: HTMLElement | null, name: string): string {
  try {
    const element = source || document.documentElement;
    const value = getComputedStyle(element).getPropertyValue(name).trim();
    return value || FALLBACK_THEME[name] || '';
  } catch {
    return FALLBACK_THEME[name] || '';
  }
}

/** 包成独立文档：注入主题变量并禁止一切外部请求，只允许内联样式与脚本。 */
function wrapVisualization(html: string, source: HTMLElement | null): string {
  const background = themeValue(source, '--theme-bg');
  const foreground = themeValue(source, '--theme-text');
  const border = themeValue(source, '--theme-border');
  const muted = themeValue(source, '--theme-text-muted');
  const accent = themeValue(source, '--theme-accent');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:">
<style>
:root{--font-size-base:14px;--foreground:${foreground};--background:${background};--border:${border};--muted-foreground:${muted};
--viz-series-1:${accent};--viz-series-2:#1a7f37;--viz-series-3:#9a6700;--viz-series-4:#8250df;--viz-series-5:#cf222e}
html,body{margin:0;padding:12px;background:${background};color:${foreground};font:14px/1.6 -apple-system,"Segoe UI","Microsoft Yahei",sans-serif}
h1,h2,h3{margin:.2em 0 .6em}
button{font:inherit;color:inherit;background:transparent;border:1px solid ${border};border-radius:6px;padding:3px 10px;cursor:pointer}
button[aria-pressed="true"]{background:color-mix(in srgb, ${accent} 18%, transparent);border-color:${accent};color:${accent}}
a{color:${accent}}
</style></head><body>${html}</body></html>`;
}

export const VisualizeCard: React.FC<Props> = ({ path, title, execKey }) => {
  const sectionRef = useRef<HTMLElement>(null);
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(true);
  const [revision, setRevision] = useState(0);
  const fileName = path.split(/[\\/]/).pop() || 'visualization.html';

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    void api.visualizationRead(path, execKey).then(result => {
      if (cancelled) return;
      if (result?.status === 'ok' && typeof result.text === 'string') {
        setState({ status: 'ready', html: result.text });
      } else {
        setState({ status: 'error', message: result?.message || '无法读取可视化' });
      }
    }).catch(error => {
      if (!cancelled) setState({ status: 'error', message: String(error?.message || error) });
    });
    return () => { cancelled = true; };
  }, [path, execKey, revision]);

  // 主题变量定义在 .app-root 上，必须从卡片自身继承后再注入 iframe。
  const srcDoc = useMemo(
    () => state.status === 'ready' ? wrapVisualization(state.html, sectionRef.current) : '',
    [state],
  );
  const label = title?.trim() || fileName;

  return (
    <section ref={sectionRef} data-visualize-card="" aria-label={`可视化：${label}`}
      style={{ margin: '8px 0', border: '1px solid var(--theme-border)', borderRadius: 8, overflow: 'hidden', background: 'var(--theme-bg-secondary)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', fontSize: 12, borderBottom: open ? '1px solid var(--theme-border)' : 'none' }}>
        <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open}
          aria-label={open ? '收起可视化' : '展开可视化'}
          style={{ ...headerButton, padding: '2px 4px' }}>{open ? '▾' : '▸'}</button>
        <strong style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>◈ {label}</strong>
        <span title={path} style={{ marginLeft: 'auto', color: 'var(--theme-text-muted)', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '40%' }}>{fileName}</span>
        {open && state.status === 'ready' && <>
          <button type="button" onClick={() => setTall(value => !value)} style={headerButton}>{tall ? '紧凑' : '展开高度'}</button>
          <button type="button" onClick={() => setRevision(value => value + 1)} style={headerButton}>重载</button>
        </>}
      </div>
      {open && state.status === 'loading' && <div role="status" style={noticeStyle}>正在从执行节点读取可视化…</div>}
      {open && state.status === 'error' && <div role="alert" style={{ ...noticeStyle, color: 'var(--theme-error, #cf222e)' }}>
        可视化未能加载：{state.message}
        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--theme-text-muted)', overflowWrap: 'anywhere' }}>{path}</div>
        <button type="button" onClick={() => setRevision(value => value + 1)} style={{ ...headerButton, marginTop: 6 }}>重试</button>
      </div>}
      {open && state.status === 'ready' && <iframe title={`可视化：${label}`} srcDoc={srcDoc} sandbox="allow-scripts"
        referrerPolicy="no-referrer" style={{ display: 'block', width: '100%', height: tall ? 720 : 460, border: 0, background: 'transparent' }} />}
    </section>
  );
};

const headerButton: React.CSSProperties = {
  minHeight: 26, padding: '3px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0,
  border: '1px solid var(--theme-border)', borderRadius: 6, background: 'transparent', color: 'var(--theme-text)',
};

const noticeStyle: React.CSSProperties = { padding: '10px 12px', fontSize: 12 };
