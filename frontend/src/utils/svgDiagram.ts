export interface DiagramImage {
  src: string;
  width: number;
  height: number;
}

const svgNamespace = 'http://www.w3.org/2000/svg';

/** SVG 在独立 XML 文档中解析，仅作为 img 的数据源使用。 */
export function svgDiagramImage(source: string, paperBackground = false): DiagramImage {
  if (/<!ENTITY\b|<!DOCTYPE[^>]*\[/i.test(source)) throw new Error('不支持包含实体声明的 SVG');
  const parser = new DOMParser();
  let root = parser.parseFromString(source, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.getElementsByTagName('parsererror').length) {
    throw new Error('SVG 格式无效');
  }
  // 对话中常见的 HTML 风格 <svg> 片段省略了独立图片所需的命名空间。
  if (!root.namespaceURI && !root.hasAttribute('xmlns')) {
    const image = new XMLSerializer().serializeToString(root).replace(/^<svg\b/, `<svg xmlns="${svgNamespace}"`);
    root = parser.parseFromString(image, 'image/svg+xml').documentElement;
  }
  if (!(root instanceof SVGSVGElement)) throw new Error('SVG 命名空间无效');
  for (const element of [root, ...Array.from(root.querySelectorAll('*'))]) {
    const tag = element.localName.toLowerCase();
    if (['script', 'iframe', 'object', 'embed', 'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'set', 'discard'].includes(tag)
      || element.getAttributeNames().some(name => /^on/i.test(name))) {
      throw new Error('预览仅支持静态 SVG');
    }
    // 图片模式保留标签及锚点内容，移除渲染器生成的可导航地址。
    if (tag === 'a') {
      element.removeAttribute('href');
      element.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
    }
    if (['image', 'feimage', 'use'].includes(tag)) {
      const href = (element.getAttribute('href') ?? element.getAttributeNS('http://www.w3.org/1999/xlink', 'href'))?.trim();
      if (href && !href.startsWith('#') && !/^data:image\/(png|jpeg|gif|webp|avif);base64,/i.test(href)) {
        throw new Error('SVG 引用的图像需嵌入文件内');
      }
    }
  }
  const view = root.viewBox.baseVal;
  const fixedSize = (length: SVGLength) => length.unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE ? 0 : length.value;
  const fixedWidth = fixedSize(root.width.baseVal);
  const fixedHeight = fixedSize(root.height.baseVal);
  const ratio = view.width > 0 && view.height > 0 ? view.width / view.height : 0;
  const width = Math.ceil(fixedWidth || (ratio && fixedHeight * ratio) || view.width || 300);
  const height = Math.ceil(fixedHeight || (ratio && fixedWidth / ratio) || view.height || 150);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error('SVG 尺寸无效');
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  if (paperBackground) {
    // 原始 SVG 常以透明底、黑色线条作图。给缩略图与放大图同一张底纸，作者样式优先。
    const style = root.ownerDocument.createElementNS(svgNamespace, 'style');
    style.textContent = ':where(:root) { background-color: white }';
    root.prepend(style);
  }
  const svg = new XMLSerializer().serializeToString(root);
  return { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), width, height };
}
