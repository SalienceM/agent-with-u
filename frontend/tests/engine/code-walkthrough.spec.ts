import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// Git 与源码回执来自临时仓库中的真实采集器，浏览器仅替换连接层，不连接用户 Session。
let fixture: any;
let temp: string;
test.beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'awu-browser-walk-'));
  fixture = JSON.parse(execFileSync('python', ['tests/engine/fixtures/walkthrough_project.py', join(temp, 'repo')], { encoding: 'utf8' }));
});
test.afterAll(() => {
  if (temp && dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('awu-browser-walk-')) {
    rmSync(temp, { recursive: true, force: true });
  }
});

async function mount(page: Page) {
  await page.setViewportSize({ width: 1240, height: 820 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><div class="app-root" id="root"></div>
      <style>*{box-sizing:border-box}body{margin:0;font:14px system-ui;--theme-text:#182e48;--theme-text-muted:#465c72;--theme-panel-solid:#fff;--theme-bg:#fff;--theme-bg-secondary:#f1f5f8;--theme-border:#b8c6d1;--theme-accent:#245d9c;--theme-accent-bg:#dbeafa}</style>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async data => {
    const { api } = await import('/src/api.ts');
    const { WorkspaceDocuments } = await import('/src/utils/workspaceDocuments.ts');
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { GitPanel } = await import('/src/components/GitPanel.tsx');
    const reads: string[] = [];
    (window as any).walkReads = reads;
    (window as any).walkSnapshots = data.sources;
    api.gitLog = async () => ({ commits: [data.head, data.base].map((hash, i) => ({
      hash, shortHash: hash.slice(0, 10), author: '走查示例', email: '', date: '2026-12-01T09:00:00Z',
      message: i ? '普通入口检查冲突' : '重试入口也检查冲突', body: '',
    })), hasMore: false });
    api.workspaceDocuments = (sessionId, execKey, workingDir, current) => WorkspaceDocuments.connect(
      { user: 'local', executor: execKey, session: sessionId, workingDir }, async (_node, method, args) => {
        if (method === 'sessionWorkbenchCapabilities') return { status: 'ok', protocolVersion: 1, identity: data.identity,
          capabilities: { viewMode: 1, windowHandoff: 1, documents: 1, languageServices: 0, terminal: 0 } };
        if (method !== 'workspaceWalkthroughSources') throw Error('意外请求 ' + method);
        const ref = String(args[3]); reads.push(ref);
        const snapshot = data.sources[ref];
        return { ...snapshot, requestId: args[2], files: snapshot.files.filter((f: {path: string}) => !args[4] || f.path.startsWith(args[4] + '/')) };
      }, current);
    createRoot(document.getElementById('root')!).render(React.createElement(GitPanel, {
      workingDir: data.directory, execKey: 'fixture-node', sessionId: data.identity.sessionId, open: true, onClose: () => {},
    }));
  }, fixture);
  await page.getByRole('button', { name: 'Java 代码走查', exact: true }).click();
  return page.getByRole('dialog', { name: 'Java 代码走查' });
}

test('unchanged method leads from overview to the new retry call, upstream and back; frozen report reopens', async ({ page }, info) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption(fixture.head);
  expect(await page.evaluate(() => (window as any).walkReads)).toEqual([]);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  const query = dialog.getByLabel('搜索方法');
  await query.fill('hasConflict');
  const target = dialog.getByRole('button', { name: 'Ledger.hasConflict()', exact: true });
  await target.click();
  const site = dialog.locator('article').filter({ hasText: '新增调用' });
  await expect(site).toContainText('OrderService.retry()');
  await expect(dialog.locator('article').filter({ hasText: '保留调用' })).toContainText('OrderService.process()');
  const graphNode = dialog.getByRole('button', { name: /关系图.*OrderService.retry/ });
  await graphNode.click();
  await expect(dialog.locator('article')).toContainText('OrderService.runRetryQueue()');
  await dialog.getByRole('button', { name: '← 返回' }).click();
  await dialog.screenshot({ path: info.outputPath('java-caller-guide.png') });
  await site.getByRole('button', { name: '定位调用点' }).click();
  const head = dialog.getByRole('region', { name: '目标源码' });
  await expect(head.locator('[data-location=true]')).toHaveAttribute('data-line', '11');
  await expect(head.locator('[data-location=true]')).toContainText('return ledger.hasConflict();');
  await expect(dialog.getByRole('region', { name: '基准源码' })).toContainText('return false;');
  await dialog.getByRole('button', { name: '带到当前对话' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '输入框' })).toBeVisible();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: async (value: string) => { (window as any).copiedEvidence = value; } } }));
  await dialog.getByRole('button', { name: '复制提问材料' }).click();
  const evidence = await page.evaluate(() => (window as any).copiedEvidence);
  expect(evidence).toContain(fixture.base); expect(evidence).toContain(fixture.head);
  expect(evidence).toMatch(/src\/OrderService\.java:11:\d+/);
  expect(evidence).toContain('return ledger.hasConflict()');
  await dialog.getByRole('button', { name: '上溯调用者' }).click();
  await expect(dialog.locator('article')).toContainText('OrderService.runRetryQueue()');
  const back = dialog.getByRole('button', { name: '← 返回' });
  await back.click(); await expect(head.locator('[data-location=true]')).toBeVisible();
  await back.click(); await expect(site).toBeVisible();
  await back.click(); await expect(query).toHaveValue('hasConflict');
  await dialog.getByRole('button', { name: '关闭代码走查' }).click();
  await page.getByRole('button', { name: 'Java 代码走查', exact: true }).click();
  await expect(target).toBeVisible();
  expect(await page.evaluate(() => (window as any).walkReads)).toEqual([fixture.base, fixture.head]);
  const other = await page.evaluate(async directory => {
    const { readLastCodeWalkthrough } = await import('/src/utils/codeWalkthrough.ts');
    return readLastCodeWalkthrough('another-session', 'fixture-node', directory, new AbortController().signal);
  }, fixture.directory);
  expect(other).toBeNull();
});

test('scoped worktree rerun retains the old snapshot and refuses traversal', async ({ page }) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption('WORKTREE');
  await dialog.getByLabel('分析子目录').fill('src');
  const run = dialog.getByRole('button', { name: '分析所选版本' });
  await run.click();
  const history = dialog.getByLabel('历史走查');
  await expect(history.locator('option')).toHaveCount(1);
  const oldId = await history.inputValue();
  await page.evaluate(() => {
    const current = (window as any).walkSnapshots.WORKTREE;
    current.version = 'f'.repeat(64);
    current.files = current.files.map((file: any) => file.path.endsWith('OrderService.java')
      ? { ...file, text: file.text.replace('boolean retry() {\n        return ledger.hasConflict();', 'boolean retry() {\n        return true;') } : file);
  });
  await run.click();
  await expect(history.locator('option')).toHaveCount(2);
  await history.selectOption(oldId);
  await dialog.getByRole('button', { name: 'Ledger.hasConflict()', exact: true }).click();
  const added = dialog.locator('article').filter({ hasText: '新增调用' });
  await added.getByRole('button', { name: '定位调用点' }).click();
  await expect(dialog.getByRole('region', { name: '目标源码' }).locator('[data-location=true]')).toContainText('ledger.hasConflict()');
  const reads = await page.evaluate(() => (window as any).walkReads.length);
  await dialog.getByLabel('分析子目录').fill('../outside');
  await run.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  expect(await page.evaluate(() => (window as any).walkReads.length)).toBe(reads);
});
