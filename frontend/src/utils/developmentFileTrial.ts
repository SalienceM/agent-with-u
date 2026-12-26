import { byteHash, encodeDocumentText, MAX_EDIT_BYTES } from './documentCodec';
import type { DocumentRead } from './workspaceDocuments';

/** 链接只指定当前工作区内的试用文件，不做 URL 解码、路径折叠或跨节点查找。 */
export function isTrialFilePath(value: string): boolean {
  if (typeof value !== 'string' || value.length > 1024 || !value.endsWith('.awu-trial.html')) return false;
  return value.split('/').every(part => part.length <= 255 && part.normalize('NFKC') === part
    && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) && !part.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

/** 只展示完整且与执行端磁盘版本一致的内容。点击启用时使用已核对的这一份，不二次读取。 */
export function trialSnapshot(read: DocumentRead) {
  if (!read.complete || read.readByteLength !== read.byteLength || read.byteLength > MAX_EDIT_BYTES) {
    throw new Error('试用文件不完整或超过 8 MiB');
  }
  if (read.reasonCode || !read.text.trim() || !read.version?.exists || read.document.source !== 'executor') {
    throw new Error('无法确认试用文件的内容或版本，请使用独立的 HTML 文本文件。');
  }
  const bytes = encodeDocumentText(read.text, read);
  if (bytes.length !== read.byteLength || read.version.byteLength !== bytes.length || byteHash(bytes) !== read.version.sha256) {
    throw new Error('试用文件校验失败，请重新加载。');
  }
  return { html: read.text, hash: read.version.sha256 };
}

// 内层脚本没有宿主消息接口。外层文档单独持有 frame-src 限制，阻止试用页在自身窗口跳往外部地址。
export function trialFrame(html: string, interactive = true): string {
  const escaped = html.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src '
    + (interactive ? "'unsafe-inline'" : "'none'") + '; '
    + 'style-src \'unsafe-inline\'; img-src data:; font-src data:; media-src data:; connect-src \'none\'; '
    + 'frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'; worker-src \'none\'">'
    + '<meta http-equiv="x-dns-prefetch-control" content="off">'
    + '<style>html,body,iframe{border:0;margin:0;display:block;height:100%;width:100%}</style></head><body>'
    + '<iframe title="试用页面" sandbox="' + (interactive ? 'allow-scripts' : '') + '" referrerpolicy="no-referrer" srcdoc="' + escaped + '"></iframe></body></html>';
}

// 预渲染只用于先读正文。即使文件伪造标记，内外层沙箱和 CSP 也不会放行脚本。
export function staticTrialFrame(html: string): string {
  const start = html.indexOf('<main id="snapshot">');
  const end = html.indexOf('</main>', start);
  if (start < 0 || end < 0) return '';
  return trialFrame(html.slice(0, end + 7) + '</body></html>', false);
}
