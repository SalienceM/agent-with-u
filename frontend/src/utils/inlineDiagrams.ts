import { renderMermaidDiagram } from './mermaidDiagram';
import { renderGraphvizDiagram } from './graphvizDiagram';
import { renderPlantumlDiagram } from './plantumlDiagram';
import { svgDiagramImage, type DiagramImage } from './svgDiagram';
import { diagramNames, type DiagramFormat } from './diagramFormat';

type DiagramResult = { image: DiagramImage } | { error: string };
interface DiagramJob {
  format: DiagramFormat;
  source: string;
  blocks: Set<HTMLElement>;
  controller?: AbortController;
  result?: DiagramResult;
}

function showDiagram(block: HTMLElement, format: DiagramFormat, result: DiagramResult): void {
  if (block.querySelector('.md-diagram-image, .md-diagram-error')) return;
  const showError = (message: string) => {
    const notice = document.createElement('span');
    notice.className = 'md-diagram-error';
    notice.setAttribute('role', 'status');
    notice.textContent = message;
    block.prepend(notice);
  };
  if ('error' in result) { showError(result.error); return; }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'md-diagram-image';
  const label = diagramNames[format] + ' 图表';
  button.setAttribute('aria-label', '放大 ' + label);
  button.hidden = true;
  const img = document.createElement('img');
  img.alt = label;
  img.width = result.image.width;
  img.height = result.image.height;
  img.dataset.imageBound = '1'; // 此图片有专门的失败回退；点击仍委托给气泡灯箱。
  img.onload = () => {
    if (!button.isConnected) return;
    button.hidden = false;
    block.classList.add('md-diagram-preview');
  };
  img.onerror = () => {
    if (!button.isConnected) return;
    button.remove();
    showError(label + '加载失败，已显示源码。');
  };
  button.append(img);
  block.prepend(button);
  img.src = result.image.src;
}

// Markdown 流式追加会替换整段 innerHTML。以闭合围栏的源码复用同一渲染任务，
// 结果只交给当前 DOM，切换原文、删除图或卸载气泡时释放该气泡的任务。
export function observeInlineDiagrams(root: HTMLElement, scope: string): () => void {
  const themeHost = root.closest<HTMLElement>('[data-markdown-theme]');
  const theme = () => themeHost?.dataset.markdownTheme === 'light' ? 'light' : 'dark';
  let jobs = new Map<string, DiagramJob>();
  const owners = new Map<HTMLElement, DiagramJob>();

  const render = async (job: DiagramJob) => {
    if (job.controller) return;
    const controller = new AbortController();
    job.controller = controller;
    let result: DiagramResult;
    try {
      switch (job.format) {
        case 'mermaid': result = { image: await renderMermaidDiagram(job.source, theme(), controller.signal) }; break;
        case 'graphviz': result = { image: await renderGraphvizDiagram(job.source, theme(), controller.signal) }; break;
        case 'plantuml': result = { image: await renderPlantumlDiagram(job.source, theme(), controller.signal) }; break;
        case 'svg':
          if (job.source.length > 512_000) throw new Error('SVG 源码超过 512,000 字符');
          result = { image: svgDiagramImage(job.source, true) };
          break;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.trim().slice(0, 180) : '';
      result = { error: `${diagramNames[job.format]} 图表无法渲染，已显示源码。${detail ? ' ' + detail : ''}` };
    }
    if (controller.signal.aborted) return;
    job.result = result;
    job.blocks.forEach(block => showDiagram(block, job.format, result));
  };

  const visibility = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const job = owners.get(entry.target as HTMLElement);
      if (entry.isIntersecting && job) { visibility?.unobserve(entry.target); void render(job); }
    }
  });
  const sync = () => {
    visibility?.disconnect();
    owners.clear();
    jobs.forEach(job => job.blocks.clear());
    const next = new Map<string, DiagramJob>();
    root.querySelectorAll<HTMLElement>('[data-diagram-block] > pre.md-pre').forEach(block => {
      const marker = block.parentElement?.dataset;
      if (marker?.diagramBlock !== scope) return;
      const format = marker.diagramFormat as DiagramFormat;
      if (!Object.prototype.hasOwnProperty.call(diagramNames, format)) return;
      const source = block.querySelector(':scope > code')?.textContent;
      if (source == null) return;
      const key = format + ':' + source;
      const job: DiagramJob = next.get(key) || jobs.get(key) || { format, source, blocks: new Set() };
      next.set(key, job);
      job.blocks.add(block);
      owners.set(block, job);
      if (job.result) showDiagram(block, format, job.result);
      else if (visibility) visibility.observe(block);
      else void render(job);
    });
    jobs.forEach((job, key) => { if (!next.has(key)) job.controller?.abort(); });
    jobs = next;
  };
  const clear = () => {
    jobs.forEach(job => job.controller?.abort());
    jobs.clear();
  };
  // 只观察 React 更换的直属 Markdown 容器，图加载和复制按钮不会再次触发扫描。
  const contentChanges = new MutationObserver(sync);
  contentChanges.observe(root, { childList: true });
  const themeChanges = new MutationObserver(() => {
    clear();
    owners.forEach((_job, block) => {
      block.querySelector('.md-diagram-image, .md-diagram-error')?.remove();
      block.classList.remove('md-diagram-preview');
    });
    sync();
  });
  if (themeHost) themeChanges.observe(themeHost, { attributes: true, attributeFilter: ['data-markdown-theme'] });
  sync();
  return () => { contentChanges.disconnect(); themeChanges.disconnect(); visibility?.disconnect(); clear(); };
}
