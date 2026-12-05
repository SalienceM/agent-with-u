import React, { useEffect, useRef, useState } from 'react';
import { WorkflowButton } from './WorkflowControls';
import type { BrowserSurface, BrowserView, BrowserPointer } from '../types/sessionBrowser';

interface Picture {
  src: string; width: number; height: number; revision: number;
}

interface ClickMark {
  seq: number; x: number; y: number; width: number; height: number;
}

const ClickRing: React.FC<{ mark: ClickMark }> = ({ mark }) => {
  const ring = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const animation = !window.matchMedia('(prefers-reduced-motion: reduce)').matches && ring.current?.animate(
      [{ transform: 'translate(-50%, -50%) scale(.55)' }, { transform: 'translate(-50%, -50%) scale(1.15)' }],
      { duration: 420, easing: 'ease-out' });
    const timer = setTimeout(() => setVisible(false), 950);
    return () => { clearTimeout(timer); if (animation) animation.cancel(); };
  }, []);
  return visible ? <span ref={ring} aria-label="代理点击位置" style={{ position: 'absolute', pointerEvents: 'none',
    left: `${mark.x / mark.width * 100}%`, top: `${mark.y / mark.height * 100}%`, width: 32, height: 32,
    transform: 'translate(-50%, -50%)', borderRadius: '50%', border: '3px solid #7142dc',
    background: '#a579ff30', boxShadow: '0 0 0 2px white, inset 0 0 0 1px white' }} /> : null;
};

const fieldStyle: React.CSSProperties = { flex: 1, minWidth: 60, padding: '6px 8px', borderRadius: 'var(--ui-radius-sm, 2px)',
  background: 'var(--theme-bg)', color: 'var(--theme-text)', border: '1px solid var(--theme-border)' };
const barStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px' };
const keys = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageDown', 'PageUp']);

