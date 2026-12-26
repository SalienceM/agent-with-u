import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Method, Review } from '../../src/utils/javaReview';

const reports = process.env.AWU_JAVA_REVIEW_FIXTURES;
const fixtureRoot = join(__dirname, '../../../openspec/changes/add-java-review-workbench/proof/fixtures');
const snapshot = (commit: string) => ({ id: commit, commit, ref: commit, diagnostics: [], methods: [] });
type Arrange = (report: Review, files: Record<string, string>) => void;
type Scenario = 'normal' | 'readOnly' | 'delayed' | 'failed' | 'lostStart' | 'complete' | 'sourceError' | 'lateSource' | 'paged' | 'unavailable';
async function mount(page: Page, width: number, example?: number | string | Arrange, scenario: Scenario = 'normal') {
  await page.setViewportSize({ width, height: 880 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <style>body{font-family:"Microsoft YaHei",sans-serif;background:#0e1420;margin:0}</style><div id="root"></div>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  const report: Review = example && typeof example !== 'function' ? JSON.parse(readFileSync(typeof example === 'string' ? example : join(reports!, 'report-' + example + '.json'), 'utf8')) : {
    reviewId: 'test-id', base: snapshot('a'.repeat(40)), head: snapshot('b'.repeat(40)),
    entries: [], changedFiles: ['Api.java'], unmappedFiles: ['Api.java'], diagnostics: [],
  };
  const files: Record<string, string> = { 'base/Api.java': 'class Api {\n  int v = 1;\n}', 'head/Api.java': 'class Api {\n  int v = 2;\n}' };
  if (typeof example === 'function') example(report, files);
  if (example === 128) for (const side of ['base', 'head'] as const) {
    for (const method of report[side].methods) {
      files[side + '/' + method.file] = readFileSync(join(fixtureRoot, side, method.file), 'utf8');
    }
  }
  if (example === 207) {
    const { batch } = JSON.parse(readFileSync(join(fixtureRoot, '../../examples/features.json'), 'utf8'));
    for (const side of ['base', 'head']) for (const name of Object.keys(batch[side].files)) {
      files[side + '/demo/' + name + '.java'] = batch[side].files[name].join('\n');
    }
  }
  await page.evaluate(async ({ report, files, scenario }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { api, getCurrentUserProfile } = await import('/src/api.ts');
    const { JavaReviewClient } = await import('/src/utils/javaReview.ts');
    const { default: JavaReview } = await import('/src/components/javaReview/JavaReview.tsx');
    const { WorkbenchInteractionContext } = await import('/src/components/AppModalPortal.tsx');
    const user = getCurrentUserProfile().userId;
    const state: any = (window as any).fixture = { calls: [], forbidden: [], report, fail: scenario === 'failed' };
    api.gitLog = async () => ({ commits: ['a', 'b'].map(c => ({ hash: c.repeat(40), shortHash: c.repeat(7), message: c })), hasMore: false });
    // 仅替换传输。保留真实回执校验、工作区身份与快照选择。
    api.javaReview = async (session: string, executor: string, workingDir: string, current: () => boolean) => {
      const identity = { ownerId: user, executorInstance: 'instance', sessionId: session, workingDir, workspaceRevision: '0'.repeat(64) };
      const reject = (reason: string) => { state.forbidden.push(reason); throw Error(reason); };
      return JavaReviewClient.connect({ user, executor, session, workingDir }, async (node: string, method: string, args: string[]) => {
        if (node !== 'local' || args[0] !== session || workingDir !== '/' + session) return reject('错误工作区');
        if (method === 'sessionWorkbenchCapabilities') return { status: 'ok', protocolVersion: 1, identity,
          capabilities: { viewMode: 1, windowHandoff: 1, documents: 1, languageServices: 1, terminal: 1, javaReview: 1 } };
        if (method !== 'javaReview' || args[1] !== JSON.stringify(identity)) return reject('请求与走查不符');
        const p = JSON.parse(args[2]);
        state.calls.push(p);
        if (p.action === 'list') {
          if (state.fail) { state.fail = false; throw Error('无法读取报告列表'); }
          return { status: 'ok', readOnly: scenario === 'readOnly', reviews: session !== 'fixture' ? [] : [{
            reviewId: report.reviewId, createdAt: 1, base: report.base.commit, head: report.head.ref === 'WORKTREE' ? 'WORKTREE' : report.head.commit,
            total: report.entries.length, affected: report.entries.filter(e => e.status === 'changed').length,
          }] };
        }
        if (p.action === 'start') {
          if (scenario === 'readOnly') return reject('只读模式下启动分析');
          state.requestId = p.requestId;
          if (scenario === 'lostStart') throw Error('启动回执丢失');
          return { status: 'ok', requestId: p.requestId, state: 'running', phase: '解析基线' };
        }
        if (p.action === 'cancel' || p.action === 'status') {
          if (!p.requestId || p.requestId !== state.requestId) return reject('分析任务不匹配');
          if (p.action === 'cancel') return { status: 'ok', requestId: p.requestId, state: 'cancelled', phase: '已取消' };
          if (scenario === 'normal') return { status: 'ok', requestId: p.requestId, state: 'running', phase: '解析基线' };
          return { status: 'ok', requestId: p.requestId, state: 'succeeded', reviewId: report.reviewId };
        }
        if (p.reviewId !== report.reviewId) return reject('报告不匹配');
        if (p.action === 'get') {
          if (scenario === 'delayed') await new Promise<void>(resolve => { state.release = resolve; });
          if (scenario === 'paged') {
            const part = (side: 'base' | 'head') => ({ ...report[side], files: report[side].files?.slice(p.offset, p.offset + 110) });
            return { status: 'ok', nextOffset: p.offset === 0 ? 110 : null,
              review: { ...report, base: part('base'), head: part('head'),
                lineStats: p.offset ? report.lineStats?.slice(1) : report.lineStats?.slice(0, 1) } };
          }
          return { status: 'ok', review: report };
        }
        if (p.action === 'source') {
          if (scenario === 'lateSource' && p.file === 'Jobs.java') await new Promise<void>(resolve => {
            (state.resumeSource ||= []).push(resolve);
          });
          if (scenario === 'sourceError' && p.side === 'head') throw Error('待审源码读取失败');
          if (scenario === 'unavailable' && p.file === 'Blank.java') return { status: 'error', reasonCode: 'source_unavailable' };
          const text = files[p.side + '/' + p.file];
          return text === undefined ? { status: 'error', reasonCode: 'file_missing' } : { status: 'ok', text };
        }
        return reject('基础走查不应调用 ' + p.action + '/' + p.op);
      }, current);
    };
    const root = createRoot(document.getElementById('root')!);
    const onAttentionChange = (focus: unknown) => { state.focus = focus; };
    state.show = (sessionId = 'fixture', frozen = false, online = true) => root.render(
      React.createElement(WorkbenchInteractionContext.Provider, { value: frozen },
        React.createElement('div', { style: { display: 'flex', height: '100vh' }, inert: frozen ? '' : undefined },
          React.createElement(JavaReview, { key: sessionId, session: sessionId, workingDir: '/' + sessionId, executor: 'local', online, onAttentionChange }))));
    state.show();
  }, { report, files, scenario });
  if (scenario === 'readOnly') await expect(panel(page)).toContainText('只读');
  else if (scenario === 'failed') await expect(page.getByRole('alert')).toContainText('无法读取报告列表');
  else await expect(button(page, '开始分析')).toBeEnabled();
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const panel = (page: Page) => page.getByRole('region', { name: 'Java 架构走查' });
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const code = (page: Page) => region(page, '代码走查');
const tree = (page: Page) => region(page, '工程目录');
const node = (page: Page, path: string) => tree(page).getByTitle(path, { exact: true });
const methods = (page: Page) => page.getByLabel('选择方法');
const callers = (page: Page) => region(page, '调用方');
const targets = (page: Page) => region(page, '调用方法');
const trail = (page: Page) => page.getByRole('navigation', { name: '已走路径' });
const ai = (page: Page) => page.getByRole('complementary', { name: 'AI 对话' });
const base = (page: Page) => region(page, '基线源码');
const head = (page: Page) => region(page, '待审源码');
const calls = (page: Page) => page.evaluate(() => (window as any).fixture.calls);
const focus = (page: Page) => page.evaluate(() => (window as any).fixture.focus);
const actions = async (page: Page) => (await calls(page)).map((p: { action: string }) => p.action);

test.afterEach(async ({ page }) => {
  expect((await page.pageErrors()).map(error => error.message)).toEqual([]);
  expect(await page.evaluate(() => (window as any).fixture?.forbidden)).toEqual([]);
});

async function readReport(page: Page) {
  const id = await page.evaluate(() => (window as any).fixture.report.reviewId);
  const record = page.getByTitle(id, { exact: true });
  if (!await record.isVisible()) await page.getByRole('button', { name: /历史走查/ }).click();
  await record.click();
}

async function openReport(page: Page) {
  await readReport(page);
  await expect(code(page)).toBeVisible();
  await expect(button(page, 'Diff')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, '处理流')).toHaveAttribute('aria-pressed', 'false');
  await expect(panel(page).getByRole('button', {
    name: /业务校准|版本与结论|文件与批注|局部重跑|完整架构|功能清单|试算|查看依据|技术边界|走查概览|查看源码/,
  })).toHaveCount(0);
  await expect(region(page, '走查概览')).toHaveCount(0);
  await expect(ai(page)).toHaveCount(0);
  expect(await actions(page)).not.toContain('assistant');
}

async function openDirectory(page: Page) {
  if (!await tree(page).isVisible()) await page.getByRole('button', { name: /^(变更 \d+|工程目录)$/ }).click();
  await expect(tree(page)).toBeVisible();
  await tree(page).getByRole('button', { name: '工程目录' }).click();
}

async function selectFile(page: Page, path: string) {
  await openDirectory(page);
  const parts = path.split('/');
  for (let i = 1; i < parts.length; ++i) {
    const folder = node(page, parts.slice(0, i).join('/'));
    if (await folder.getAttribute('aria-expanded') === 'false') await folder.click();
  }
  await node(page, path).click();
  if (page.viewportSize()!.width < 820) await expect(tree(page)).not.toBeVisible();
  else await expect(node(page, path)).toHaveAttribute('aria-current', 'page');
}

async function selectMethod(page: Page, part: string) {
  const chooser = methods(page);
  await expect(chooser).toBeVisible();
  const index = (await chooser.locator('option').allTextContents()).findIndex(name => name.includes(part));
  expect(index).toBeGreaterThanOrEqual(0);
  await chooser.selectOption({ index });
}

async function fits(page: Page) {
  for (const container of [panel(page), code(page)]) if (await container.isVisible()) {
    expect(await container.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
}

// 入口存在解析缺口，三个有变更证据的方法都没有静态入口路径，但其中一个有直接调用方。
const uncoveredChanges: Arrange = (report, files) => {
  report.changedFiles = ['Jobs.java'];
  report.unmappedFiles = [];
  report.unreachedMethods = ['Jobs#refresh()', 'Jobs#oldJob()', 'Jobs#newJob()'];
  report.diagnostics = ['Api.java · 缺少依赖'];
  report.entries = Array.from({ length: 228 }, (_, i) => ({
    id: 'Api#run' + i + '()', label: 'GET /tasks/' + i, status: 'unknown', coverageUnknown: true,
    before: [], after: [], changes: [], reasons: ['有未解析的依赖或缺失证据'], featuresBefore: [], featuresAfter: [],
    featuresAdded: [], featuresRemoved: [], readsBefore: [], readsAfter: [], writesBefore: [], writesAfter: [],
    rules: { R01: 'NOT_CONFIGURED', R02: 'NOT_CONFIGURED', R03: 'UNKNOWN' },
  }));
  const job = (name: string, line: number): Method => ({
    id: 'Jobs#' + name + '()', owner: 'Jobs', name, line, end: line, file: 'Jobs.java',
    bodyHash: name, calls: [], features: [], steps: [],
  });
  for (const side of ['base', 'head'] as const) {
    const head = side === 'head';
    report[side].incompleteFiles = ['Api.java'];
    report[side].methods = [
      ...report.entries.map(({ id, label }, i) => ({ ...job('run' + i, i + 2), id, entry: label, owner: 'Api', file: 'Api.java' })),
      { ...job('dispatch', 2), calls: [{ target: 'Jobs#refresh()', line: 2 }] },
      { ...job('refresh', 3), bodyHash: side, calls: [{ target: head ? 'Jobs#newJob()' : 'Jobs#oldJob()', line: 3 }] },
      head ? job('newJob', 5) : job('oldJob', 4),
    ];
    files[side + '/Api.java'] = ['class Api {', ...report.entries.map((_, i) => '  void run' + i + '() {}'), '}'].join('\n');
    files[side + '/Jobs.java'] = ['class Jobs {', '  void dispatch() { refresh(); }',
      '  void refresh() { ' + (head ? 'newJob' : 'oldJob') + '(); }', head ? '\n  void newJob() {}' : '  void oldJob() {}', '}'].join('\n');
  }
};

for (const width of [1280, 390]) test('start only on demand, cancel, replay without re-running at ' + width, async ({ page }, info) => {
  await mount(page, width);
  await expect(panel(page)).toContainText('当前提交 → 工作区');
  await expect(panel(page).locator('input,select,summary')).toHaveCount(0);
  await expect(page.getByTitle('test-id')).toHaveCount(0);
  expect(await actions(page)).toEqual(['list']);
  await fits(page);
  await page.screenshot({ path: info.outputPath('start.png') });
  await button(page, '开始分析').click();
  await button(page, '取消分析').click();
  await expect(page.getByText('已取消')).toBeVisible();
  const [, start, cancel] = (await calls(page)).filter((p: { action: string }) => p.action !== 'status');
  expect(start).toEqual({ action: 'start', base: 'HEAD', head: 'WORKTREE', mergeBase: false, includeUntracked: false,
    requestId: expect.any(String) });
  expect(cancel).toEqual({ action: 'cancel', requestId: start.requestId });
  await openReport(page);
  await button(page, '版本与历史').click();
  await expect(button(page, '开始分析')).toBeEnabled();
  await expect(page.getByTitle('test-id')).toBeVisible();
  expect((await actions(page)).filter((a: string) => a === 'start')).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

for (const workspace of [true, false]) test('explicit scope is validated and submitted exactly once, workspace=' + workspace, async ({ page }) => {
  await mount(page, 390);
  await button(page, '更改范围').click();
  await expect(page.getByLabel('基线版本')).toHaveValue('HEAD');
  await expect(page.getByLabel('待审版本')).toHaveValue('WORKTREE');
  await page.getByText('手动输入完整提交哈希').click();
  await page.getByLabel('基线哈希').fill('bad');
  await expect(button(page, '开始分析')).toBeDisabled();
  await page.getByLabel('基线哈希').fill('a'.repeat(40));
  await page.getByLabel('包含未跟踪文件').check();
  if (!workspace) {
    await page.getByLabel('待审版本').selectOption('b'.repeat(40));
    await page.getByLabel('从唯一共同祖先比较').check();
  }
  await fits(page);
  expect(await actions(page)).toEqual(['list']);
  await button(page, '开始分析').click();
  await expect(button(page, '取消分析')).toBeVisible();
  expect((await calls(page))[1]).toMatchObject({ action: 'start', base: 'a'.repeat(40),
    head: workspace ? 'WORKTREE' : 'b'.repeat(40), includeUntracked: workspace, mergeBase: !workspace });
});

test('a completed job opens the first changed method, never an unrelated entry', async ({ page }) => {
  await mount(page, 1280, uncoveredChanges, 'complete');
  await button(page, '开始分析').click();
  await expect(node(page, 'Jobs.java')).toHaveAttribute('aria-current', 'page');
  await expect(methods(page).locator('option:checked')).toContainText('Jobs.refresh');
  await expect(head(page)).toContainText('void refresh() { newJob(); }');
  expect(await actions(page)).toEqual(['list', 'start', 'status', 'get', 'source', 'source']);
});

test('a lost start receipt checks the original job without replaying the write', async ({ page }) => {
  await mount(page, 1280, undefined, 'lostStart');
  await button(page, '开始分析').click();
  await expect(head(page)).toContainText('int v = 2;');
  expect(await actions(page)).toEqual(['list', 'start', 'status', 'get', 'source', 'source']);
});

test('a failed list allows a read retry only', async ({ page }) => {
  await mount(page, 1280, undefined, 'failed');
  await expect(button(page, '开始分析')).toBeDisabled();
  expect(await actions(page)).toEqual(['list']);
  await button(page, '重新核对状态').click();
  await expect(button(page, '开始分析')).toBeEnabled();
  expect(await actions(page)).toEqual(['list', 'list']);
});

test('read-only mode allows saved Diff and calls without the AI action or any writes', async ({ page }) => {
  await mount(page, 1280, uncoveredChanges, 'readOnly');
  await expect(button(page, '开始分析')).toBeDisabled();
  await openReport(page);
  await expect(base(page)).toContainText('oldJob();');
  await expect(head(page)).toContainText('newJob();');
  await expect(button(page, '问 AI')).toHaveCount(0);
  await button(page, '处理流').click();
  await expect(callers(page)).toContainText('Jobs.dispatch');
  await expect(button(page, '问 AI')).toHaveCount(0);
  expect(await focus(page)).toBeUndefined();
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('indentation selector updates both panes and flow without changing the linked original', async ({ page }) => {
  await mount(page, 1280, uncoveredChanges);
  await openReport(page);
  await button(page, '基线第 4 行').click();
  const before = await focus(page);
  const indent = code(page).getByLabel('源码缩进');
  const width = (side: ReturnType<typeof head>) => side.locator('[data-source-line="3"] > span:first-child').evaluate(el => el.getBoundingClientRect().width);
  const initial = await width(base(page));
  await indent.selectOption('8');
  for (const side of [base(page), head(page)]) await expect.poll(() => width(side)).toBeGreaterThan(initial);
  expect(await focus(page)).toEqual(before);
  await button(page, '处理流').click();
  await expect(indent).toHaveValue('8');
  await expect.poll(() => width(base(page))).toBeGreaterThan(initial);
  await indent.selectOption('0');
  await expect.poll(() => width(base(page))).toBe(initial);
  expect((await actions(page)).filter((a: string) => a === 'source')).toHaveLength(2);
});

test('a frozen workbench cannot start, and offline clears the report', async ({ page }) => {
  await mount(page, 1280);
  await page.evaluate(() => (window as any).fixture.show('fixture', true));
  await expect(page.locator('[inert] [aria-label="Java 架构走查"]')).toHaveCount(1);
  await expect(page.locator('button').filter({ hasText: '开始分析' })).toBeDisabled();
  await page.evaluate(() => (window as any).fixture.show());
  await openReport(page);
  await expect.poll(() => focus(page)).toMatchObject({ label: '走查 · Api.java' });
  await page.evaluate(() => (window as any).fixture.show('fixture', true));
  await expect.poll(() => focus(page)).toBeNull();
  await page.evaluate(() => (window as any).fixture.show());
  await expect.poll(() => focus(page)).toMatchObject({ label: '走查 · Api.java' });
  await page.evaluate(() => (window as any).fixture.show('fixture', false, false));
  await expect(panel(page)).toContainText('离线');
  expect(await focus(page)).toBeNull();
  await expect(code(page)).toHaveCount(0);
  expect(await actions(page)).not.toContain('start');
});

for (const action of ['stop', 'replace']) test('late report ignored after ' + action, async ({ page }) => {
  await mount(page, 1280, undefined, 'delayed');
  await readReport(page);
  await expect(button(page, '停止载入')).toBeVisible();
  if (action === 'stop') await button(page, '停止载入').click();
  else await page.evaluate(() => (window as any).fixture.show('second'));
  await expect(button(page, '开始分析')).toBeEnabled();
  await page.evaluate(async () => {
    (window as any).fixture.release();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(code(page)).toHaveCount(0);
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(await actions(page)).toEqual(action === 'stop' ? ['list', 'get'] : ['list', 'get', 'list']);
});

for (const width of [1280, 390]) test('228 unrelated entries do not hide the edited method and its direct calls at ' + width, async ({ page }, info) => {
  await mount(page, width, uncoveredChanges);
  await openReport(page);
  await expect(methods(page).locator('option:checked')).toContainText('Jobs.refresh');
  await expect(base(page)).toContainText('void refresh() { oldJob(); }');
  await expect(head(page)).toContainText('void refresh() { newJob(); }');
  await expect(button(page, '待审第 3 行')).toHaveAttribute('aria-current', 'location');
  await expect(code(page)).not.toContainText('GET /tasks/');
  await fits(page);
  await page.screenshot({ path: info.outputPath('diff.png') });
  await button(page, '处理流').click();
  await expect(button(page, '处理流')).toHaveAttribute('aria-pressed', 'true');
  await expect(callers(page)).toContainText('Jobs.dispatch');
  await expect(targets(page)).toContainText('Jobs.newJob');
  await expect(targets(page)).not.toContainText('Jobs.oldJob');
  await button(page, '改动前').click();
  await expect(targets(page)).toContainText('Jobs.oldJob');
  await expect(targets(page)).not.toContainText('Jobs.newJob');
  await targets(page).getByRole('button', { name: /Jobs\.oldJob/ }).click();
  await expect(callers(page)).toContainText('Jobs.refresh');
  await fits(page);
  await page.screenshot({ path: info.outputPath('flow.png') });
  await button(page, 'Diff').click();
  await expect(button(page, '基线第 4 行')).toHaveAttribute('aria-current', 'location');
  await button(page, '待审第 5 行').click();
  await expect(methods(page).locator('option:checked')).toContainText('Jobs.newJob');
  await button(page, '处理流').click();
  await expect(callers(page)).toContainText('Jobs.refresh');
  expect(await actions(page)).not.toContain('assistant');
});

test('confirmed, pending, detached and file-only changes remain accessible without stale details', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    uncoveredChanges(report, files);
    report.changedFiles.push('Api.java', 'Standalone.java');
    report.unmappedFiles = ['Standalone.java'];
    files['head/Standalone.java'] = 'class Standalone {}';
    Object.assign(report.entries[0], { status: 'changed', coverageUnknown: false, reasons: [] });
    for (const i of [0, 1]) {
      const entry = report.entries[i];
      entry.changes = entry.before = entry.after = [entry.id];
      report.head.methods[i].bodyHash = 'updated';
      files['head/Api.java'] = files['head/Api.java'].replace('run' + i + '() {}', 'run' + i + '() { return; }');
    }
  });
  await openReport(page);
  await expect(node(page, 'Api.java')).toHaveAttribute('aria-current', 'page');
  await expect(methods(page).locator('option:checked')).toContainText('Api.run0');
  await selectMethod(page, 'Api.run1');
  await expect(button(page, '待审第 3 行')).toHaveAttribute('aria-current', 'location');
  await expect(head(page)).toContainText('run1() { return; }');
  await selectFile(page, 'Jobs.java');
  await expect(button(page, '待审第 3 行')).toHaveAttribute('aria-current', 'location');
  await expect(head(page)).toContainText('newJob();');
  await selectFile(page, 'Standalone.java');
  await expect(base(page)).toContainText('没有此文件');
  await expect(head(page)).toContainText('class Standalone {}');
  await expect(methods(page)).toHaveCount(0);
  await expect(button(page, '问 AI')).toHaveCount(0);
  await button(page, '处理流').click();
  await expect(code(page)).toContainText('这个版本没有识别到方法');
  await expect(callers(page)).toHaveCount(0);
  expect((await calls(page)).filter((p: any) => p.action === 'source').map((p: any) => p.file))
    .toEqual(['Api.java', 'Api.java', 'Jobs.java', 'Jobs.java', 'Standalone.java', 'Standalone.java']);
});

test('late source responses cannot replace another file in the same report', async ({ page }) => {
  await mount(page, 1280, uncoveredChanges, 'lateSource');
  await openReport(page);
  await page.waitForFunction(() => (window as any).fixture.resumeSource?.length === 2);
  await selectFile(page, 'Api.java');
  await expect(head(page)).toContainText('void run0()');
  await page.evaluate(async () => {
    (window as any).fixture.resumeSource.forEach((resume: () => void) => resume());
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(node(page, 'Api.java')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('void run0()');
  await expect(head(page)).not.toContainText('newJob()');
  expect((await focus(page)).content).toContain('void run0()');
  expect((await focus(page)).content).not.toContain('newJob()');
});

test('a file-only comparison keeps the frozen workspace version and opens at the saved source line', async ({ page }) => {
  await mount(page, 390, report => {
    report.head.ref = 'WORKTREE';
    report.head.workspace = { includeUntracked: true, untracked: ['Api.java'] };
    report.lineGaps = [{ file: 'Api.java', side: 'base', line: 2, end: 2, reason: '字段声明' }];
  });
  await openReport(page);
  await expect(panel(page)).toContainText(/aaaaaaaaaa.*工作区快照.*bbbbbbbbbb/);
  await expect(methods(page)).toHaveCount(0);
  await expect(button(page, '问 AI')).toHaveCount(0);
  await expect(button(page, '基线第 2 行')).toHaveAttribute('aria-current', 'location');
  await expect(base(page)).toContainText('int v = 1;');
  await expect(head(page)).toContainText('int v = 2;');
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('a long diff opens at the saved change and advances both sides together', async ({ page }) => {
  await mount(page, 390, (report, files) => {
    report.lineGaps = [{ file: 'Api.java', side: 'head', line: 92, end: 92, reason: '字段声明' }];
    for (const side of ['base', 'head']) {
      const fields = Array.from({ length: 500 }, (_, i) =>
        'int field' + i + ' = ' + (side === 'head' && [90, 410].includes(i) ? 2 : 1) + ';');
      files[side + '/Api.java'] = ['class Api {', ...fields, '}'].join('\n');
    }
  });
  await openReport(page);
  await expect(page.getByLabel('待审第 92 行')).toHaveAttribute('aria-current', 'location');
  await expect(page.getByLabel('待审第 92 行')).toBeInViewport();
  await expect(page.getByLabel('基线第 92 行')).toBeInViewport();
  const changes = page.getByRole('navigation', { name: '当前文件改动' });
  await expect(changes).toContainText('1 / 2 处改动');
  await button(page, '下一处改动').click();
  await expect(changes).toContainText('2 / 2 处改动');
  await expect(page.getByLabel('待审第 412 行')).toBeInViewport();
  await expect(page.getByLabel('基线第 412 行')).toBeInViewport();
  await button(page, '上一处改动').click();
  await expect(changes).toContainText('1 / 2 处改动');
  await button(page, '上一处改动').click();
  await expect(changes).toContainText('2 / 2 处改动');
  await button(page, '下一处改动').click();
  await expect(page.getByLabel('待审第 92 行')).toBeInViewport();
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('a missing file and a failed read stay distinct', async ({ page }) => {
  await mount(page, 390, undefined, 'sourceError');
  await openReport(page);
  await expect(base(page)).toContainText('int v = 1;');
  await expect(panel(page)).toContainText('待审源码读取失败');
  await expect(panel(page)).not.toContainText('没有此文件');
  expect((await focus(page)).content).toContain('改动后源码读取失败');
  expect((await focus(page)).content).not.toContain('没有此文件');
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('a new file keeps the full reading area and the selected line on a narrow screen', async ({ page }) => {
  await mount(page, 390, (report, files) => {
    report.lineGaps = [{ file: 'Api.java', side: 'head', line: 301, end: 301, reason: '字段声明' }];
    delete files['base/Api.java'];
    files['head/Api.java'] = Array.from({ length: 450 }, (_, i) => 'int v' + i + ';').join('\n');
  });
  await openReport(page);
  await expect(base(page)).toContainText('没有此文件');
  await expect(page.getByLabel('待审第 301 行')).toHaveAttribute('aria-current', 'location');
  await expect(page.getByLabel('待审第 301 行')).toBeInViewport();
  expect(await base(page).evaluate(el => el.clientHeight)).toBeLessThan(72);
  expect(await head(page).evaluate(el => el.clientHeight)).toBeGreaterThan(440);
});

test('an empty report does not invent methods or trigger source and AI reads', async ({ page }) => {
  await mount(page, 1280, report => {
    report.changedFiles = report.unmappedFiles = [];
    report.head = report.base;
  });
  await readReport(page);
  await expect(button(page, '版本与历史')).toBeVisible();
  await expect(methods(page)).toHaveCount(0);
  await expect(button(page, '问 AI')).toHaveCount(0);
  expect(await actions(page)).toEqual(['list', 'get']);
});

test('an unchanged snapshot is still browsable, including unchanged files without methods', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.changedFiles = report.unmappedFiles = [];
    report.head = { ...report.base, files: ['app/src/Api.java', 'shared/src/Api.java'] };
    report.base.files = report.head.files;
    for (const side of ['base', 'head']) {
      files[side + '/app/src/Api.java'] = 'class Api { int app; }';
      files[side + '/shared/src/Api.java'] = 'class Api { int shared; }';
    }
  });
  await openReport(page);
  await expect(node(page, 'app/src/Api.java')).toHaveAttribute('aria-current', 'page');
  await button(page, '变更文件 0').click();
  await expect(tree(page)).toContainText('本次比较没有文件变更');
  await expect(code(page)).toContainText('没有正文改动');
  await expect(head(page)).toHaveCount(0);
  await button(page, '工程目录').click();
  await expect(head(page)).toContainText('int app;');
  await expect(tree(page)).not.toContainText('仅显示报告中已知的文件');
  await node(page, 'app').click();
  await expect(node(page, 'app/src/Api.java')).not.toBeVisible();
  await selectFile(page, 'shared/src/Api.java');
  await expect(head(page)).toContainText('int shared;');
  await expect(base(page)).toHaveCount(0);
  await selectFile(page, 'app/src/Api.java');
  await expect(head(page)).toContainText('int app;');
  await expect(head(page)).not.toContainText('int shared;');
  expect(await actions(page)).not.toContain('assistant');
});

test('format-only entries are absent on first paint and stay readable from the full tree', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.base.files = report.head.files = ['A.xml', 'Api.java'];
    report.formatOnly = ['A.xml'];
    report.changedFiles.push('A.xml');
    report.unmappedFiles.push('A.xml');
    report.lineGaps = [{ file: 'A.xml', side: 'base', line: 1, end: 1, reason: '方法外' }];
    files['base/A.xml'] = files['head/A.xml'] = '<project/>\n';
  });
  await openReport(page);
  await expect(button(page, '变更文件 1')).toHaveAttribute('aria-pressed', 'true');
  await expect(node(page, 'A.xml')).toHaveCount(0);
  await expect(head(page)).toContainText('int v = 2;');
  expect((await calls(page)).filter((p: any) => p.action === 'source').map((p: any) => p.file)).toEqual(['Api.java', 'Api.java']);
  await button(page, '工程目录').click();
  await expect(node(page, 'A.xml')).not.toContainText('修改');
  await node(page, 'A.xml').click();
  await expect(head(page)).toContainText('<project/>');
  await expect(base(page)).toHaveCount(0);
  await expect(code(page)).not.toContainText('正文相同');
  await button(page, '变更文件 1').click();
  await expect(node(page, 'A.xml')).toHaveCount(0);
  await expect(head(page)).toContainText('int v = 2;');
  await expect(node(page, 'Api.java')).toHaveAttribute('aria-current', 'page');
});

test('a worktree with only line-ending changes opens an empty changes list without fetching every file', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    const paths = Array.from({ length: 788 }, (_, i) => 'module-' + i + '/pom.xml');
    report.head.ref = 'WORKTREE';
    report.base.files = report.head.files = ['README.md', ...paths];
    report.formatOnly = report.changedFiles = report.unmappedFiles = paths;
    files['base/' + paths[0]] = files['head/' + paths[0]] = '<project/>\n';
  });
  await openReport(page);
  await expect(button(page, '变更文件 0')).toHaveAttribute('aria-pressed', 'true');
  await expect(tree(page)).toContainText('本次比较只有格式变化');
  await expect(code(page)).toContainText('没有正文改动');
  await expect(head(page)).toHaveCount(0);
  await expect(base(page)).toHaveCount(0);
  await expect(code(page)).not.toContainText('pom.xml');
  expect(await actions(page)).toEqual(['list', 'get']);
  await selectFile(page, 'module-0/pom.xml');
  await expect(head(page)).toContainText('<project/>');
  await expect(base(page)).toHaveCount(0);
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('legacy snapshots skip equal text and retain real blanks and empty file operations', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.base.files = ['Api.java', 'Before.txt', 'Blank.txt', 'pom.xml'];
    report.head.files = ['Api.java', 'After.txt', 'Blank.txt', 'pom.xml'];
    report.changedFiles = [...report.base.files, 'After.txt'];
    files['base/pom.xml'] = '<project/>\n';
    files['head/pom.xml'] = '<project/>\r\n';
    files['base/Blank.txt'] = '\n';
    files['head/Blank.txt'] = '\n\n';
    files['base/Before.txt'] = files['head/After.txt'] = '';
  });
  await openReport(page);
  await expect(code(page)).toContainText('新增空文件');
  await expect(button(page, '变更文件 4')).toBeVisible();
  await expect(node(page, 'pom.xml')).toHaveCount(0);
  await expect(node(page, 'Blank.txt').getByTitle('新增 1 行')).toHaveText('+1');
  await expect(node(page, 'Before.txt').getByTitle('删除 0 行')).toHaveText('0');
  await expect(code(page)).not.toContainText(/pom.xml|正文相同/);
  await expect(node(page, 'After.txt')).toHaveAttribute('aria-current', 'page');
  await node(page, 'Before.txt').click();
  await expect(code(page)).toContainText('删除空文件');
  await node(page, 'Blank.txt').click();
  await expect(code(page)).toContainText('1 处改动');
  await expect(button(page, '变更文件 4')).toBeVisible();
});

test('legacy worktree clears repeated format-only candidates and opens the first real edit', async ({ page }, info) => {
  const paths = Array.from({ length: 777 }, (_, i) => 'demo/' + String(i).padStart(3, '0') + '/BatchPlan.java');
  await mount(page, 1280, (report, files) => {
    report.head.ref = 'WORKTREE';
    report.base.files = report.head.files = [...paths, 'Unrelated.java'];
    report.changedFiles = report.unmappedFiles = paths;
    for (const path of paths) {
      files['base/' + path] = 'class BatchPlan {\n    int count = 8;\n}\n';
      files['head/' + path] = 'class BatchPlan {\r\n    int count = 8;\r\n}\r\n';
    }
    for (const i of [27, 74, 580]) files['head/' + paths[i]] = 'class BatchPlan {\n    int count = 9;\n}\n';
  });
  await openReport(page);
  await expect(button(page, '变更文件 3')).toBeVisible();
  await expect(tree(page)).not.toContainText('正在核对');
  await expect(node(page, paths[27])).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('count = 9');
  await expect(code(page)).not.toContainText('正文相同');
  await expect(node(page, paths[0])).toHaveCount(0);
  expect((await calls(page)).some((p: any) => p.file === 'Unrelated.java')).toBe(false);
  await page.screenshot({ path: info.outputPath('real-edits.png') });
});

test('legacy equal-only report clears the comparison and remains browsable in the directory', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.base.files = report.head.files = report.changedFiles = ['Api.java', 'pom.xml'];
    files['base/Api.java'] = files['head/Api.java'];
    files['base/pom.xml'] = files['head/pom.xml'] = '<project/>';
  });
  await openReport(page);
  await expect(code(page)).toContainText('没有正文改动');
  await expect(button(page, '变更文件 0')).toBeVisible();
  await expect(code(page)).not.toContainText(/Api.java|pom.xml|正文相同/);
  await selectFile(page, 'pom.xml');
  await expect(head(page)).toContainText('<project/>');
  await expect(base(page)).toHaveCount(0);
  await button(page, '变更文件 0').click();
  await expect(code(page)).toContainText('没有正文改动');
});

test('legacy scan pauses in the project tree and late replies do not replace an explicit selection', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.base.files = report.head.files = report.changedFiles = ['Api.java', 'Jobs.java', 'Z.java'];
    files['head/Api.java'] = files['base/Api.java'];
    files['base/Jobs.java'] = files['head/Jobs.java'] = 'class Jobs {}';
    files['base/Z.java'] = 'class Z { int i = 1; }';
    files['head/Z.java'] = 'class Z { int i = 2; }';
  }, 'lateSource');
  await openReport(page);
  await page.waitForFunction(() => (window as any).fixture.resumeSource?.length === 2);
  await button(page, '工程目录').click();
  await expect(head(page)).toContainText('int v = 1;');
  await page.evaluate(async () => {
    (window as any).fixture.resumeSource.forEach((resume: () => void) => resume());
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect((await calls(page)).some((p: any) => p.file === 'Z.java')).toBe(false);
  await node(page, 'Z.java').click();
  await expect(head(page)).toContainText('int i = 2;');
  await button(page, '变更文件 1').click();
  await page.waitForFunction(() => (window as any).fixture.resumeSource?.length === 4);
  await page.evaluate(() => (window as any).fixture.resumeSource.slice(2).forEach((resume: () => void) => resume()));
  await expect(tree(page)).not.toContainText('正在核对');
  await expect(node(page, 'Z.java')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('int i = 2;');
});

test('unavailable evidence stays visible and cannot displace a confirmed change', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.base.files = report.head.files = report.changedFiles = ['Api.java', 'Blank.java', 'Jobs.java'];
    files['head/Api.java'] = files['base/Api.java'];
    files['base/Jobs.java'] = 'old job';
    files['head/Jobs.java'] = 'new job';
  }, 'unavailable');
  await openReport(page);
  await expect(node(page, 'Blank.java')).toContainText('待核对');
  await expect(node(page, 'Jobs.java')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('new job');
  await expect(node(page, 'Api.java')).toHaveCount(0);
});

test('paged frozen directories retain added and deleted files and can find files beyond the first page', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    const unchanged = Array.from({ length: 204 }, (_, i) => 'Unchanged' + String(i).padStart(3, '0') + '.java');
    report.changedFiles = ['Api.java', 'New.java', 'Old.java'];
    report.lineStats = [['Old.java', 0, 1], ['Api.java', 1, 1], ['New.java', 1, 0]];
    report.base.files = ['Api.java', 'Old.java', ...unchanged];
    report.head.files = ['Api.java', 'New.java', ...unchanged];
    files['base/Old.java'] = 'class Old {}';
    files['head/New.java'] = 'class New {}';
    files['base/Unchanged203.java'] = files['head/Unchanged203.java'] = 'class Unchanged203 {}';
  }, 'paged');
  await openReport(page);
  await expect(head(page)).toContainText('int v = 2;');
  expect(await actions(page)).toEqual(['list', 'get', 'get', 'source', 'source']);
  await expect(button(page, '变更文件 3')).toHaveAttribute('aria-pressed', 'true');
  await expect(node(page, 'Api.java')).toContainText('修改');
  await expect(node(page, 'Old.java').getByTitle('删除', { exact: true })).toBeVisible();
  await expect(node(page, 'New.java').getByTitle('新增', { exact: true })).toBeVisible();
  await expect(node(page, 'Old.java').getByTitle('新增 0 行')).toHaveText('0');
  await expect(node(page, 'Old.java').getByTitle('删除 1 行')).toHaveText('−1');
  await expect(node(page, 'New.java').getByTitle('新增 1 行')).toHaveText('+1');
  await expect(node(page, 'New.java').getByTitle('删除 0 行')).toHaveText('0');
  await expect(node(page, 'Api.java').getByTitle('删除 1 行')).toHaveText('−1');
  await expect(node(page, 'Api.java').getByTitle('新增 1 行')).toHaveText('+1');
  await expect(node(page, 'Unchanged203.java')).toHaveCount(0);
  await button(page, '工程目录').click();
  const search = tree(page).getByLabel('查找文件');
  await search.fill('unchanged203');
  await node(page, 'Unchanged203.java').click();
  await expect(search).toHaveValue('');
  await expect(node(page, 'Unchanged203.java')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('class Unchanged203 {}');
  await selectFile(page, 'Old.java');
  await expect(base(page)).toContainText('class Old {}');
  await expect(head(page)).toContainText('没有此文件');
  await expect(button(page, '基线第 1 行')).toHaveAttribute('aria-current', 'location');
});

