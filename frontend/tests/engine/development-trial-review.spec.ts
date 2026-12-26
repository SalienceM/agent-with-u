import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Method, Review } from '../../src/utils/javaReview';

const reports = process.env.AWU_JAVA_REVIEW_FIXTURES;
const fixtureRoot = join(__dirname, '../../../openspec/changes/add-java-review-workbench/proof/fixtures');

function snapshot(commit: string) {
  const method = (name: string, line: number): Method => ({
    id: 'Api#' + name + '()', name, owner: 'Api', file: 'Api.java', line, end: line,
    bodyHash: line === 3 ? commit : 'stable', calls: [], features: [], steps: [],
  });
  const methods = [method('get', 2), method('value', 3)];
  methods[0].entry = 'GET /item';
  methods[0].calls = [{ target: methods[1].id, line: 2 }];
  return { commit, id: commit, ref: commit, methods, files: ['Api.java'], diagnostics: [] };
}

function example(): Review {
  const path = ['Api#get()', 'Api#value()'];
  return {
    reviewId: 'frozen', base: snapshot('a'.repeat(40)), head: snapshot('b'.repeat(40)),
    changedFiles: ['Api.java'], unmappedFiles: [], diagnostics: [],
    entries: [{ id: path[0], label: 'GET /item', status: 'changed', before: path, after: path, changes: [path[1]],
      reasons: [], readsBefore: [], readsAfter: [], writesBefore: [], writesAfter: [],
      featuresBefore: [], featuresAfter: [], featuresAdded: [], featuresRemoved: [],
      rules: { R01: 'NOT_CONFIGURED', R02: 'NOT_CONFIGURED', R03: 'UNKNOWN' } }],
  };
}

