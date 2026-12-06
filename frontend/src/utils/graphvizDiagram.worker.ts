import { instance } from '@viz-js/viz';

const graphviz = instance();

self.onmessage = async ({ data }: MessageEvent<{ source: string; theme: 'light' | 'dark' }>) => {
  try {
    const viz = await graphviz;
    const dark = data.theme === 'dark';
    const text = dark ? '#e6edf3' : '#1f2328';
    const stroke = dark ? '#aab8c5' : '#4a5865';
    const defaults = { fontname: 'sans-serif', fontcolor: text, color: stroke };
    const svg = viz.renderString(data.source, {
      engine: 'dot', format: 'svg',
      graphAttributes: { ...defaults, bgcolor: 'transparent' },
      nodeAttributes: defaults, edgeAttributes: defaults,
    });
    // 简短的 DOT 也可以通过子图之间的连线展开成非常大的 SVG。
    if (svg.length > 4 * 1024 * 1024) throw new Error('Graphviz 图表过大，无法内联预览');
    self.postMessage({ svg });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message.slice(0, 320) : 'Graphviz 布局失败' });
  }
};