test('compact changed files keep aligned sticky line counts, distinct paths and unknowns without extra reads', async ({ page }, info) => {
  const first = 'odrms-base/src/main/java/demo/BatchPlanMapper.java';
  const other = 'odrms-job/src/main/java/demo/BatchPlanMapper.java';
  const long = 'odrms-job/src/main/java/demo/VeryLongAndDetailedBatchPlanNotificationConfigurationProvider.java';
  const extra = Array.from({ length: 45 }, (_, i) => 'service/impl/Task' + String(i).padStart(2, '0') + '.java');
  await mount(page, 1440, (report, files) => {
    report.changedFiles = report.base.files = report.head.files = [first, other, long, ...extra];
    report.lineStats = [[first, 6, 0], [other, 12345, 17], ...extra.map((p, i): [string, number, number] => [p, i + 1, i])];
    files['base/' + first] = 'public interface BatchPlanMapper {\n}';
    files['head/' + first] = 'public interface BatchPlanMapper {\n    @Select("select * from batch_plan")\n    List<BatchPlan> findAll();\n\n    @Delete("delete from batch_plan where id = #{id}")\n    int remove(long id);\n\n}';
  });
  await openReport(page);
  await expect(head(page)).toContainText('findAll');
  const added = tree(page).getByText('新增行', { exact: true }), deleted = tree(page).getByText('删除行', { exact: true });
  const row = node(page, first);
  await expect(row).toHaveAttribute('aria-current', 'page');
  await expect(row.getByTitle('新增 6 行')).toHaveText('+6');
  await expect(row.getByTitle('删除 0 行')).toHaveText('0');
  await expect(node(page, other).getByTitle('新增 12345 行')).toHaveText('+12345');
  await expect(node(page, long).getByTitle('删除行数未知')).toHaveText('—');
  await expect(button(page, '统计行数')).toHaveCount(0);
  for (const width of [220, 463]) {
    await tree(page).evaluate((el, w) => { el.style.flex = '0 0 ' + w + 'px'; }, width);
    await expect(added).toBeInViewport();
    await expect(deleted).toBeInViewport();
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(width > 320 ? 23 : 32);
    expect(await node(page, long).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect((await row.getByTitle('新增 6 行').boundingBox())!.x).toBe((await added.boundingBox())!.x);
    expect((await node(page, other).getByTitle('删除 17 行').boundingBox())!.x).toBe((await deleted.boundingBox())!.x);
  }
  await page.screenshot({ path: info.outputPath('compact-files.png') });
  const top = (await added.boundingBox())!.y;
  await node(page, extra[44]).scrollIntoViewIfNeeded();
  expect((await added.boundingBox())!.y).toBe(top);
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
});

test('old executors automatically count visible changes on open, scroll and search without selecting files', async ({ page }, info) => {
  const paths = Array.from({ length: 60 }, (_, i) => 'lib/Item' + String(i).padStart(2, '0') + '.java');
  await mount(page, 1280, (report, files) => {
    report.changedFiles = report.base.files = report.head.files = ['Api.java', 'Blank.java', ...paths];
    for (const path of paths) {
      files['base/' + path] = 'a\nb\nc\n';
      files['head/' + path] = 'a\nx\ny\nc\n';
    }
  }, 'unavailable');
  await openReport(page);
  await tree(page).evaluate(el => { el.style.flex = '0 0 390px'; });
  await expect(node(page, 'Api.java').getByTitle('新增 1 行')).toHaveText('+1');
  await expect(node(page, paths[0]).getByTitle('新增 2 行')).toHaveText('+2');
  await expect(node(page, paths[27]).getByTitle('删除 1 行')).toHaveText('−1');
  await expect(node(page, 'Blank.java').getByTitle('删除行数未知')).toHaveText('—');
  const automatic = tree(page).getByRole('checkbox', { name: '自动统计' });
  await expect(automatic).toBeChecked();
  await page.screenshot({ path: info.outputPath('automatic-counts.png') });
  const reads = (await calls(page)).filter((p: any) => p.action === 'source').map((p: any) => p.file);
  expect(reads.filter((p: string) => p === 'Api.java')).toHaveLength(2);
  expect(reads.filter((p: string) => p === 'Blank.java')).toHaveLength(2);
  expect(reads).not.toContain(paths[59]);
  await automatic.uncheck();
  await node(page, paths[59]).scrollIntoViewIfNeeded();
  await expect(node(page, paths[59]).getByTitle('新增行数未知')).toHaveText('—');
  await automatic.check();
  await expect(node(page, paths[59]).getByTitle('新增 2 行')).toHaveText('+2');
  await tree(page).getByLabel('查找文件').fill('Item00');
  await expect(node(page, paths[0]).getByTitle('新增 2 行')).toHaveText('+2');
  await expect(head(page)).toContainText('int v = 2;');
  expect((await calls(page)).filter((p: any) => p.file === paths[0])).toHaveLength(2);
});

test('a hidden legacy directory starts counting when shown and follows the filter', async ({ page }) => {
  const paths = Array.from({ length: 80 }, (_, i) => 'src/Mapper' + String(i).padStart(2, '0') + '.xml');
  await mount(page, 390, (report, files) => {
    report.changedFiles = report.base.files = report.head.files = ['Api.java', ...paths];
    for (const path of paths) {
      files['base/' + path] = '<mapper/>\n';
      files['head/' + path] = '<mapper>\n</mapper>\n';
    }
  });
  await openReport(page);
  await expect(head(page)).toContainText('int v = 2;');
  expect(await actions(page)).toEqual(['list', 'get', 'source', 'source']);
  await button(page, '变更 81').click();
  await expect(node(page, paths[0]).getByTitle('新增 2 行')).toHaveText('+2');
  await tree(page).getByLabel('查找文件').fill('Mapper79');
  await expect(node(page, paths[79]).getByTitle('删除 1 行')).toHaveText('−1');
  expect((await calls(page)).some((p: any) => p.file === paths[50])).toBe(false);
});

test('a delayed snapshot shows pending counts and does not block other visible files', async ({ page }) => {
  await mount(page, 1280, (report, files) => {
    report.changedFiles = report.base.files = report.head.files = ['Api.java', 'Jobs.java', 'Task.java'];
    for (const path of ['Jobs.java', 'Task.java']) {
      files['base/' + path] = 'a\nb\nc';
      files['head/' + path] = 'a\nc';
    }
  }, 'lateSource');
  await openReport(page);
  await expect(node(page, 'Jobs.java').getByTitle('正在统计删除行')).toHaveText('…');
  await expect(node(page, 'Task.java').getByTitle('删除 1 行')).toHaveText('−1');
  await node(page, 'Jobs.java').click();
  await page.evaluate(() => (window as any).fixture.resumeSource.forEach((resume: () => void) => resume()));
  await expect(node(page, 'Jobs.java').getByTitle('删除 1 行')).toHaveText('−1');
  await expect(node(page, 'Jobs.java')).toHaveAttribute('aria-current', 'page');
  expect((await calls(page)).filter((p: any) => p.file === 'Jobs.java')).toHaveLength(2);
});

for (const width of [1280, 390]) test('changed files are searchable by full path without fetching unrelated sources at ' + width, async ({ page }, info) => {
  const first = 'module-000/src/Api.java', last = 'module-199/src/Api.java';
  await mount(page, width, (report, files) => {
    const paths = Array.from({ length: 200 }, (_, i) => 'module-' + String(i).padStart(3, '0') + '/src/Api.java');
    report.changedFiles = [...paths, last];
    report.lineStats = paths.map(path => [path, 1, 1]);
    report.unmappedFiles = [...paths];
    report.base.files = report.head.files = [...paths, 'module-199/src/Unchanged.java'];
    for (const path of [first, last]) {
      files['base/' + path] = 'old ' + path;
      files['head/' + path] = 'new ' + path;
    }
  });
  await openReport(page);
  await expect(head(page)).toContainText('new ' + first);
  if (width === 390) await button(page, '变更 200').click();
  await expect(button(page, '变更文件 200')).toHaveAttribute('aria-pressed', 'true');
  await expect(node(page, last)).toHaveCount(0);
  await button(page, '显示更多').click();
  await expect(node(page, last)).toContainText('module-199/src');
  const search = tree(page).getByLabel('查找文件');
  await search.fill('Unchanged');
  await expect(tree(page)).toContainText('没有匹配的文件');
  await search.fill('MODULE-199');
  await expect(node(page, first)).toHaveCount(0);
  await expect(node(page, last)).toBeVisible();
  await page.screenshot({ path: info.outputPath('change-list.png') });
  await node(page, last).click();
  await expect(head(page)).toContainText('new ' + last);
  if (width === 390) await button(page, '变更 200').click();
  await expect(search).toHaveValue('MODULE-199');
  await expect(node(page, last)).toHaveAttribute('aria-current', 'page');
  await tree(page).getByRole('button', { name: '工程目录' }).click();
  await expect(search).toHaveValue('');
  await expect(node(page, last)).toHaveAttribute('aria-current', 'page');
  expect((await calls(page)).filter((p: any) => p.action === 'source').map((p: any) => p.file)).toEqual([first, first, last, last]);
});

test('detached methods after the first 32 remain selectable', async ({ page }) => {
  await mount(page, 390, report => {
    report.unreachedMethods = Array.from({ length: 33 }, (_, n) => 'Api#orphan' + n + '()');
    report.base.methods = report.unreachedMethods.map((id, i) => ({
      id, name: 'orphan' + i, owner: 'Api', file: 'Api.java', line: 2, end: 2, calls: [], features: [], steps: [], bodyHash: id,
    }));
  });
  await openReport(page);
  await selectMethod(page, 'Api.orphan32');
  await expect(methods(page).locator('option:checked')).toContainText('Api.orphan32');
  await expect(button(page, '基线第 2 行')).toHaveAttribute('aria-current', 'location');
});

for (const width of [1280, 390]) test('Thoughts follows selected lines and version-specific calls without a separate chat at ' + width, async ({ page }) => {
  await mount(page, width, uncoveredChanges);
  await openReport(page);
  await button(page, '基线第 4 行').click();
  await expect(methods(page).locator('option:checked')).toContainText('Jobs.oldJob');
  await expect(button(page, '问 AI')).toHaveCount(0);
  await expect(ai(page)).toHaveCount(0);
  const before = await focus(page);
  expect(before).toMatchObject({ key: 'java-review:test-id', sessionId: 'fixture', workingDir: '/fixture', execKey: 'local',
    label: '走查 · Jobs.java', detail: expect.stringContaining('Diff · 改动前 L4 · Jobs.oldJob') });
  expect(before.content).toContain('Jobs#oldJob()');
  expect(before.content).toContain('− L4   void oldJob()');
  expect(before.content).toContain('+ L5   void newJob()');
  await button(page, '待审第 5 行').click();
  expect((await focus(page)).detail).toContain('改动后 L5 · Jobs.newJob');
  await button(page, '处理流').click();
  await callers(page).getByRole('button', { name: /Jobs.refresh/ }).click();
  const flow = await focus(page);
  expect(flow.key).toBe(before.key);
  expect(flow.detail).toContain('处理流 · 改动后 L3');
  expect(flow.content).toContain('已走路径 Jobs#refresh() → Jobs#newJob()');
  expect(flow.content).toContain('谁调用它 Jobs#dispatch()');
  expect(flow.content).not.toContain('oldJob');
  await button(page, '改动前').click();
  expect((await focus(page)).content).toContain('它调用谁 Jobs#oldJob()');
  expect((await focus(page)).content).not.toContain('newJob');
  await fits(page);
  await button(page, '版本与历史').click();
  expect(await focus(page)).toBeNull();
  expect(await actions(page)).not.toContain('assistant');
});

// OpenSpec 样例均使用事先生成的静态报告，#207 源码来自同一份特征证据。
if (reports) for (const width of [1280, 390]) {
  test('flight query follows a version-specific call to the cache and back at ' + width, async ({ page }, info) => {
    await mount(page, width, 128);
    await openReport(page);
    await expect(base(page)).toContainText('return FlightDao.select(id);');
    await expect(head(page)).toContainText('return CacheAside.load(id);');
    if (width < 820) await expect(tree(page)).not.toBeVisible();
    else await expect(node(page, 'demo/FlightService.java')).toHaveAttribute('aria-current', 'page');
    await fits(page);
    await page.screenshot({ path: info.outputPath('diff.png') });

    await button(page, '处理流').click();
    await expect(callers(page)).toContainText('FlightApi.get');
    await expect(callers(page)).toContainText('ExportApi.csv');
    await expect(targets(page)).toContainText('CacheAside.load');
    await expect(targets(page)).not.toContainText('FlightDao.select');
    await button(page, '改动前').click();
    await expect(targets(page)).toContainText('FlightDao.select');
    await expect(targets(page)).not.toContainText('CacheAside.load');
    await button(page, '改动后').click();
    await targets(page).getByRole('button', { name: /CacheAside\.load/ }).click();
    await expect(callers(page)).toContainText('FlightService.find');
    for (const name of ['CacheDao.get', 'FlightDao.select', 'CacheDao.put']) await expect(targets(page)).toContainText(name);
    await expect(trail(page)).toContainText('FlightService.find');
    if (width >= 820) await expect(node(page, 'demo/CacheAside.java')).toHaveAttribute('aria-current', 'page');
    await fits(page);
    await page.screenshot({ path: info.outputPath('flow.png') });

    await targets(page).getByRole('button', { name: /CacheDao\.put/ }).click();
    await expect(callers(page)).toContainText('CacheAside.load');
    await expect(trail(page)).toContainText('CacheAside.load');
    await button(page, 'Diff').click();
    await expect(methods(page).locator('option:checked')).toContainText('CacheDao.put');
    await expect(button(page, '待审第 9 行')).toHaveAttribute('aria-current', 'location');
    await expect(head(page)).toContainText('REPLACE INTO flight_cache');
    await button(page, '处理流').click();
    await trail(page).getByRole('button', { name: /FlightService\.find/ }).click();
    await expect(targets(page)).toContainText('CacheAside.load');
    await callers(page).getByRole('button', { name: /ExportApi\.csv/ }).click();
    await expect(targets(page)).toContainText('FlightService.find');
    await button(page, 'Diff').click();
    await expect(head(page)).toContainText('class ExportApi');
    await openDirectory(page);
    await expect(node(page, 'demo/ExportApi.java')).toHaveAttribute('aria-current', 'page');
    await page.screenshot({ path: info.outputPath('directory.png') });
    await selectFile(page, 'demo/CacheAside.java');
    await expect(head(page)).toContainText('CacheDao.put(row);');
    await expect(base(page)).toContainText('没有此文件');
    await expect(code(page)).not.toContainText('return FlightDao.select(id);');
    await fits(page);
    await page.screenshot({ path: info.outputPath('new-file.png') });
    expect(await actions(page)).not.toContain('assistant');
  });

  test('batch jobs with identical schedules keep their own callers and sources at ' + width, async ({ page }, info) => {
    await mount(page, width, 207);
    await openReport(page);
    await expect(base(page)).toContainText('synchronized (InvBatch.class)');
    await expect(head(page)).toContainText('class InvBatch');
    await expect(head(page)).toContainText('rows.parallelStream()');
    await fits(page);
    await page.screenshot({ path: info.outputPath('batch-diff.png') });
    await button(page, '处理流').click();
    await expect(callers(page)).toContainText('InvJob.tick01');
    await expect(callers(page)).not.toContainText('PnrJob.');
    await expect(callers(page)).not.toContainText('InvJob.tick16');
    await callers(page).getByRole('button', { name: '更多调用' }).click();
    await expect(callers(page)).toContainText('InvJob.tick16');
    await expect(targets(page)).toContainText('BatchDao.save');
    await button(page, 'Diff').click();
    await selectFile(page, 'demo/PnrBatch.java');
    await expect(base(page)).toContainText('synchronized (PnrBatch.class)');
    await expect(head(page)).toContainText('class PnrBatch');
    await button(page, '处理流').click();
    await expect(callers(page)).toContainText('PnrJob.tick01');
    await expect(callers(page)).not.toContainText('InvJob.');
    await fits(page);
    await page.screenshot({ path: info.outputPath('batch-flow.png') });
    await callers(page).getByRole('button', { name: /PnrJob\.tick01/ }).click();
    await expect(targets(page)).toContainText('PnrBatch.run');
    await expect(targets(page)).not.toContainText('InvBatch.run');
    await button(page, 'Diff').click();
    await expect(head(page)).toContainText('class PnrJob');
    await expect(methods(page).locator('option:checked')).toContainText('PnrJob.tick01');
    expect(await actions(page)).not.toContain('start');
  });
}

// B12 只读取指定的多模块历史报告。旧快照未保存完整目录，不能从实时工作区补读。
const pilot = process.env.AWU_JAVA_REVIEW_PILOT;
if (pilot) for (const file of ['report.json', 'validation-report.json']) {
  test('B12 multi-module review interactions · ' + file, async ({ page }, info) => {
    test.setTimeout(90_000);
    await mount(page, 1280, join(pilot, file));
    await openReport(page);
    await expect(tree(page)).toContainText('仅显示报告中已知的文件');
    const path = 'spring-petclinic-customers-service/src/main/java/org/springframework/samples/petclinic/customers/web/PetResource.java';
    await expect(node(page, path)).toHaveAttribute('aria-current', 'page');
    await expect(methods(page).locator('option:checked')).toContainText(
      file === 'report.json' ? /PetResource[.#]processUpdateForm/ : /PetResource[.#]processCreationForm/);
    const options = await methods(page).locator('option').allTextContents();
    expect(options.length).toBeGreaterThanOrEqual(7);
    expect(new Set(options).size).toEqual(options.length);
    await selectMethod(page, 'PetResource.save');
    await button(page, '处理流').click();
    await expect(callers(page)).toContainText('PetResource.processUpdateForm');
    await expect(callers(page)).toContainText('PetResource.processCreationForm');
    await fits(page);
    await page.screenshot({ path: info.outputPath('multi.png') });
    await button(page, 'Diff').click();
    const samples = await page.evaluate(async () => {
      const times = [];
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择方法"]')!;
      for (let i = -2; i < 20; i++) {
        await frame();
        const t0 = performance.now();
        const index = Math.abs(i % 2);
        select.selectedIndex = index;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await frame();
        await frame();
        if (select.selectedIndex !== index) throw new Error('未切换方法');
        if (i >= 0) times.push(performance.now() - t0);
      }
      return times;
    });
    await info.attach('timings-ms', { body: JSON.stringify({ switchMethod: samples }), contentType: 'application/json' });
    expect(await actions(page)).not.toContain('assistant');
    expect((await calls(page)).filter((p: any) => p.action === 'source').every((p: any) => p.file === path)).toBe(true);
  });
}
