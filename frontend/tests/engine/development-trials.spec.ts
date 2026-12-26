import { test, expect, type FrameLocator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const review = '[试用新版](#awu-trial/java-review)';
const desktop = '[试用新版](#awu-trial/desktop)';
const path = 'trial-previews/java-review.awu-trial.html', previous = 'trial-previews/old.awu-trial.html';
const pair = '[试用新版](' + path + ') [对比原版](' + previous + ')';
const offline = '<button onclick="this.textContent=\'已点击\'">新版按钮</button><script>' +
  'try{top.document.title="unexpected"}catch(e){document.body.append("父页面不可读")}' +
  'fetch("/blocked-probe").catch(()=>document.body.append("访问被阻止"));</script>';

async function mount(page: Page, content: string, width = 1280, html = offline) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width, height: 820 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/blocked-probe') errors.push('network request');
    if (url.origin !== test.info().project.use.baseURL || url.pathname === '/blocked-probe') return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{font:14px system-ui;margin:0}' +
      '.app-root{--theme-text:#e6ecf4;--theme-text-muted:#a7b2c2;--theme-bg:#171d28;--theme-bg-secondary:#202838;' +
      '--theme-border:#374256;--theme-accent:#5084dc;height:100vh;background:var(--theme-bg);color:var(--theme-text)}</style>' +
      '<div class="app-root"><div id="root" style="height:100%"></div></div>' +
      '<script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};' +
      'window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>' });
  });
  const file = (text: string) => {
    const byteLength = Buffer.byteLength(text);
    return { text, byteLength, readByteLength: byteLength, version: { exists: true, byteLength,
      sha256: createHash('sha256').update(text).digest('hex'), fileId: 'f', modifiedNs: '1', changedNs: '1' } };
  };
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async ({ content, files, review }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { api, getCurrentUserProfile } = await import('/src/api.ts');
    const { ChatPane } = await import('/src/components/ChatPane.tsx');
    const { DesktopTrialContext } = await import('/src/components/DesktopTrialContext.ts');
    const { WorkspaceDocuments } = await import('/src/utils/workspaceDocuments.ts');
    const { backendCatalog } = await import('/src/backendCatalog.ts');
    const { AppModalVisibilityContext, WorkbenchInteractionContext } = await import('/src/components/AppModalPortal.tsx');
    const root = createRoot(document.getElementById('root')!);
    const user = getCurrentUserProfile(), backends = [{ id: 'fake', label: '演示', type: 'openai-compatible' }];
    const f: any = (window as any).trialHost = { session: 'demo', visible: true, frozen: false,
      online: true, reads: [], listeners: new Set(), active: true };
    const meta = (id: string) => ({ id, sessionType: 'normal', execKey: 'fixture-node', workingDir: '/' + id,
      backendId: 'fake', title: '当前项目', codexConnectionMode: f.ssh ? 'ssh' : '' });
    api.peekSessionMeta = meta;
    api.loadSessionMeta = async (id: string) => meta(id);
    api.loadSession = async (id: string) => ({ ...meta(id), messages: [
      { id: 'question', role: 'user', content: review },
      { id: 'error', role: 'assistant', content: review, error: '中断' },
      { id: 'example', role: 'assistant', content: review + '\n说明', contentBlocks: [
        { type: 'text', text: review }, { type: 'text', text: '说明' }] },
      { id: 'answer', role: 'assistant', content, contentBlocks: [{ type: 'text', text: content }] },
    ] });
    api.onSessionConnectionStatus = (_id: string, cb: any) => { cb(true); return () => {}; };
    api.onExecutorConnectionStatus = (executor: string, cb: any) => {
      if (executor !== 'fixture-node') throw Error('unexpected executor ' + executor);
      f.listeners.add(cb); cb(f.online); return () => f.listeners.delete(cb);
    };
    f.onlineChange = (online: boolean) => { f.online = online; f.listeners.forEach((cb: any) => cb(online)); };
    api.listSessions = async () => [];
    api.getSessionRunState = async () => ({ status: 'ok', busy: false });
    api.seqtaskGet = async () => ({ status: 'ok', seqTasks: [], seqAuto: true });
    api.listSessionSkillCommands = async () => ({ status: 'ok', commands: [] });
    backendCatalog.read = async () => backends;
    api.javaReview = async (session: string, executor: string, workingDir: string) => ({
      list: async () => { f.reads.push(['list', session, executor, workingDir]); return { reviews: f.reports || [] }; },
      get: async (reviewId: string) => {
        f.reads.push(['get', reviewId]);
        const saved = f.reports.find((item: any) => item.reviewId === reviewId);
        const snapshot = (commit: string) => ({ commit, id: commit, ref: commit, methods: [], diagnostics: [] });
        return { reviewId, base: snapshot(saved.base), head: snapshot(saved.head), entries: [], changedFiles: [],
          unmappedFiles: [], diagnostics: [] };
      },
      extension: async (name: string) => { f.reads.push([name]); throw Error('unexpected extension'); },
    });
    api.workspaceDocuments = async (session: string, executor: string, workingDir: string, current: () => boolean) => {
      const identity = { sessionId: session, ownerId: user.userId, workingDir,
        executorInstance: 'test', workspaceRevision: '0'.repeat(64) };
      return WorkspaceDocuments.connect({ user: user.userId, session, executor, workingDir },
        async (node: string, method: string, args: any[]) => {
          if (node !== 'fixture-node' || session !== args[0] || workingDir !== '/' + session) throw Error('wrong scope');
          if (method === 'sessionWorkbenchCapabilities') return { status: 'ok', protocolVersion: 1, identity,
            capabilities: { viewMode: 1, windowHandoff: 1, documents: 1, languageServices: 1, terminal: 1 } };
          f.reads.push([method, args[2], args[3]]);
          if (method !== 'workspaceDocumentRead' || args[1] !== JSON.stringify(identity)) throw Error('unexpected read');
          const relativePath = args[2];
          return { status: 'ok', ...files[relativePath], document: { source: 'executor', workspace: identity,
            relativePath, canonicalPath: workingDir + '/' + relativePath }, reasonCode: '', writeReasonCode: '',
            complete: true, editable: false, canSave: false, controlRevision: 0, encoding: 'utf-8', eol: 'lf', bom: '' };
        }, current);
    };
    f.render = () => root.render(React.createElement(DesktopTrialContext.Provider, {
      value: f.desktop ? (...args: any[]) => { f.opened = { count: args.length, trigger: args[0]?.getAttribute('aria-label') }; } : null,
    }, React.createElement(AppModalVisibilityContext.Provider, { value: f.visible },
      React.createElement(WorkbenchInteractionContext.Provider, { value: f.frozen }, React.createElement(ChatPane, {
        paneId: 0, sessionId: f.session, isVisible: f.active, isFocused: true, onFocus: () => {}, backends,
        config: { fontSize: 14, renderMarkdown: true }, currentUser: user, themeBorderFocused: '#222',
        isMobile: innerWidth < 700, onRequestNewSession: () => {},
      })))));
    f.render();
  }, { content, review, files: { [path]: file(html), [previous]: file('<p>原版内容</p>') } });
  await expect(page.locator('.chat-textarea')).toBeVisible();
  return errors;
}

