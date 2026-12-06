interface FrameEngine {
  name: string;
  module?: boolean;
  load: () => Promise<string>;
  /** 静态适配代码：给定 engine、source、theme，返回 SVG 字符串。 */
  draw: string;
}

export const diagramTextLimit = 50_000;

// 本地运行库在无源 iframe 内使用真实 SVG / Canvas 字体度量。图表内容只走
// MessagePort，不拼进脚本或文档；返回值只作为 img 图像加载。
function createFrame(config: FrameEngine) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.title = config.name + ' 布局';
  frame.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:800px;border:0;visibility:hidden;pointer-events:none';
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  const loaded = new Promise<void>(resolve => { frame.onload = () => resolve(); });
  const install = config.module
    ? `const url = URL.createObjectURL(new Blob([runtime], { type: 'text/javascript' }));
       try { return await import(url); } finally { URL.revokeObjectURL(url); }`
    : `const script = document.createElement('script');
       script.nonce = nonce; script.textContent = runtime;
       document.head.appendChild(script); script.remove(); return globalThis;`;
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'${config.module ? ' blob:' : ''}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    </head><body><script nonce="${nonce}">
    const nonce = document.currentScript.nonce;
    const install = async runtime => { ${install} };
    const draw = async (engine, source, theme) => { ${config.draw} };
    let engine;
    window.addEventListener('message', async event => {
      if (event.source !== parent) return;
      if (typeof event.data.runtime === 'string' && !engine) { engine = install(event.data.runtime); return; }
      const port = event.ports[0];
      if (!port) return;
      try {
        const svg = await draw(await engine, event.data.source, event.data.theme);
        if (svg.length > 4 * 1024 * 1024) throw Error('图表过大，无法内联预览');
        const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
        if (root.localName !== 'svg') throw Error('图表没有生成有效 SVG');
        const view = root.viewBox.baseVal;
        const width = Math.ceil(view.width || root.width.baseVal.value);
        const height = Math.ceil(view.height || root.height.baseVal.value);
        if (!(width > 0 && height > 0)) throw Error('图表缺少有效尺寸');
        root.setAttribute('width', String(width)); root.setAttribute('height', String(height));
        port.postMessage({ svg: new XMLSerializer().serializeToString(root), width, height });
      } catch (error) {
        port.postMessage({ error: String(error?.message || error).slice(0, 400) });
      } finally { port.close(); }
    });</script></body></html>`;
  document.body.appendChild(frame);
  const ready = Promise.all([loaded, config.load()]).then(([, runtime]) => {
    if (frame.isConnected) frame.contentWindow?.postMessage({ runtime }, '*');
  });
  return { frame, ready };
}

export function createFrameRenderer(config: FrameEngine) {
  let renderer: ReturnType<typeof createFrame> | undefined;
  let queue = Promise.resolve();
  let pending = 0;
  const release = () => { renderer?.frame.remove(); renderer = undefined; };

  async function render(source: string, theme: 'light' | 'dark', signal: AbortSignal) {
    signal.throwIfAborted();
    const { frame, ready } = renderer ??= createFrame(config);
    const { port1, port2 } = new MessageChannel();
    let timeout: number | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<{ src: string; width: number; height: number }>((resolve, reject) => {
        const stop = (reason: Error) => { release(); reject(reason); };
        abort = () => stop(new DOMException('已取消图表预览', 'AbortError'));
        signal.addEventListener('abort', abort, { once: true });
        timeout = window.setTimeout(() => stop(new Error('图表布局超时')), 15_000);
        port1.onmessage = ({ data }) => {
          if (typeof data?.svg !== 'string' || !Number.isFinite(data.width) || !Number.isFinite(data.height)) {
            reject(new Error(data?.error || '图表渲染失败'));
            return;
          }
          resolve({ src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.svg), width: data.width, height: data.height });
        };
        void ready.then(() => {
          if (frame.isConnected && !signal.aborted) frame.contentWindow?.postMessage({ source, theme }, '*', [port2]);
        }).catch(reject);
      });
    } finally {
      clearTimeout(timeout);
      if (abort) signal.removeEventListener('abort', abort);
      port1.close(); port2.close();
    }
  }
  return async (source: string, theme: 'light' | 'dark', signal: AbortSignal) => {
    signal.throwIfAborted();
    if (source.length > diagramTextLimit) throw new Error(config.name + ' 图表超过 50,000 字符');
    pending++;
    const result = queue.then(() => render(source, theme, signal));
    queue = result.then(() => {}, () => {});
    try { return await result; } finally { if (--pending === 0) release(); }
  };
}