export const SessionBrowserPanel: React.FC<{ browser: BrowserSurface; narrow?: boolean; onClose: () => void | Promise<void>;
  onDetach?: () => void; windowError?: string }> = ({ browser, narrow, onClose, onDetach, windowError }) => {
  const [view, setView] = useState<BrowserView | null>(null), [picture, setPicture] = useState<Picture | null>(null);
  const [address, setAddress] = useState(''), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const [text, setText] = useState('');
  const [changingPage, setChangingPage] = useState(false);
  const connection = useRef<symbol | null>(null), latest = useRef<BrowserView | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(browser.zoom), zoomValue = useRef(browser.zoom);
  const [cursor, setCursor] = useState<BrowserPointer | null>(null), pointerSeq = useRef(-1);
  const [clicks, setClicks] = useState<ClickMark[]>([]);
  const inputs = useRef(Promise.resolve());
  const previousUrl = useRef('');
  function showPointer(pointer: BrowserPointer, seq: number, width: number, height: number) {
    if (seq <= pointerSeq.current) return;
    pointerSeq.current = seq;
    setCursor(pointer);
    if (pointer.kind === 'click') {
      const mark = { seq, x: pointer.x, y: pointer.y, width, height };
      setClicks(old => [...old.slice(-7), mark]);
    }
  }
  function accept(next: BrowserView) {
    if (latest.current && next.revision < latest.current.revision) return;
    const previous = latest.current;
    latest.current = next;
    setView(next);
    if (next.url !== previousUrl.current) {
      previousUrl.current = next.url;
      setAddress(next.url === 'about:blank' ? '' : next.url);
    }
    if (next.agent && next.pointer) {
      showPointer(next.pointer, next.pointer.seq ?? next.revision, next.width, next.height);
    } else if (!next.agent && previous?.agent) {
      pointerSeq.current = Math.max(pointerSeq.current, next.revision);
      setCursor(null); setClicks([]);
    }
    if (next.hash) setPicture(old => {
      const src = next.image ? 'data:image/jpeg;base64,' + next.image : old?.src;
      if (!src) return null;
      if (old && !next.image && old.revision === next.revision && old.width === next.width && old.height === next.height) return old;
      return { src, width: next.width, height: next.height, revision: next.revision };
    });
  }
  useEffect(() => {
    const id = Symbol();
    connection.current = id; latest.current = null; pointerSeq.current = -1; previousUrl.current = 'about:blank';
    setView(null); setPicture(null); setAddress(''); setText(''); setError(''); setCursor(null); setClicks([]); setChangingPage(false);
    let timer: ReturnType<typeof setTimeout>, hash = '';
    const active = () => connection.current === id;
    const unsubscribe = browser.onPointer(event => {
      if (!active() || !latest.current?.agent) return;
      if (event.width === latest.current.width && event.height === latest.current.height && event.pointer.seq !== undefined) {
        showPointer(event.pointer, event.pointer.seq, event.width, event.height);
      }
    });
    const tick = async () => {
      if (!active()) return;
      try {
        if (!document.hidden) {
          const box = surface.current, factor = zoomValue.current / 100;
          const viewport = box && box.clientWidth && box.clientHeight ? {
            width: Math.max(64, Math.min(1920, Math.round(box.clientWidth / factor))),
            height: Math.max(64, Math.min(1280, Math.round(box.clientHeight / factor))),
            highDensity: window.devicePixelRatio * factor > 1,
          } : undefined;
          const result = await browser.request('frame', { hash, viewport });
          if (!active()) return;
          if (!latest.current || result.revision >= latest.current.revision) {
            accept(result); hash = result.hash || '';
          }
        }
        if (active()) timer = setTimeout(tick, 550);
      } catch (e) {
        if (active()) {
          setPicture(null); setView(null); latest.current = null;
          setError(String(e));
        }
      }
    };
    void Promise.resolve().then(async () => {
      if (!active()) return;
      try {
        const state = await browser.request('open');
        if (!active()) return;
        accept(state); await tick();
      } catch (e) { if (active()) setError(String(e)); }
    });
    return () => { connection.current = null; unsubscribe(); clearTimeout(timer); };
  }, [browser, attempt]);

  function act(action: string, args: Record<string, unknown> = {}, revision?: number) {
    const id = connection.current;
    const change = action === 'navigate' || action === 'give' || action === 'take';
    if (change && changingPage) return;
    if (change) setChangingPage(true);
    inputs.current = inputs.current.then(async () => {
      if (connection.current !== id || !latest.current) return;
      try {
        const result = await browser.request(action, { ...args, revision: revision ?? latest.current.revision });
        if (connection.current === id) { accept(result); setError(''); }
      } catch (e) { if (connection.current === id) setError(String(e)); }
      finally { if (change && connection.current === id) setChangingPage(false); }
    });
  }
  return <aside aria-label="会话浏览器" style={{ flex: narrow ? '1 1 45%' : '1 1 50%', minWidth: 0, minHeight: 0,
    display: 'flex', flexDirection: 'column', overflow: 'auto', borderLeft: '1px solid var(--theme-border)', background: 'var(--theme-bg-secondary)', color: 'var(--theme-text)' }}>
    <header style={barStyle}><strong style={{ flex: 1 }}>会话浏览器</strong>
      {view && <span role="status" style={{ fontSize: 12 }}>{view.agent ? '代理控制中' : '你在控制'}</span>}
      {view && <WorkflowButton disabled={changingPage || (!view.agent && picture?.revision !== view.revision)} onClick={() => act(view.agent ? 'take' : 'give', {}, view.revision)}>
        {view.agent ? '接管网页' : '交给代理'}</WorkflowButton>}
      {onDetach && <WorkflowButton icon="expand" disabled={!view} onClick={onDetach}>独立窗口</WorkflowButton>}
      <WorkflowButton icon={onDetach ? 'close' : undefined} aria-label={onDetach ? '关闭会话浏览器' : '收回到会话'}
        onClick={() => void Promise.resolve().then(onClose).catch(e => setError(String(e)))}>{onDetach ? undefined : '收回到会话'}</WorkflowButton>
    </header>
    <form style={barStyle} onSubmit={e => { e.preventDefault(); if (address.trim()) act('navigate', { url: address.trim() }); }}>
      <input aria-label="网页地址" placeholder="https://…" style={fieldStyle} value={address} readOnly={view?.agent} onChange={e => setAddress(e.target.value)} />
      <WorkflowButton type="submit" disabled={!view || !picture || view.agent || changingPage || !address.trim()}>前往</WorkflowButton>
      <select aria-label="网页缩放" value={zoom} style={{ ...fieldStyle, flex: 'none', minWidth: 0 }} onChange={e => {
        zoomValue.current = Number(e.target.value); setZoom(zoomValue.current); browser.setZoom(zoomValue.current);
      }}>{[75, 100, 125, 150, 200].map(n => <option key={n} value={n}>{n}%</option>)}</select>
    </form>
    {windowError && <div role="alert" style={{ padding: 10 }}>{windowError}</div>}
    {error && <div role="alert" style={{ padding: 10, overflowWrap: 'anywhere' }}>{error} {!view && <WorkflowButton onClick={() => setAttempt(n => n + 1)}>重新连接</WorkflowButton>}</div>}
    {!view && !error && <p role="status" style={{ padding: 10 }}>正在连接执行节点的浏览器…</p>}
    <div ref={surface} data-session-browser-surface style={{ position: 'relative', flex: '1 1 0', minHeight: 96,
      containerType: 'size', overflow: 'hidden', display: 'flex', justifyContent: 'center', alignItems: 'flex-start' }}>
    {view && picture && <div tabIndex={0} role="group" aria-label="网页视口" style={{ position: 'relative', overflow: 'hidden', lineHeight: 0,
      width: `min(100%, ${100 * picture.width / picture.height}cqh)`, aspectRatio: `${picture.width} / ${picture.height}` }}
      onClick={e => {
        if (view.agent) return;
        e.currentTarget.focus();
        const r = e.currentTarget.getBoundingClientRect();
        act('click', { x: Math.floor((e.clientX - r.left) * picture.width / r.width), y: Math.floor((e.clientY - r.top) * picture.height / r.height) }, picture.revision);
      }}
      onKeyDown={e => {
        if (view.agent || e.nativeEvent.isComposing || e.altKey || e.key === 'Tab') return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); act('key', { key: 'ControlOrMeta+A' }); }
        else if (e.ctrlKey || e.metaKey) return;
        else if (keys.has(e.key)) { e.preventDefault(); act('key', { key: e.key }); }
        else if (e.key.length === 1) { e.preventDefault(); act('type', { text: e.key }); }
      }}
      onPaste={e => { if (!view.agent) { e.preventDefault(); e.stopPropagation(); act('type', { text: e.clipboardData.getData('text/plain') }); } }}>
      <img draggable={false} alt="执行节点上的网页" src={picture.src} style={{ width: '100%', height: '100%', position: 'absolute', inset: 0 }} />
      {view.url === 'about:blank' && <p style={{ position: 'absolute', top: 8, left: 12, right: 12, color: '#414458', fontSize: 13, lineHeight: 1.5, pointerEvents: 'none' }}>
        {view.agent ? '在左侧发送任务，告诉代理要打开哪个网页。' : '输入网址，或点「交给代理」后在左侧发送浏览任务。'}</p>}
      {view.agent && clicks.filter(mark => mark.width === picture.width && mark.height === picture.height).map(mark => <ClickRing key={mark.seq} mark={mark} />)}
      {view.agent && cursor && picture.width === view.width && picture.height === view.height && <span aria-label="代理指针" style={{ position: 'absolute',
        left: `${100 * cursor.x / picture.width}%`, top: `${100 * cursor.y / picture.height}%`, pointerEvents: 'none',
        width: 22, height: 29, transition: 'left 130ms ease-out, top 130ms ease-out',
        filter: 'drop-shadow(1px 0 0 white) drop-shadow(-1px 0 0 white) drop-shadow(0 1px 0 white) drop-shadow(0 1px 2px #20143f)' }}>
        <span style={{ display: 'block', width: '100%', height: '100%', background: '#753ed6', transformOrigin: 'top left',
          transform: `scale(${picture.width - cursor.x < 30 * 100 / zoom ? -1 : 1}, ${picture.height - cursor.y < 40 * 100 / zoom ? -1 : 1})`,
          clipPath: 'polygon(0 0,96% 61%,54% 65%,77% 94%,58% 100%,38% 69%,9% 92%)' }} />
      </span>}
    </div>}
    </div>
    {view && !view.agent && view.url !== 'about:blank' && <form style={{ ...barStyle, flexWrap: 'wrap' }} onSubmit={e => { e.preventDefault(); if (text) { act('type', { text }); setText(''); } }}>
      <input aria-label="输入到网页焦点" style={fieldStyle} placeholder="输入到选中的网页控件" value={text} onChange={e => setText(e.target.value)} />
      <WorkflowButton type="submit" disabled={!text}>输入</WorkflowButton>
      <WorkflowButton type="button" onClick={() => act('scroll', { dy: -500 })}>上滚</WorkflowButton>
      <WorkflowButton type="button" onClick={() => act('scroll', { dy: 500 })}>下滚</WorkflowButton>
    </form>}
  </aside>;
};