const action = (page: Page, name = '试用新版') => page.getByRole('button', { name, exact: true });
const dialog = (page: Page) => page.getByRole('dialog', { name: '开发版试用' });
const reads = (page: Page) => page.evaluate(() => (window as any).trialHost.reads);
const update = (page: Page, patch: object) => page.evaluate(patch => {
  const f = (window as any).trialHost; Object.assign(f, patch); f.render();
}, patch);
const frame = (page: Page) => page.frameLocator('iframe[title="离线试用"]:visible').frameLocator('iframe[title="试用页面"]');

test('a completed chat delivery opens only the current report list on demand and preserves drafts', async ({ page }) => {
  const errors = await mount(page, '改好了。\n\n' + review);
  await expect(action(page)).toHaveCount(1);
  await page.locator('.chat-textarea').fill('继续改这里');
  expect(await reads(page)).toEqual([]);
  await action(page).click();
  await expect(dialog(page)).toContainText('当前会话还没有走查报告');
  expect(await reads(page)).toEqual([['list', 'demo', 'fixture-node', '/demo']]);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(action(page)).toBeFocused();
  await expect(page.locator('.chat-textarea')).toHaveValue('继续改这里');
  expect(errors).toEqual([]);
});

test('a desktop delivery opens the launcher only on click and never requests a report or file', async ({ page }) => {
  const errors = await mount(page, '已完成。\n\n' + desktop);
  await expect(action(page)).toBeDisabled();
  await expect(page.getByText('请在新版 AWU 桌面主窗口中使用')).toBeVisible();
  await update(page, { desktop: true });
  await expect(action(page)).toBeEnabled();
  for (const gate of ['frozen', 'visible', 'active']) {
    await update(page, { [gate]: gate === 'frozen' });
    await expect(action(page)).toBeDisabled();
    await update(page, { [gate]: gate !== 'frozen' });
    await expect(action(page)).toBeEnabled();
  }
  expect(await page.evaluate(() => (window as any).trialHost.opened)).toBeUndefined();
  await action(page).click();
  expect(await page.evaluate(() => (window as any).trialHost.opened)).toEqual({ count: 1, trigger: null });
  await expect(dialog(page)).toHaveCount(0);
  expect(await reads(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('Java review deliveries stay separate from the full app entry in the desktop More menu', async ({ page }) => {
  const errors = await mount(page, review);
  await update(page, { desktop: true });
  await action(page).click();
  await expect(dialog(page)).toContainText('当前会话还没有走查报告');
  await expect(action(page, '试用开发版')).toHaveCount(0);
  await action(page, '退出试用').click();
  const more = action(page, '更多输入工具');
  await more.click();
  await page.getByRole('dialog', { name: '更多输入工具' }).getByRole('button', { name: '试用新版', exact: true }).click();
  await expect(dialog(page)).toContainText('当前会话还没有走查报告');
  await action(page, '试用开发版').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).trialHost.opened)).toEqual({ count: 1, trigger: '更多输入工具' });
  expect(errors).toEqual([]);
});

test('a narrow chat can open from More without a delivery, or enter checked paths', async ({ page }, info) => {
  const errors = await mount(page, '普通回复', 390);
  await expect(action(page)).toHaveCount(0);
  const more = action(page, '更多输入工具');
  await more.click();
  expect(await reads(page)).toEqual([]);
  await action(page).click();
  await expect(dialog(page)).toContainText('当前会话还没有走查报告');
  await expect(action(page, '选择走查报告')).toHaveCount(0);
  expect(await reads(page)).toEqual([['list', 'demo', 'fixture-node', '/demo']]);
  expect(await dialog(page).evaluate(element => element.clientHeight < innerHeight * .7)).toBeTruthy();
  await page.screenshot({ path: info.outputPath('menu.png') });
  await action(page, '退出试用').click();
  await expect(more).toBeFocused();
  await more.click(); await action(page).click();
  await page.getByText('打开其他试用文件').click();
  await page.getByLabel(/新版文件/).fill('../' + path);
  await expect(action(page, '打开试用文件')).toBeDisabled();
  await page.getByLabel(/新版文件/).fill(path);
  await action(page, '打开试用文件').click();
  await expect(action(page, '启用页面脚本')).toBeVisible();
  expect(await dialog(page).evaluate(d => d.scrollWidth <= d.clientWidth)).toBeTruthy();
  expect(errors).toEqual([]);
});

test('More immediately offers the latest review and reads only the selected report', async ({ page }, info) => {
  const errors = await mount(page, '普通回复', 390);
  await update(page, { reports: [
    { reviewId: 'latest', createdAt: 1767225600, base: 'a'.repeat(40), head: 'WORKTREE', total: 3, affected: 2 },
    { reviewId: 'older', createdAt: 1767139200, base: 'b'.repeat(40), head: 'c'.repeat(40), total: 0, affected: 0 },
  ] });
  await action(page, '更多输入工具').click();
  await action(page).click();
  const latest = dialog(page).getByRole('button', { name: /查看最近一次走查/ });
  await expect(latest).toHaveAttribute('title', 'aaaaaaaaaa → 工作区');
  await expect(latest).not.toContainText('个入口');
  const older = dialog(page).getByTitle('bbbbbbbbbb → cccccccccc');
  await expect(older).toBeHidden();
  await expect(page.getByLabel(/新版文件/)).toBeHidden();
  await page.screenshot({ path: info.outputPath('latest.png') });
  await dialog(page).getByText(/更早的报告/).click();
  await expect(older).toBeVisible();
  expect(await reads(page)).toEqual([['list', 'demo', 'fixture-node', '/demo']]);
  await older.click();
  await expect(dialog(page).getByRole('region', { name: '代码走查' })).toBeVisible();
  await expect(dialog(page).getByText('打开其他试用文件')).toHaveCount(0);
  expect(await reads(page)).toEqual([['list', 'demo', 'fixture-node', '/demo'], ['get', 'older']]);
  await action(page, '切换报告').click();
  await expect(latest).toBeVisible();
  await expect(dialog(page).getByText('打开其他试用文件')).toBeVisible();
  expect(errors).toEqual([]);
});

test('file snapshots require separate activation and reload, keep state and stop on disconnect', async ({ page }) => {
  const errors = await mount(page, pair);
  await expect(action(page)).toHaveCount(1);
  expect(await reads(page)).toEqual([]);
  await action(page).click();
  const run = action(page, '启用页面脚本');
  await expect(run).toBeVisible();
  await expect(page.locator('iframe[title="离线试用"]')).toHaveCount(0);
  expect(await reads(page)).toEqual([['workspaceDocumentRead', path, false]]);
  await run.click();
  await expect(frame(page).locator('body')).toContainText('父页面不可读访问被阻止');
  await frame(page).getByText('新版按钮').click();
  await action(page, '原版').click();
  await run.click();
  await expect(frame(page).getByText('原版内容')).toBeVisible();
  await action(page, '新版').click();
  await expect(frame(page).getByText('已点击')).toBeVisible();
  await action(page, '重新加载').click();
  await expect(run).toBeVisible();
  await expect(page.locator('iframe[title="离线试用"]:visible')).toHaveCount(0);
  expect(await reads(page)).toEqual([path, previous, path].map(name => ['workspaceDocumentRead', name, false]));
  await page.evaluate(() => { const f = (window as any).trialHost; f.onlineChange(false); f.onlineChange(true); });
  await expect(dialog(page)).toContainText('试用已停止');
  await expect(page.locator('iframe[title="离线试用"]')).toHaveCount(0);
  await action(page, '退出试用').click();
  expect(errors).toEqual([]);
});

test('hidden, frozen and replaced panes never restore a prior trial', async ({ page }) => {
  const errors = await mount(page, review);
  for (const [key, value] of Object.entries({ visible: false, active: false, frozen: true })) {
    await action(page).click();
    await expect(dialog(page)).toContainText('当前会话还没有走查报告');
    await update(page, { [key]: value });
    await expect(page.locator('dialog[aria-label="开发版试用"]')).toHaveCount(0);
    await update(page, { [key]: !value });
    await expect(action(page)).toBeEnabled();
    await expect(dialog(page)).toHaveCount(0);
  }
  await action(page).click();
  await expect(dialog(page)).toContainText('当前会话还没有走查报告');
  await update(page, { session: 'other', ssh: true });
  await expect(dialog(page)).toHaveCount(0);
  await expect(action(page)).toBeDisabled();
  expect(await reads(page)).toHaveLength(4);
  expect(errors).toEqual([]);
});

async function flightDiff(sample: FrameLocator, interactive: boolean) {
  await expect(sample.getByText(/航班离线示例/)).toBeVisible();
  const review = sample.getByRole('region', { name: '代码走查' });
  await expect(review).toContainText('FlightService.java');
  await expect(sample.getByRole('region', { name: '基线源码' })).toContainText('FlightDao.select(id)');
  await expect(sample.getByRole('region', { name: '待审源码' })).toContainText('CacheAside.load(id)');
  await expect(sample.getByRole('button', { name: /原版架构|保存批注|确认发送|查看源码/ })).toHaveCount(0);
  await expect(sample.getByRole('button', { name: '问 AI' })).toHaveCount(0);
  await expect(sample.getByText('俺寻思 · 预览走查片段')).toHaveCount(interactive ? 1 : 0);
  await expect(review).not.toContainText(/用户查询航班|原版架构|查看依据|业务校准|走查助手|特征清单/);
  expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  if (interactive) {
    await expect(sample.getByRole('button', { name: 'Diff' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sample.getByRole('button', { name: '处理流' })).toBeVisible();
  }
}

async function readFlightFlow(sample: FrameLocator) {
  await sample.getByRole('button', { name: '处理流' }).click();
  await expect(sample.getByRole('region', { name: '基线源码' })).toHaveCount(0);
  const callers = sample.getByRole('region', { name: '调用方' });
  const targets = sample.getByRole('region', { name: '调用方法' });
  await expect(callers.getByRole('button', { name: /ExportApi\.csv/ })).toBeVisible();
  await sample.getByRole('button', { name: '改动前' }).click();
  await expect(sample.getByRole('region', { name: '基线源码' })).toContainText('FlightDao.select(id)');
  await expect(targets.getByRole('button', { name: /FlightDao\.select/ })).toBeVisible();
  await expect(targets.getByRole('button', { name: /CacheAside\.load/ })).toHaveCount(0);
  await sample.getByRole('button', { name: '改动后' }).click();
  await targets.getByRole('button', { name: /CacheAside\.load/ }).click();
  await expect(sample.getByRole('region', { name: '待审源码' })).toContainText('CacheDao.put(row)');
  await callers.getByRole('button', { name: /FlightService\.find/ }).click();
  await sample.getByRole('button', { name: 'Diff' }).click();
  await flightDiff(sample, true);
}

if (process.env.AWU_TRIAL_SAMPLE) for (const width of [1280, 390]) test('generated Java example runs in the offline trial at ' + width, async ({ page }, info) => {
  const errors = await mount(page, '[试用新版](' + path + ')', width, readFileSync(process.env.AWU_TRIAL_SAMPLE!, 'utf8'));
  await action(page).click();
  const preview = page.frameLocator('iframe[title="静态试用"]');
  await expect(page.locator('iframe[title="静态试用"]')).toHaveAttribute('sandbox', '');
  await expect(preview.locator('iframe')).toHaveAttribute('sandbox', '');
  await flightDiff(preview.frameLocator('iframe'), false);
  await page.screenshot({ path: info.outputPath('first.png') });
  await action(page, '启用页面脚本').click();
  await expect(page.locator('iframe[title="静态试用"]')).toHaveCount(0);
  await flightDiff(frame(page), true);
  await page.screenshot({ path: info.outputPath('example.png') });
  const sample = frame(page);
  await sample.getByRole('button', { name: '待审第 5 行' }).click();
  await sample.getByText('俺寻思 · 预览走查片段').click();
  const chat = sample.locator('details');
  await expect(chat).toContainText('不会发送或调用模型');
  await chat.getByLabel('问题').fill('这里改成调用哪个方法？');
  await expect(chat).toContainText('改动后 L5');
  await expect(chat).toContainText('FlightDao.select(id)');
  await expect(chat).toContainText('CacheAside#load');
  await expect(chat.getByRole('button', { name: '确认发送' })).toHaveCount(0);
  await sample.getByText('俺寻思 · 预览走查片段').click();
  await readFlightFlow(frame(page));
  expect(await reads(page)).toEqual([['workspaceDocumentRead', path, false]]);
  expect(errors).toEqual([]);
});

if (process.env.AWU_TRIAL_SAMPLE) test('existing file preview shows the frozen Java diff without enabling scripts', async ({ page }, info) => {
  const errors = await mount(page, '离线示例 [打开文件](' + path + ')', 390);
  await expect(page.getByRole('link', { name: '打开文件' })).toBeVisible();
  await page.evaluate(async ({ source, path }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { default: HtmlPreview } = await import('/src/components/HtmlPreview.tsx');
    const host = document.body.appendChild(document.createElement('div'));
    host.style.height = '90vh';
    createRoot(host).render(React.createElement(HtmlPreview, {
      source, rel: path, root: '/demo', nodeLabel: 'test', readFile: async () => { throw Error('unexpected dependency'); },
      onNavigate: () => {}, onReveal: () => {},
    }));
  }, { source: readFileSync(process.env.AWU_TRIAL_SAMPLE!, 'utf8'), path });
  const sample = page.frameLocator('iframe[title="HTML 页面预览"]');
  await flightDiff(sample, false);
  await page.locator('iframe[title="HTML 页面预览"]').screenshot({ path: info.outputPath('offline-static-390.png') });
  await action(page, '启用页面脚本').click();
  await flightDiff(sample, true);
  await readFlightFlow(sample);
  expect(errors).toEqual([]);
});
