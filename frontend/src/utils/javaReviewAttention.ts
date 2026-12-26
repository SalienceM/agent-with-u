import { ATTENTION_CONTENT_LIMIT, type AttentionContext } from './attentionContext';
import { methodLabel, shortRef, type Review, type Side } from './javaReview';
import { directCalls, type Location, type Project } from './javaReviewOverview';
import type { DiffRow } from './syncReviewDiff';

export type ReviewAttentionSink = (attention: AttentionContext | null) => void;
export interface ReviewFocus {
  review: Review;
  project: Project;
  point: Location;
  path: string[];
  flow: boolean;
}
export interface ReviewSource {
  data?: Record<Side, { text: string | null; error?: string }>;
  text: Record<Side, string[]>;
  aligned: { rows: DiffRow[]; hunks: number[] } | null;
  selected: number;
  same: boolean;
}

// 与执行端 aside_files.sensitive 保持一致，避免借界面快照带入凭据文件。
const sensitive = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|auth\.json|credentials(?:\.json)?|oauth_creds\.json|tokens?\.json|secrets\.(?:json|ya?ml)|id_(?:rsa|ed25519|ecdsa)|\.(?:ssh|aws|azure|kube|codex|qwen|claude)|.*\.(?:pem|key|p12|pfx))$/i;
const clip = (s: string, size: number) => s.length > size ? s.slice(0, size - 1) + '…' : s;
const sideName = { base: '改动前', head: '改动后' };

function code(line: string): string {
  const part = clip(line, 400);
  if (/\0|data:[^,]*;base64,|[A-Za-z0-9+/]{256}/i.test(part)) return '[已省略二进制或编码内容]';
  if (/\b(?:bearer|basic)\s+\S+|(?:password|passwd|api[_-]?key|token|secret|authorization|密码|口令|密钥)["']?\s*[:=：]|-----BEGIN [\w ]*PRIVATE KEY|(?:sk-|ghp_)[\w-]{8,}|:\/\/[^\s/]+:[^\s/]+@/i.test(part)) {
    return '[已省略可能包含凭据的行]';
  }
  return part;
}

function excerpt({ point, flow }: ReviewFocus, { data, text, aligned, selected, same }: ReviewSource): string {
  if (point.file.split(/[\\/]/).some(part => sensitive.test(part) || /^(?:\.git|node_modules|__pycache__|dist|target|\.?venv)$/i.test(part))) return '受保护文件，未附正文。';
  if (!data) return '正在读取报告源码，尚未附正文。';
  if (data.base.text?.includes('PRIVATE KEY-----') || data.head.text?.includes('PRIVATE KEY-----')) return '受保护文件，未附正文。';
  const parts: string[] = [];
  const status = (side: Side) => {
    if (data[side].error) parts.push(sideName[side] + '源码读取失败。');
    else if (data[side].text === null) parts.push(sideName[side] + '没有此文件。');
    else if (!text[side].length) parts.push(sideName[side] + '为空文件。');
  };
  if (!flow && !same) { status('base'); status('head'); }
  else status(point.side);
  if (!aligned) {
    if (!flow) parts.push(same ? '两版正文相同。' : '无法逐行对齐，仅附所选侧原文。');
    const lines = text[point.side];
    for (let i = Math.max(0, selected - 16); i <= selected + 16 && i < lines.length; i++) {
      parts.push('L' + (i + 1) + ' ' + code(lines[i]));
    }
  } else {
    const { rows, hunks } = aligned;
    parts.push('文件共 ' + hunks.length + ' 处改动。− 为改动前，+ 为改动后，相同行标注前/后行号。');
    // 使用视图已经对齐的行号。优先保留选中位置，另附最近一处改动，避免把文件头当作差异。
    const nearest = rows[selected]?.kind === 'change' ? selected
      : hunks.reduce((best, i) => Math.abs(i - selected) < Math.abs(best - selected) ? i : best, Infinity);
    const indices = new Set<number>();
    for (const center of [selected, nearest]) {
      if (!Number.isFinite(center)) continue;
      for (let i = Math.max(0, center - 10); i <= center + 10 && i < rows.length; i++) indices.add(i);
    }
    let last = -1;
    for (const i of [...indices].sort((a, b) => a - b)) {
      if (i > last + 1) parts.push('…');
      last = i;
      const { left, right, kind } = rows[i];
      if (kind === 'equal' && left !== null && right !== null) {
        parts.push('  L' + (left + 1) + '/' + (right + 1) + ' ' + code(text.head[right]));
      } else {
        if (left !== null) parts.push('− L' + (left + 1) + ' ' + code(text.base[left]));
        if (right !== null) parts.push('+ L' + (right + 1) + ' ' + code(text.head[right]));
      }
    }
    if (last + 1 < rows.length) parts.push('…');
  }
  return parts.join('\n');
}

// 同一报告内沿调用链跨文件追问。只有 content 带源码，历史的 label/detail 只记录位置。
export function javaReviewAttention(focus: ReviewFocus, source: ReviewSource): AttentionContext {
  const { review, project, point, path, flow } = focus;
  const { file, side, method, line } = point;
  const index = project[side];
  const direct = directCalls(project, point);
  const mode = flow ? '处理流' : 'Diff';
  const position = sideName[side] + ' L' + line;
  const versions = shortRef(review.base.commit) + ' → ' +
    (review.head.ref === 'WORKTREE' ? '工作区快照 ' + shortRef(review.head.id) : shortRef(review.head.commit));
  const context = [
    'Java 走查 · ' + mode + ' · ' + versions + ' · 报告 ' + review.reviewId,
    '以下为冻结的报告片段。另行查询的工作区可能已变化，需区分版本。静态调用不代表实际执行路径。',
    '当前文件 ' + file + ' · ' + position,
    method ? '选中方法 ' + method : '当前行未定位到唯一方法。',
    excerpt(focus, source),
  ];
  if (direct) {
    if (path.length > 1) context.push('已走路径 ' + clip(path.join(' → '), 1600));
    const links = (items: { id: string; line: number }[], caller: boolean) => items.slice(0, 8).map(item => {
      const target = index.methods.get(item.id)!;
      const location = target.file + ':' + (caller ? item.line : target.line);
      return clip(item.id + '（' + location + (caller ? '' : '，调用行 L' + item.line) + '）', 320);
    }).join('、') || '未识别到';
    context.push('当前版本的直接调用（各取前 8 个调用点）',
      '谁调用它 ' + links(direct.callers, true),
      '它调用谁 ' + links(direct.calls, false));
    if (direct.partial) context.push('部分调用未解析。');
  }
  return {
    key: 'java-review:' + review.reviewId,
    kind: 'file',
    label: clip('走查 · ' + file.split('/').pop(), 160),
    detail: clip([mode, position, method && methodLabel(method), file, versions].filter(Boolean).join(' · '), 1200),
    content: clip(context.join('\n'), ATTENTION_CONTENT_LIMIT),
  };
}
