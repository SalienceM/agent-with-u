import { marked } from 'marked';
import { isTrialFilePath } from './developmentFileTrial';

export type TrialRequest = { kind: 'java-review' } | { kind: 'file'; path: string; previousPath?: string };
export type TrialDeliveryRequest = TrialRequest | { kind: 'desktop' };

export function fileRequest(path: string, previousPath?: string): TrialRequest | null {
  if (!isTrialFilePath(path) || (previousPath !== undefined &&
      (!isTrialFilePath(previousPath) || previousPath === path))) return null;
  return previousPath === undefined ? { kind: 'file', path } : { kind: 'file', path, previousPath };
}

// 交付链接只能选择内置界面或文件。桌面入口只打开面板，不接收路径或动作。
export function trialDelivery(text: string): { body: string; request: TrialDeliveryRequest } | null {
  if (!text || text.length > 256 * 1024 || !text.includes('[试用新版](')) return null;
  const content = text.trimEnd();
  const start = content.lastIndexOf('\n') + 1;
  const line = content.slice(start);
  const match = /^\[试用新版\]\(([^()\s]{1,1024})\)(?:[ \t]+\[对比原版\]\(([^()\s]{1,1024})\))?$/.exec(line);
  if (!match) return null;
  const request: TrialDeliveryRequest | null = match[1] === '#awu-trial/desktop' && !match[2]
    ? { kind: 'desktop' } : match[1] === '#awu-trial/java-review' && !match[2]
      ? { kind: 'java-review' } : fileRequest(match[1], match[2]);
  if (!request) return null;
  // 只识别正文末尾的顶层 Markdown 链接，排除未闭合的代码、HTML、引用等示例。
  try {
    const paragraph = marked.lexer(content).at(-1);
    if (paragraph?.type !== 'paragraph' || !paragraph.raw.endsWith(line)) return null;
    const tokens = paragraph.tokens?.slice(match[2] ? -3 : -1);
    if (tokens?.[0]?.type !== 'link' || tokens[0].href !== match[1] ||
        (match[2] && (tokens[2]?.type !== 'link' || tokens[2].href !== match[2]))) return null;
  } catch { return null; }
  return { body: content.slice(0, start).trimEnd(), request };
}