type Scenario = 'normal' | 'empty' | 'failed' | 'mismatch' | 'wrongBase' | 'worktree' | 'late' | 'lateSource' | 'flight';
async function mount(page: Page, width: number, scenario: Scenario = 'normal') {
  await page.setViewportSize({ width, height: 850 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <style>body{font:13px/1.5 "Microsoft YaHei",sans-serif;background:#171d28;color:#e4eafa;margin:0}
      #root{display:flex;flex-direction:column;height:100vh}</style><div id="root"></div>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  const report: Review = scenario === 'flight'
    ? JSON.parse(readFileSync(join(reports!, 'report-128.json'), 'utf8')) : example();
  if (scenario === 'worktree') report.head.ref = 'WORKTREE';
  const files: Record<string, string> = {};
  for (const side of ['base', 'head'] as const) {
    if (scenario === 'flight') {
      for (const m of report[side].methods) files[side + '/' + m.file] = readFileSync(join(fixtureRoot, side, m.file), 'utf8');
    } else {
      files[side + '/Api.java'] = 'class Api {\n  int get() { return value(); }\n  int value() { return ' + (side === 'base' ? 1 : 2) + '; }\n}';
    }
  }
  await page.evaluate(async ({ report, files, scenario }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { api, getCurrentUserProfile } = await import('/src/api.ts');
    const { JavaReviewClient } = await import('/src/utils/javaReview.ts');
    const { default: JavaReviewTrial } = await import('/src/components/javaReview/JavaReviewTrial.tsx');
    const owner = getCurrentUserProfile().userId;
    const root = createRoot(document.getElementById('root')!);
    const state: any = (window as any).trial = { calls: [], blocked: [], fail: scenario === 'failed' };
    // 仅替换传输，保留正式工作区身份、分页和过期响应校验。
    api.javaReview = async (session: string, executor: string, workingDir: string, current: () => boolean) => {
      const identity = { ownerId: owner, executorInstance: 'instance', sessionId: session, workingDir, workspaceRevision: '0'.repeat(64) };
      const reject = (reason: string) => { state.blocked.push(reason); throw new Error(reason); };
      return JavaReviewClient.connect({ user: owner, executor, session, workingDir }, async (node: string, method: string, args: string[]) => {
        if (node !== 'test-node' || args[0] !== session || workingDir !== '/' + session) reject('错误工作区');
        if (method === 'sessionWorkbenchCapabilities') return { status: 'ok', protocolVersion: 1, identity,
          capabilities: { viewMode: 1, windowHandoff: 1, documents: 1, languageServices: 1, terminal: 1, javaReview: 1 } };
        if (method !== 'javaReview' || args[1] !== JSON.stringify(identity)) reject('未预期的接口或工作区');
        const p = JSON.parse(args[2]);
        state.calls.push(p.action + (p.op ? '/' + p.op : ''));
        if (p.action === 'list') {
          if (state.fail) { state.fail = false; throw new Error('读取列表失败'); }
          return { status: 'ok', reviews: scenario === 'empty' || session === 'second' ? [] : [{
            reviewId: report.reviewId, createdAt: 1, base: report.base.commit, head: report.head.ref === 'WORKTREE' ? 'WORKTREE' : report.head.commit,
            total: report.entries.length, affected: report.entries.filter(e => e.status === 'changed').length,
          }] };
        }
        if (p.reviewId !== report.reviewId) reject('报告不匹配');
        if (p.action === 'get') {
          if (scenario === 'late') await new Promise<void>(resolve => { state.release = resolve; });
          if ((scenario === 'mismatch' || scenario === 'wrongBase') && !state.returnedMismatch) {
            state.returnedMismatch = true;
            return { status: 'ok', review: scenario === 'mismatch' ? { ...report, reviewId: 'other' }
              : { ...report, base: { ...report.base, commit: 'f'.repeat(40) } } };
          }
          return { status: 'ok', review: report };
        }
        if (p.action === 'source') {
          const key = p.side + '/' + p.file;
          if (!Object.hasOwn(files, key)) {
            if (['base', 'head'].includes(p.side) && report.changedFiles.includes(p.file)) {
              return { status: 'error', reasonCode: 'file_missing' };
            }
            reject('未找到本次报告的源码');
          }
          if (scenario === 'lateSource' && p.side === 'head') await new Promise<void>(resolve => { state.release = resolve; });
          return { status: 'ok', text: files[key] };
        }
        return reject('试用禁止调用 ' + p.action);
      }, current);
    };
    state.show = (session: string) => root.render(React.createElement(JavaReviewTrial, {
      session, executor: 'test-node', workingDir: '/' + session, owner, close: () => root.unmount(),
    }));
    state.show('first');
  }, { report, files, scenario });
}

const records = (page: Page) => page.getByRole('button', { name: /查看最近一次走查/ });
const calls = (page: Page) => page.evaluate(() => (window as any).trial.calls);
const tab = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const review = (page: Page) => page.getByRole('region', { name: '代码走查' });
const base = (page: Page) => page.getByRole('region', { name: '基线源码' });
const head = (page: Page) => page.getByRole('region', { name: '待审源码' });
const directory = (page: Page) => page.getByRole('region', { name: '工程目录' });
const callers = (page: Page) => page.getByRole('region', { name: '调用方' });
const targets = (page: Page) => page.getByRole('region', { name: '调用方法' });
async function readOnly(page: Page) {
  await expect(page.getByRole('button', { name: /开始分析|取消分析|保存批注|业务校准|特征清单|版本与结论|走查助手|重跑|试算|发布|原版架构|查看路径|问 AI/ })).toHaveCount(0);
  await expect(page.getByLabel('行评内容')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '走查概览' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).trial.blocked)).toEqual([]);
}

for (const width of [1280, 390]) test('one frozen report opens a diff, file tree and method flow at ' + width, async ({ page }, info) => {
  await mount(page, width);
  await expect(records(page)).toHaveCount(1);
  await expect(records(page)).not.toContainText('个入口');
  expect(await calls(page)).toEqual(['list']);
  await readOnly(page);
  await records(page).click();
  await expect(review(page)).toBeVisible();
  await expect(tab(page, 'Diff')).toBeVisible();
  await expect(base(page)).toContainText('return 1;');
  await expect(head(page)).toContainText('return 2;');
  await expect(page.getByLabel('待审第 3 行')).toHaveAttribute('aria-current', 'location');
  await expect(callers(page)).toHaveCount(0);
  expect(await review(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  expect(await calls(page)).toEqual(['list', 'get', 'source', 'source']);
  await readOnly(page);
  await page.screenshot({ path: info.outputPath('diff.png') });
  if (width === 390) {
    await expect(directory(page)).toBeHidden();
    await tab(page, '变更 1').click();
  }
  await expect(directory(page).getByTitle('Api.java')).toHaveAttribute('aria-current', 'page');
  if (width === 390) await tab(page, '收起').click();
  await tab(page, '处理流').click();
  await expect(base(page)).toHaveCount(0);
  await expect(head(page)).toContainText('return 2;');
  await callers(page).getByRole('button', { name: /Api\.get/ }).click();
  await expect(page.getByLabel('待审第 2 行')).toHaveAttribute('aria-current', 'location');
  await targets(page).getByRole('button', { name: /Api\.value/ }).click();
  await expect(page.getByLabel('待审第 3 行')).toHaveAttribute('aria-current', 'location');
  await page.screenshot({ path: info.outputPath('flow.png') });
  await tab(page, 'Diff').click();
  await expect(base(page)).toContainText('return 1;');
  expect(await calls(page)).toEqual(['list', 'get', 'source', 'source']);
  await tab(page, '切换报告').click();
  await expect(records(page)).toHaveCount(1);
  await readOnly(page);
});

test('empty trial offers a route to ordinary analysis without starting a job', async ({ page }) => {
  await mount(page, 390, 'empty');
  await expect(page.getByText(/当前会话还没有走查报告/)).toBeVisible();
  await expect(page.getByText(/Java 架构走查/).last()).toBeVisible();
  expect(await calls(page)).toEqual(['list']);
  await readOnly(page);
});

test('failed list stays failed until explicit read retry', async ({ page }) => {
  await mount(page, 1280, 'failed');
  await expect(page.getByText(/读取列表失败/)).toBeVisible();
  expect(await calls(page)).toEqual(['list']);
  await tab(page, '重试').click();
  await expect(records(page)).toHaveCount(1);
  expect(await calls(page)).toEqual(['list', 'list']);
  await readOnly(page);
});

test('a worktree summary opens its frozen snapshot and refresh only reads the list', async ({ page }) => {
  await mount(page, 390, 'worktree');
  await expect(records(page)).toHaveAttribute('title', 'aaaaaaaaaa → 工作区');
  await tab(page, '刷新列表').click();
  await expect(records(page)).toBeEnabled();
  await records(page).click();
  await expect(page.getByText(/工作区快照 bbbbbbbbbb/)).toBeVisible();
  expect((await calls(page)).slice(0, 3)).toEqual(['list', 'list', 'get']);
  await readOnly(page);
});

for (const scenario of ['mismatch', 'wrongBase'] as const) test('mismatched snapshot withheld until manual retry / ' + scenario, async ({ page }) => {
  await mount(page, 1280, scenario);
  await records(page).click();
  await expect(tab(page, '重试')).toBeVisible();
  await expect(review(page)).toHaveCount(0);
  expect(await calls(page)).toEqual(['list', 'get']);
  await tab(page, '重试').click();
  await expect(head(page)).toContainText('return 2;');
  expect((await calls(page)).filter((c: string) => c === 'get')).toHaveLength(2);
  await readOnly(page);
});

test('cancelling an in-flight read stays on the report list when the response arrives', async ({ page }) => {
  await mount(page, 1280, 'late');
  await records(page).click();
  await page.waitForFunction(() => !!(window as any).trial.release);
  await tab(page, '取消载入').click();
  await expect(records(page)).toBeEnabled();
  await page.evaluate(() => (window as any).trial.release());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(review(page)).toHaveCount(0);
  await expect(records(page)).toBeEnabled();
  expect(await calls(page)).toEqual(['list', 'get']);
  await readOnly(page);
});

test('a late report cannot enter the next workspace', async ({ page }) => {
  await mount(page, 1280, 'late');
  await records(page).click();
  await page.waitForFunction(() => !!(window as any).trial.release);
  await page.evaluate(() => (window as any).trial.show('second'));
  await expect(page.getByText(/当前会话还没有走查报告/)).toBeVisible();
  await page.evaluate(() => (window as any).trial.release());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(review(page)).toHaveCount(0);
  await expect(page.getByText(/当前会话还没有走查报告/)).toBeVisible();
  expect(await calls(page)).toEqual(['list', 'get', 'list']);
  await readOnly(page);
});

test('late source cannot replace a new workspace or restore the old report', async ({ page }) => {
  await mount(page, 390, 'lateSource');
  await records(page).click();
  await page.waitForFunction(() => !!(window as any).trial.release);
  await page.evaluate(() => (window as any).trial.show('second'));
  await expect(page.getByText(/当前会话还没有走查报告/)).toBeVisible();
  await page.evaluate(() => (window as any).trial.release());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByRole('region', { name: /源码|代码走查/ })).toHaveCount(0);
  await expect(page.getByText(/当前会话还没有走查报告/)).toBeVisible();
  expect(await calls(page)).toEqual(['list', 'get', 'source', 'source', 'list']);
  await readOnly(page);
});

if (reports) test('#128 uses real caller and callee files and keeps the selected file when switching to Diff', async ({ page }, info) => {
  await mount(page, 1280, 'flight');
  await records(page).click();
  await expect(base(page)).toContainText('FlightDao.select(id)');
  await expect(head(page)).toContainText('CacheAside.load(id)');
  await expect(directory(page).getByTitle('demo/FlightService.java')).toHaveAttribute('aria-current', 'page');
  await expect(tab(page, '变更文件 2')).toHaveAttribute('aria-pressed', 'true');
  await expect(directory(page).getByTitle('demo/ExportApi.java')).toHaveCount(0);
  await tab(page, '工程目录').click();
  await expect(directory(page).getByTitle('demo/ExportApi.java')).toBeVisible();
  await tab(page, '处理流').click();
  await expect(base(page)).toHaveCount(0);
  await expect(callers(page).getByRole('button', { name: /FlightApi\.get/ })).toBeVisible();
  await expect(callers(page).getByRole('button', { name: /ExportApi\.csv/ })).toBeVisible();
  expect(await calls(page)).toEqual(['list', 'get', 'source', 'source']);
  await targets(page).getByRole('button', { name: /CacheAside\.load/ }).click();
  await expect(head(page)).toContainText('CacheDao.put(row)');
  await expect(directory(page).getByTitle('demo/CacheAside.java')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: '已走路径' })).toContainText(/FlightService\.find.*CacheAside\.load/);
  await page.screenshot({ path: info.outputPath('flight-flow.png') });
  await tab(page, 'Diff').click();
  await expect(base(page)).toContainText('没有此文件');
  await expect(head(page)).toContainText('CacheDao.put(row)');
  await readOnly(page);
  expect(await calls(page)).toEqual(['list', 'get', 'source', 'source', 'source', 'source']);
  await directory(page).getByTitle('demo/ExportApi.java').click();
  await expect(head(page)).toContainText('FlightService.find(id)');
  await expect(base(page)).toHaveCount(0);
  await readOnly(page);
});
