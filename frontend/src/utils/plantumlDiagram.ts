import { createFrameRenderer } from './diagramFrame';

export const renderPlantumlDiagram = createFrameRenderer({
  name: 'PlantUML',
  module: true,
  load: async () => {
    const [core, themes] = await Promise.all([
      import('@plantuml/core/plantuml.js?raw'),
      import('@plantuml/core/themes.js?raw'),
    ]);
    return themes.default + '\n;\n' + core.default;
  },
  draw: String.raw`
    const lines = source.trim().split(/\r\n?|\n/);
    if (!lines[0]) throw Error('PlantUML 图表为空');
    const start = /^\s*@start(\w+)\b/im.exec(source);
    const end = /^\s*@end(\w+)\s*$/im.exec(source);
    if (!start && !end) {
      lines.unshift('@startuml');
      lines.push('@enduml');
    } else if (!start || !end || start.index >= end.index || start[1].toLowerCase() !== end[1].toLowerCase()) {
      throw Error('PlantUML 的 @start 和 @end 标记不匹配');
    }
    // 引擎可能忽略 include 失败；单独记录并报告，避免显示缺失依赖的图。
    let dependencyError;
    function deny(err) {
      dependencyError = 'PlantUML 内联预览无法加载外部文件或标准库';
      err(dependencyError);
    }
    globalThis.PLANTUML_STDLIB_LOADER = (_url, _ok, err) => deny(err);
    globalThis.PLANTUML_FILE_LOADER = (_path, _from, _ok, err) => deny(err);
    const svg = await new Promise((resolve, reject) =>
      engine.renderToString(lines, resolve, reject, { dark: theme === 'dark', maxSvgSize: 8192 }));
    if (dependencyError) throw Error(dependencyError);
    // 当前引擎用成功回调交付带版本标题和行号的错误图。
    if (svg.includes('[From textarea (line ')) {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const labels = doc.querySelectorAll('svg > g > text');
      if (labels[0]?.textContent.startsWith('PlantUML version ') &&
          labels[1]?.textContent.startsWith('[From textarea (line ')) {
        throw Error('PlantUML：' + labels[labels.length - 1].textContent.trim());
      }
    }
    return svg;
  `,
});
