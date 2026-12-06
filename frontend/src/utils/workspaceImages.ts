/**
 * 把 Markdown 里指向当前 Session 工作目录的图片路径读成 data URL。
 *
 * 浏览器会把 `<img src=".qa/shot.png">` 解析成相对页面地址的 HTTP 请求，在
 * C–C/S / 远端执行节点 / Tauri 下必然 404，于是聊天里只剩“加载失败”。这里
 * 复用文件面板的 `syncReadFile` 数据通道：路径先按 `resolveFileLink` 限制在
 * 工作目录内，只接受常见图片扩展名，并有大小上限与少量缓存，避免把聊天渲染
 * 变成任意文件读取或每次流式更新都重复读盘。
 */
import { api } from '../api';
import { resolveFileLink } from './fileFocus';

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 48;
const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

export interface WorkspaceImageTarget {
  relativePath: string;
  mime: string;
}

/** 仅当 href 是工作目录内的图片路径时返回目标；网页/内联/skill 图片返回 null。 */
export function workspaceImageTarget(rawSrc: string, workingDir: string): WorkspaceImageTarget | null {
  const value = String(rawSrc || '').trim();
  if (!value || !workingDir) return null;
  // data:/blob:/http(s) 由原 <img> 逻辑处理；file:、盘符、相对路径交给 fileFocus。
  if (/^(?:data|blob|https?):/i.test(value)) return null;
  const resolved = resolveFileLink(value, workingDir);
  if (!resolved) return null;
  const extension = resolved.relativePath.split('.').pop()?.toLowerCase() || '';
  const mime = MIME_BY_EXTENSION[extension];
  if (!mime) return null;
  return { relativePath: resolved.relativePath, mime };
}

export async function loadWorkspaceImageDataUrl(
  workingDir: string,
  target: WorkspaceImageTarget,
  execKey?: string,
): Promise<string> {
  const key = `${execKey || 'local'}|${workingDir}|${target.relativePath}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const running = inflight.get(key);
  if (running) return running;

  const job = (async () => {
    const stat = await api.syncFileStat(workingDir, target.relativePath, execKey);
    if (stat.status !== 'ok') throw new Error(stat.message || '无法读取图片');
    if ((stat.size || 0) > MAX_BYTES) throw new Error('图片过大，已跳过');
    const file = await api.syncReadFile(workingDir, target.relativePath, execKey);
    if (file.status !== 'ok' || !file.data) throw new Error(file.message || '无法读取图片');
    const url = `data:${target.mime};base64,${file.data}`;
    cache.set(key, url);
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    return url;
  })();

  inflight.set(key, job);
  try { return await job; } finally { inflight.delete(key); }
}

/** 测试与身份切换用：清空已缓存的图片内容。 */
export function clearWorkspaceImageCache(): void {
  cache.clear();
  inflight.clear();
}
