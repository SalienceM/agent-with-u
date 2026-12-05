// 仅在独立 profiling 构建中插桩，计数不用来比较生产构建的时间。
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const outDir = await mkdtemp(path.join(os.tmpdir(), 'awu-profile-chat-'));
const counter = key => `globalThis.awuProfileCounts.${key}++;`;
function instrument(code, marker, inserted) {
  if (!code.includes(marker)) throw Error('更新性能探针位置 ' + marker);
  return code.replace(marker, marker + inserted);
}
try {
  await build({
    configFile: false, publicDir: false, base: './', logLevel: 'error',
    resolve: { alias: [{ find: /^react-dom$/, replacement: 'react-dom/profiling' }] },
    plugins: [{
      name: 'fixture-only-chat-counters', enforce: 'pre',
      transform(source, id) {
        if (id.endsWith('/entry.ts')) return `globalThis.awuProfileCounts = { commits: 0, rows: 0, details: 0, images: 0, markdown: 0 };
          globalThis.awuDesktopCounts = { snapshots: 0, historyVisits: 0, visibleCommits: 0, hiddenCommits: 0, autoScrolls: 0, sidebarMs: [], cacheWriteMs: [] };
          window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, inject: () => 1, onCommitFiberUnmount() {},
            onCommitFiberRoot() { globalThis.awuProfileCounts.commits++; } };\n` + source;
        if (id.endsWith('/utils/markdown.ts')) return instrument(source, 'export function markdownToHtml(src: string): string {', counter('markdown'));
        if (id.endsWith('/hooks/useChat.ts')) {
          const code = instrument(source, 'const sessionHistoryCache = new Map<string, ChatMessage[]>();',
            'globalThis.awuHistoryCount = () => ({ sessions: sessionHistoryCache.size, messages: Array.from(sessionHistoryCache.values()).reduce((n, list) => n + list.length, 0) });');
          return instrument(code, 'const snap = { ...state };', 'globalThis.awuDesktopCounts.snapshots++;');
        }
        if (id.endsWith('/components/ChatPane.tsx')) {
          let code = instrument(source, 'const scrollContainerRef = useRef<HTMLDivElement>(null);',
            "useEffect(() => { globalThis.awuDesktopCounts[isVisible ? 'visibleCommits' : 'hiddenCommits']++; });");
          code = instrument(code, '{msgList.map((msg, idx) => {', 'globalThis.awuDesktopCounts.historyVisits++;');
          return instrument(code, 'if (!autoScrollRef.current && !awaitingHydration) return;', 'globalThis.awuDesktopCounts.autoScrolls++;');
        }
        if (id.endsWith('/components/Sidebar.tsx')) {
          const code = instrument(source, 'const groups = useMemo(() => {', 'const started = performance.now();');
          const end = /return arr;\s*\}, \[visibleSessions/;
          if (!end.test(code)) throw Error('更新侧栏分组探针位置');
          return code.replace(end, match => 'globalThis.awuDesktopCounts.sidebarMs.push(performance.now() - started); ' + match);
        }
        if (id.endsWith('/api.ts')) {
          const call = 'localStorage.setItem(SESSION_LIST_CACHE_KEY, JSON.stringify(Object.fromEntries(sessionListCache)));';
          return source.replace(call, 'const started = performance.now();' + call + 'globalThis.awuDesktopCounts.cacheWriteMs.push(performance.now() - started);');
        }
        if (!id.endsWith('/components/MessageBubble.tsx')) return;
        let code = instrument(source, "function extractImagesFromOutput(output: string): { images: Array<{src: string; alt: string}>; text: string } {", counter('images'));
        for (const [component, marker, key] of [
          ['function ActivityRow(', '  return <div>', 'rows'],
          ['function ToolCallDetails(', '  const [screenshotPreview', 'details'],
        ]) {
          const start = code.indexOf(component);
          const position = code.indexOf(marker, start);
          if (start < 0 || position < 0) throw Error('更新挂载探针位置 ' + component);
          code = code.slice(0, position) + `  useEffect(() => { ${counter(key)} }, []);\n` + code.slice(position);
        }
        return code;
      },
    }, react()],
    build: { outDir, emptyOutDir: false },
  });
  const flags = process.argv.includes('--desktop') ? ['--desktop'] : [];
  execFileSync(process.execPath, ['scripts/replay-chat-performance.mjs', outDir, '1', ...flags], { stdio: 'inherit' });
} finally {
  if (path.dirname(outDir) === os.tmpdir() && path.basename(outDir).startsWith('awu-profile-chat-')) {
    await rm(outDir, { recursive: true, force: true });
  }
}
