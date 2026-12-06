export type DiagramFormat = 'mermaid' | 'graphviz' | 'plantuml' | 'svg';

export const diagramNames: Record<DiagramFormat, string> = {
  mermaid: 'Mermaid', graphviz: 'Graphviz', plantuml: 'PlantUML', svg: 'SVG',
};

/** 只对没有语言标记的围栏识别声明；显式标注的代码示例遵从作者标记。 */
export function diagramFormat(language: string, source: string): DiagramFormat | undefined {
  switch (language.toLowerCase()) {
    case 'mermaid': case 'mmd': return 'mermaid';
    case 'graphviz': case 'dot': return 'graphviz';
    case 'plantuml': case 'puml': return 'plantuml';
    case 'svg': return 'svg';
    case '': break;
    default: return undefined;
  }
  const start = source.trimStart();
  if (/^@start(?:uml|mindmap|wbs|gantt|json|salt)(?:\s|$)/i.test(start)) return 'plantuml';
  if (/^(?:strict\s+)?(?:digraph|graph)\s*(?:(?:"(?:\\.|[^"\\])*"|[\w\u0080-\uffff]+)\s*)?\{/i.test(start)) return 'graphviz';
  if (/^(?:<\?xml\s[^?]*\?>\s*)?<svg(?=[\s>])/.test(start)) return 'svg';
  const firstLine = start.split('\n', 1)[0].trimEnd();
  if (/^(?:flowchart|graph)\s+(?:TB|TD|BT|LR|RL)\b/.test(firstLine)
    || /^(?:sequenceDiagram|classDiagram(?:-v2)?|erDiagram|stateDiagram(?:-v2)?|architecture-beta|C4(?:Context|Container|Component|Dynamic|Deployment)|mindmap|gantt|journey|timeline|gitGraph|block-beta|requirementDiagram|quadrantChart)\s*;?$/.test(firstLine)
    || /^pie(?:\s+showData)?(?:\s+title\s+.+)?$/i.test(firstLine)) return 'mermaid';
  return undefined;
}
