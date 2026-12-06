import { svgDiagramImage } from './svgDiagram';

let worker: Worker | undefined;
let pending = 0;
let queue = Promise.resolve();

function resetWorker() {
  worker?.terminate();
  worker = undefined;
}

async function render(source: string, theme: 'light' | 'dark', signal: AbortSignal) {
  signal.throwIfAborted();
  const current = worker ??= new Worker(new URL('./graphvizDiagram.worker.ts', import.meta.url), { type: 'module' });
  let cancel: (() => void) | undefined;
  let timeout: number | undefined;
  try {
    const svg = await new Promise<string>((resolve, reject) => {
      const stop = (error: Error) => { resetWorker(); reject(error); };
      cancel = () => stop(new DOMException('已取消 Graphviz 预览', 'AbortError'));
      signal.addEventListener('abort', cancel, { once: true });
      timeout = window.setTimeout(() => stop(new Error('Graphviz 图表布局超时')), 15_000);
      current.onerror = () => stop(new Error('本地 Graphviz 渲染器加载失败'));
      current.onmessage = (event: MessageEvent<{ svg?: string; error?: string }>) => {
        if (event.data.svg) resolve(event.data.svg);
        else reject(new Error(event.data.error || 'Graphviz 图表渲染失败'));
      };
      current.postMessage({ source, theme });
    });
    return svgDiagramImage(svg);
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    window.clearTimeout(timeout);
    current.onmessage = null;
    current.onerror = null;
  }
}

export async function renderGraphvizDiagram(source: string, theme: 'light' | 'dark', signal: AbortSignal) {
  signal.throwIfAborted();
  if (source.length > 50_000) throw new Error('Graphviz 图表超过 50,000 字符');
  // WASM 布局在专用线程执行，队列清空后即可回收整个运行时。
  pending++;
  const result = queue.then(() => render(source, theme, signal));
  queue = result.then(() => {}, () => {});
  try {
    return await result;
  } finally {
    if (--pending === 0) resetWorker();
  }
}
