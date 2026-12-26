import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JavaReviewClient, Review } from '../../utils/javaReview';
import { fileChange, sameReviewLines, type Project } from '../../utils/javaReviewOverview';
import { lineCounts, type LineCounts } from './lineCounts';

type Verdict = 'same' | 'different' | 'unknown' | LineCounts;
type Reader = Pick<JavaReviewClient, 'source'>;

async function checkFile(client: Reader, reviewId: string, inventory: Project, file: string): Promise<Verdict> {
  const [base, head] = await Promise.all([
    client.source(reviewId, 'base', file), client.source(reviewId, 'head', file),
  ]);
  if (!inventory.partial && (inventory.base.paths.has(file) !== (base !== null)
      || inventory.head.paths.has(file) !== (head !== null))) return 'unknown';
  if (sameReviewLines(base, head)) return 'same';
  return lineCounts(file, base, head) ?? 'different';
}

// 新执行端已在冻结目录中标记格式变化。旧执行端只有字节差异，实际遇到误报后再核对剩余候选。
export function useReviewChanges(inventory: Project, review: Review, client: Reader, active: boolean, selected: string) {
  const [checked, setChecked] = useState(() => new Map<string, Verdict>());
  const [visible, setVisible] = useState<string[]>([]);
  const [scan, setScan] = useState(false);
  const reported = useMemo(() => new Map(review.lineStats?.map(([path, added, deleted]) =>
    [path, { added, deleted }] as const)), [review.lineStats]);
  const counts = useMemo(() => {
    if (!checked.size) return reported;
    const result = new Map<string, LineCounts | null>(reported);
    for (const [path, verdict] of checked) result.set(path, typeof verdict === 'object' ? verdict : null);
    return result;
  }, [reported, checked]);
  const compared = useCallback((file: string, same: boolean | undefined, stats?: LineCounts) => {
    // 执行端已核对快照时，保留其未知值，不能把证据缺失算成整文件增删。
    if (!inventory.changed.has(file) || (!same && review.lineStats)) return;
    if (same && review.formatOnly === undefined && !review.lineStats) setScan(true);
    const verdict = same === undefined ? 'unknown' : same ? 'same' : stats ?? 'different';
    setChecked(old => {
      const prior = old.get(file);
      if (prior === verdict || (typeof prior === 'object' && !same)) return old;
      return new Map(old).set(file, verdict);
    });
  }, [inventory, review.formatOnly, review.lineStats]);

  const { project, pending, unknown } = useMemo(() => {
    const pending: string[] = [];
    const unknown = new Set<string>();
    if (![...checked.values()].includes('same')) return { project: inventory, pending, unknown };
    const formatOnly = new Set(inventory.formatOnly);
    const changes = inventory.changes.filter(file => {
      const verdict = checked.get(file);
      if (verdict === 'same') { formatOnly.add(file); return false; }
      if (verdict === 'unknown') unknown.add(file);
      if (verdict || !scan) return true;
      const status = fileChange(inventory, file);
      if (status === 'A' || status === 'D') return true;
      pending.push(file);
      return false;
    });
    return { project: { ...inventory, changes, changed: new Set(changes), formatOnly }, pending, unknown };
  }, [checked, inventory, scan]);

  // 旧执行端没有目录行数时，直接补齐首屏和滚入可见区的文件。计数回填不能重启正在进行的读取。
  const observe = active && !inventory.partial && !review.lineStats && !pending.length ? setVisible : undefined;
  const latest = useRef(checked);
  useEffect(() => { latest.current = checked; }, [checked]);
  const scanFiles = pending.length ? pending : undefined;
  useEffect(() => {
    if (!active) return;
    const files = scanFiles ?? (observe ? visible.filter(path =>
      path !== selected && inventory.changed.has(path) && !latest.current.has(path)) : []);
    if (!files.length) return;
    let stopped = false;
    let next = 0;
    const batch = new Map<string, Verdict>();
    let frame = 0;
    const publish = () => {
      frame = 0;
      if (stopped || !batch.size) return;
      const updates = [...batch];
      batch.clear();
      setChecked(old => new Map([...old, ...updates]));
    };
    const read = async () => {
      const start = performance.now();
      while (!stopped && next < files.length) {
        const file = files[next++];
        let verdict: Verdict;
        try {
          verdict = await checkFile(client, review.reviewId, inventory, file);
        } catch (error) {
          verdict = 'unknown';
          const code = (error as { reasonCode?: string })?.reasonCode;
          if (code !== 'source_unavailable' && code !== 'invalid_evidence') {
            // 连接失败时不再发起整批读取，单个文件证据不可用不影响其他文件。
            while (next < files.length) batch.set(files[next++], 'unknown');
          }
        }
        if (stopped) return;
        batch.set(file, verdict);
        if (scanFiles) {
          // 全目录格式核对保持原顺序，找到首个有效改动就先展示。
          if ((verdict !== 'same' && verdict !== 'unknown' && !project.changes.length)
            || next >= 24 || performance.now() - start >= 250) break;
        } else if (!frame) {
          frame = requestAnimationFrame(publish);
        }
      }
      if (scanFiles) publish();
    };
    const timer = window.setTimeout(() => {
      void read();
      if (!scanFiles && files.length > 1) void read();
    }, scanFiles ? 0 : 60);
    return () => { stopped = true; window.clearTimeout(timer); cancelAnimationFrame(frame); };
  }, [active, client, review.reviewId, scanFiles, project.changes.length, observe, visible, selected, inventory]);

  return { project, compared, remaining: pending.length, unknown, counts, observe };
}
