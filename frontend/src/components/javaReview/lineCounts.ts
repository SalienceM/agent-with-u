import { calculateReviewDiff, type ReviewDiff } from '../../utils/syncReviewDiff';
import { REVIEW_MAX_BYTES } from '../../utils/directorySyncReview';

export type LineCounts = { added: number; deleted: number };

// 单侧空文件直接数实际行。末行终止符不多算一行，空文件和一行空白不同。
function count(text: string | null): number {
  if (!text) return 0;
  let lines = /[\r\n]$/.test(text) ? 0 : 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) lines++;
  }
  return lines;
}

export function lineCounts(file: string, base: string | null, head: string | null, diff?: ReviewDiff): LineCounts | undefined {
  if (base === null && head === null) return;
  if (!base || !head) return { added: count(head), deleted: count(base) };
  if (!diff) {
    // 兼容没有目录统计的旧执行端。沿用走查算法和限制，超出预算不估算。
    if (Math.max(base.length, head.length) > REVIEW_MAX_BYTES) return;
    const encoder = new TextEncoder();
    diff = calculateReviewDiff(encoder.encode(base), encoder.encode(head), file, { deadlineMs: 12 });
  }
  if (diff.status !== 'ok') return;
  let added = 0, deleted = 0;
  for (const row of diff.rows) {
    if (row.kind !== 'change') continue;
    if (row.left !== null) deleted++;
    if (row.right !== null) added++;
  }
  return { added, deleted };
}
