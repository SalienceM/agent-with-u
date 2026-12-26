import { useState } from 'react';
import { ReviewViews, type TrialReader } from '../src/components/javaReview/ReviewViews';
import { lineCounts } from '../src/components/javaReview/lineCounts';
import type { AttentionContext } from '../src/utils/attentionContext';
import type { Review, Side } from '../src/utils/javaReview';

interface Sample { review: Review; files: Record<Side, Record<string, string>> }

// 独立示例只预览同一份走查上下文，不加载应用或模型客户端。
function InteractiveTrial({ report, client }: { report: Review; client: TrialReader }) {
  const [focus, setFocus] = useState<AttentionContext | null>(null);
  return <>
    <ReviewViews review={report} client={client} example="航班离线示例" onAttentionChange={setFocus} />
    {focus && <details style={{ borderTop: '1px solid var(--theme-border)', padding: '8px 12px', maxHeight: '40%', overflow: 'auto' }}>
      <summary style={{ cursor: 'pointer', color: 'var(--theme-accent)' }}>俺寻思 · 预览走查片段</summary>
      <p>离线示例，不会发送或调用模型。</p>
      <textarea aria-label="问题" placeholder="这里改了什么？" rows={2} style={{ width: '100%' }} />
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{focus.content}</pre>
    </details>}
  </>;
}

export function flightTrial({ review, files }: Sample, interactive: boolean) {
  // 目录与源码均从同一套离线样例生成，交互版没有 AWU 连接、模型或写入能力。
  const lineStats: Review['lineStats'] = [];
  for (const file of review.changedFiles) {
    const counts = lineCounts(file, files.base[file] ?? null, files.head[file] ?? null);
    if (counts) lineStats.push([file, counts.added, counts.deleted]);
  }
  const report = {
    ...review, lineStats,
    base: { ...review.base, files: Object.keys(files.base) },
    head: { ...review.head, files: Object.keys(files.head) },
  };
  const client: TrialReader = {
    async source(id, side, file) {
      return id === report.reviewId && Object.hasOwn(files[side], file) ? files[side][file] : null;
    },
  };
  return interactive ? <InteractiveTrial report={report} client={client} />
    : <main id="snapshot"><ReviewViews review={report} client={client} example="航班离线示例" snapshot={files} /></main>;
}
