import { createFrameRenderer, diagramTextLimit } from './diagramFrame';

export const renderMermaidDiagram = createFrameRenderer({
  name: 'Mermaid',
  load: async () => (await import('mermaid/dist/mermaid.min.js?raw')).default,
  draw: `
    const mermaid = engine.mermaid;
    if (!mermaid) throw Error('本地 Mermaid 渲染器未加载');
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'default',
      htmlLabels: false, flowchart: { htmlLabels: false }, maxTextSize: ${diagramTextLimit},
      maxEdges: 500, suppressErrorRendering: true,
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'flowchart', 'theme']
    });
    return (await mermaid.render('awu-diagram', source)).svg;
  `,
});
