import { test, expect, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// Git 与源码回执来自临时仓库中的真实采集器，浏览器仅替换连接层，不连接用户 Session。
let fixture: any;
let pipelineFixture: any;
let temp: string;
test.beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'awu-browser-walk-'));
  fixture = JSON.parse(execFileSync('python', ['tests/engine/fixtures/walkthrough_project.py', join(temp, 'repo')], { encoding: 'utf8' }));
  pipelineFixture = JSON.parse(execFileSync('python', ['tests/engine/fixtures/walkthrough_project.py', join(temp, 'pipeline'), '--pipeline'], { encoding: 'utf8' }));
});
test.afterAll(() => {
  if (temp && dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('awu-browser-walk-')) {
    rmSync(temp, { recursive: true, force: true });
  }
});

async function mount(page: Page, project = fixture) {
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
  }, project);
  await page.getByRole('button', { name: 'Java 代码走查', exact: true }).click();
  return page.getByRole('dialog', { name: 'Java 代码走查' });
}

async function openRelationships(dialog: Locator) {
  const details = dialog.locator('details[data-walk-flow-details]');
  await expect(details).toBeVisible();
  await expect(details).not.toHaveAttribute('open', '');
  await details.locator(':scope > summary').click();
}

test('unchanged method leads from overview to the new retry call, upstream and back; frozen report reopens', async ({ page }, info) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption(fixture.head);
  expect(await page.evaluate(() => (window as any).walkReads)).toEqual([]);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  const main = dialog.getByRole('region', { name: '主干调用路径' });
  await expect(main.getByRole('button', { name: '基准版本怎么运行' })).toHaveAttribute('aria-pressed', 'true');
  await expect(main).toContainText(/OrderService\.process.*Ledger\.hasConflict/);
  await expect(main.getByRole('button', { name: /新增调用/ })).toHaveCount(0);
  await dialog.screenshot({ path: info.outputPath('walkthrough-baseline.png') });
  const topic = main.getByRole('searchbox');
  await topic.fill('OrderService.retry');
  await main.getByRole('button', { name: '查找基准路径' }).click();
  await expect(main).toContainText(/OrderService\.runRetryQueue.*OrderService\.retry/);
  await expect(main.getByRole('button', { name: 'Ledger.hasConflict' })).toHaveCount(0);
  await topic.fill('absent-business-topic');
  await main.getByRole('button', { name: '查找基准路径' }).click();
  await expect(main).toContainText('没有找到与「absent-business-topic」匹配的直接调用路径');
  await main.getByRole('button', { name: '全部入口' }).click();
  await main.getByRole('button', { name: '本次改动影响哪条路径' }).click();
  await expect(main).toContainText(/OrderService\.runRetryQueue.*OrderService\.retry.*Ledger\.hasConflict/);
  await expect(dialog.getByRole('region', { name: '版本流程图' })).toHaveCount(0);
  await main.getByRole('button', { name: /新增调用.*核对两版源码/ }).click();
  await expect(dialog.getByRole('region', { name: '目标源码' }).locator('[data-location=true]')).toContainText('ledger.hasConflict()');
  await dialog.getByRole('button', { name: '← 返回' }).click();
  await openRelationships(dialog);
  const flowMap = dialog.getByRole('region', { name: '版本流程图' });
  const addedBranch = flowMap.getByRole('button', { name: /展开分支.*重试.*冲突.*新增/ });
  await expect(addedBranch).toBeVisible();
  await expect(flowMap.getByRole('button', { name: /展开分支.*处理.*冲突.*保留/ })).toBeVisible();
  const comparison = dialog.getByRole('region', { name: '当前关系对比' });
  await expect(comparison).toContainText(/原来.*return false;/);
  await expect(comparison).toContainText(/现在.*ledger\.hasConflict\(\)/);
  await expect(comparison).toContainText('OrderService.retry()');
  await expect(dialog.getByRole('navigation', { name: '受影响模块' })).toContainText('Ledger.hasConflict()');
  await dialog.screenshot({ path: info.outputPath('flow-overview.png') });
  await addedBranch.click();
  const details = dialog.getByRole('region', { name: '分支详情' });
  await dialog.getByText('可能受影响的上下游', { exact: true }).click();
  const upstream = dialog.getByRole('region', { name: '可到达该分支的上游' });
  await expect(upstream).toContainText('重试队列');
  await upstream.getByRole('button', { name: /重试队列.*段关系/ }).click();
  await expect(upstream.getByRole('button', { name: /重试队列.*重试订单/ })).toBeVisible();
  await dialog.getByText('可能受影响的上下游', { exact: true }).click();
  await details.getByRole('button', { name: '查看两版源码' }).click();
  await expect(dialog.getByRole('region', { name: '目标源码' }).locator('[data-location=true]')).toContainText('ledger.hasConflict()');
  await dialog.getByRole('button', { name: '← 返回' }).click();
  await expect(details).toBeVisible();
  await dialog.getByRole('button', { name: '方法总览', exact: true }).click();
  const query = dialog.getByLabel('搜索方法');
  await query.fill('hasConflict');
  const target = dialog.getByRole('button', { name: 'Ledger.hasConflict()', exact: true });
  await target.click();
  const site = dialog.locator('article').filter({ hasText: '新增调用' });
  await expect(site).toContainText('OrderService.retry()');
  await expect(dialog.locator('article').filter({ hasText: '保留调用' })).toContainText('OrderService.process()');
  const graphNode = dialog.getByRole('button', { name: /关系图.*OrderService.retry/ });
  await graphNode.click();
  await expect(dialog.locator('article:visible')).toContainText('OrderService.runRetryQueue()');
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
  await expect(dialog.locator('article:visible')).toContainText('OrderService.runRetryQueue()');
  const back = dialog.getByRole('button', { name: '← 返回' });
  await back.click(); await expect(head.locator('[data-location=true]')).toBeVisible();
  await back.click(); await expect(site).toBeVisible();
  await back.click(); await expect(query).toHaveValue('hasConflict');
  await dialog.getByRole('button', { name: '关闭代码走查' }).click();
  await page.getByRole('button', { name: 'Java 代码走查', exact: true }).click();
  await expect(dialog.locator('details[data-walk-flow-details] > summary')).toBeVisible();
  await dialog.getByRole('button', { name: '方法总览', exact: true }).click();
  await expect(target).toBeVisible();
  expect(await page.evaluate(() => (window as any).walkReads)).toEqual([fixture.base, fixture.head]);
  const other = await page.evaluate(async directory => {
    const { readLastCodeWalkthrough } = await import('/src/utils/codeWalkthrough.ts');
    return readLastCodeWalkthrough('another-session', 'fixture-node', directory, new AbortController().signal);
  }, fixture.directory);
  expect(other).toBeNull();
});

test('branch selection changes the local explanation while the report keeps its change count', async ({ page }) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption(fixture.head);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  await openRelationships(dialog);
  const total = dialog.getByLabel('整体流程变化');
  const local = dialog.getByRole('region', { name: '当前关系对比' });
  await expect(total).toContainText('2 条交互变化');
  await dialog.getByRole('button', { name: /展开分支.*处理.*冲突.*保留/ }).click();
  await expect(local).toContainText(/处理订单.*检查账本冲突.*两版均收录/);
  await expect(local).toContainText('OrderService.process()');
  await expect(total).toContainText('2 条交互变化');
  await dialog.getByRole('button', { name: /分支目录/ }).click();
  await dialog.getByLabel('含保留分支').check();
  await dialog.getByRole('button', { name: '处理订单 → 检查账本冲突 · 保留', exact: true }).click();
  await expect(total).toContainText('2 条交互变化');
  await expect(dialog.getByText('已收录的流程交互没有识别到变化')).toHaveCount(0);
  await expect(local).toContainText(/处理订单.*检查账本冲突.*两版均收录/);
});

test('a production guard leads a mixed partial report with frequent test calls and accessor returns', async ({ page }) => {
  const project = structuredClone(fixture);
  for (const version of [project.base, project.head]) {
    const head = version === project.head;
    const allCases = Array.from({ length: 16 }, (_, i) =>
      'void case' + i + '(){' + (head ? 'if(ready)' : '') + ' verify();}').join(' ');
    const getters = Array.from({ length: 8 }, (_, i) => 'int getFlag' + i + '(){return ' + (head ? 1 : 0) + ';}').join(' ');
    const files = [
      { path: 'checks/src/test/java/ProbeTest.java', text: 'class ProbeTest { boolean ready; void verify(){} ' + allCases + ' }' },
      { path: 'core/Accessors.java', text: 'class Accessors {' + getters + '}' },
      { path: 'core/Settlement.java', text: 'class Settlement { boolean approved; void publish(){' +
        (head ? 'if(approved) ' : '') + 'book();} void book(){} }' },
      ...Array.from({ length: 253 }, (_, i) => ({ path: 'library/Type' + i + '.java', text: 'class Type' + i + ' {}' })),
    ];
    Object.assign(project.sources[version], { files, complete: false, warnings: ['Java 源码超过收录上限。'] });
  }
  const dialog = await mount(page, project);
  await dialog.getByLabel('基准版本').selectOption(project.base);
  await dialog.getByLabel('目标版本').selectOption(project.head);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  await openRelationships(dialog);
  const comparison = dialog.getByRole('region', { name: '当前关系对比' });
  await expect(comparison).toContainText('Settlement.publish()');
  await expect(comparison).toContainText(/原来.*book\(\).*现在.*approved.*book\(\)/);
  const navigation = dialog.getByRole('navigation', { name: '受影响模块' });
  await expect(navigation.getByRole('button').first()).toContainText('Settlement.publish()');
  await navigation.getByRole('searchbox').fill('Accessors.getFlag7');
  await expect(navigation.getByRole('button')).toHaveCount(1);
  await navigation.getByRole('button').click();
  await expect(comparison).toContainText('Accessors.getFlag7()');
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
  await dialog.getByRole('button', { name: '方法总览', exact: true }).click();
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

test('shows order reversal and a narrower lock condition before opening methods', async ({ page }, info) => {
  const dialog = await mount(page, pipelineFixture);
  await dialog.getByLabel('基准版本').selectOption(pipelineFixture.base);
  await dialog.getByLabel('目标版本').selectOption(pipelineFixture.head);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  await openRelationships(dialog);
  const sequence = dialog.getByLabel('动作顺序对比');
  await expect(sequence).toContainText(/基准顺序.*校验.*保存/);
  await expect(sequence).toContainText(/目标顺序.*保存.*校验/);
  await dialog.screenshot({ path: info.outputPath('flow-order.png') });
  const moduleNav = dialog.getByRole('navigation', { name: '受影响模块' });
  const retry = moduleNav.getByRole('button', { name: /^重试订单/ });
  await retry.click();
  const flowMap = dialog.getByRole('region', { name: '版本流程图' });
  await expect(flowMap.getByRole('button', { name: /展开分支.*重试.*冲突.*新增/ })).toBeVisible();
  await expect(flowMap.getByRole('button', { name: /展开分支.*锁.*条件变化/ })).toHaveCount(0);
  await retry.click();
  const lock = dialog.getByRole('button', { name: /展开分支.*锁.*条件变化/ });
  await lock.click();
  const details = dialog.getByRole('region', { name: '分支详情' });
  await expect(details).toContainText('sch');
  await details.getByRole('button', { name: '查看两版源码' }).click();
  await expect(dialog.getByRole('region', { name: '目标源码' }).locator('[data-location=true]')).toContainText('if (sch) lock();');
  await expect(dialog.getByRole('region', { name: '基准源码' }).locator('[data-location=true]')).toContainText('lock();');
  await dialog.getByRole('button', { name: '← 返回' }).click();
  await expect(details).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await details.getByRole('button', { name: '查看两版源码' }).scrollIntoViewIfNeeded();
  await expect(details.getByRole('button', { name: '查看两版源码' })).toBeInViewport();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await dialog.screenshot({ path: info.outputPath('flow-branch-mobile.png') });
});

test('validates model suggestions before accepting a shared grouping, then reopens the saved map', async ({ page }) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption(fixture.head);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  await openRelationships(dialog);
  await dialog.getByRole('button', { name: '调整模块' }).click();
  await dialog.getByText('让 AI 建议分组', { exact: true }).click();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: async (text: string) => { (window as any).groupQuestion = text; } } }));
  await dialog.getByRole('button', { name: '复制分组问题' }).click();
  const packet = await page.evaluate(() => {
    const lines = (window as any).groupQuestion.split('\n') as string[];
    const schema = JSON.parse(lines.find(l => l.startsWith('{"review"'))!);
    const rows = JSON.parse(lines.find(l => l.startsWith('[{'))!);
    return { review: schema.review, group: rows.find((r: { action: string }) => r.action.includes('冲突')) };
  });
  const content = dialog.getByLabel('模型返回的分组建议');
  const suggested = { review: 'other-report', groups: [{ label: '核对账本状态', members: [packet.group.ref] }] };
  await content.fill(JSON.stringify(suggested));
  await dialog.getByRole('button', { name: '预览建议' }).click();
  await expect(dialog.getByText(/这份建议与当前版本/)).toBeVisible();
  for (const refs of [['m999999'], [packet.group.ref, packet.group.ref]]) {
    await content.fill(JSON.stringify({ review: packet.review, groups: [{ label: '核对账本状态', members: refs }] }));
    await dialog.getByRole('button', { name: '预览建议' }).click();
    await expect(dialog.getByText('建议中含有未知或重复的成员。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '采用到分组草案' })).toHaveCount(0);
  }
  await content.fill(JSON.stringify({ ...suggested, review: packet.review }));
  await dialog.getByRole('button', { name: '预览建议' }).click();
  await expect(dialog.getByLabel('分组建议预览')).toContainText('核对账本状态');
  await dialog.getByRole('button', { name: '采用到分组草案' }).click();
  await dialog.getByRole('button', { name: '保存分组' }).click();
  const renamed = dialog.getByRole('button', { name: /展开分支.*重试.*核对账本状态/ });
  await expect(renamed).toBeVisible();
  await dialog.getByRole('button', { name: '关闭代码走查' }).click();
  await page.getByRole('button', { name: 'Java 代码走查', exact: true }).click();
  await openRelationships(dialog);
  await expect(renamed).toBeVisible();
  expect(await page.evaluate(() => (window as any).walkReads.length)).toBe(2);
});

test('opens a pre-flow report without analysis and explicitly upgrades its frozen sources offline', async ({ page }) => {
  const dialog = await mount(page);
  await dialog.getByLabel('基准版本').selectOption(fixture.base);
  await dialog.getByLabel('目标版本').selectOption(fixture.head);
  await dialog.getByRole('button', { name: '分析所选版本' }).click();
  await openRelationships(dialog);
  await expect(dialog.getByRole('region', { name: '版本流程图' })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭代码走查' }).click();
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('awu-code-walkthrough-v1', 1);
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['pairs','versions'], 'readwrite');
      const versions = tx.objectStore('versions'), pairs = tx.objectStore('pairs').getAll();
      pairs.onsuccess = () => {
        const pair = pairs.result[0];
        versions.delete([pair.scope, 'flow:' + pair.id]);
        for (const key of new Set([pair.baseKey, pair.headKey])) {
          const version = versions.get([pair.scope, key as string]);
          version.onsuccess = () => { const record = version.result; delete record.analysis.flow; versions.put(record, [pair.scope, key as string]); };
        }
      };
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
    db.close();
    (window as any).walkSnapshots = {};
    (window as any).walkWorkers = 0;
    window.Worker = new Proxy(window.Worker, {
      construct(ctor, args) { (window as any).walkWorkers++; return Reflect.construct(ctor, args); },
    });
  });
  const reopen = page.getByRole('button', { name: 'Java 代码走查', exact: true });
  await reopen.click();
  const rebuild = dialog.getByRole('button', { name: '从冻结源码生成流程图' });
  await expect(rebuild).toBeVisible();
  const baseline = dialog.getByRole('region', { name: '主干调用路径' });
  await expect(baseline).toContainText(/OrderService\.process.*Ledger\.hasConflict/);
  expect(await page.evaluate(() => (window as any).walkWorkers)).toBe(0);
  await rebuild.click();
  await openRelationships(dialog);
  await expect(dialog.getByRole('button', { name: /展开分支.*重试.*冲突.*新增/ })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭代码走查' }).click();
  await reopen.click();
  await openRelationships(dialog);
  await expect(dialog.getByRole('region', { name: '版本流程图' })).toBeVisible();
  expect(await page.evaluate(() => [(window as any).walkWorkers, (window as any).walkReads.length])).toEqual([1, 2]);
});

test('potential impact follows members in one version, including cycles and merged business modules', async ({ page }) => {
  await mount(page);
  await page.reload();
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const { WalkthroughImpact } = await import('/src/components/WalkthroughImpact.tsx');
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const group = (id: string) => ({ id, label: id, memberIds: [id] });
    const site = (methodId: string, targetId: string) => ({ methodId, targetId, certainty: 'direct' });
    const branch = (key: string, from: string, to: string, base: any, head: any, status = 'unchanged') =>
      ({ key, from: group(from), to: group(to), status, candidate: false, sites: [{ id: key, status, base, head }] });
    const changed = branch('change', '入口', '校验', site('entry', 'validator1'), site('entry', 'validator1'), 'changed');
    const old = site('validator1', 'audit'), otherMember = site('validator2', 'write'), cycle = site('validator1', 'entry');
    const branches = [changed, branch('old', '校验', '旧版审计', old, undefined, 'removed'),
      branch('merged', '校验', '无关写入', otherMember, otherMember), branch('recursive', '校验', '入口', cycle, cycle)];
    const host = document.createElement('div'); host.id = 'impact-proof'; document.body.append(host);
    createRoot(host).render(React.createElement(WalkthroughImpact, { branches, focus: changed, onBranch: () => {} }));
  });
  const impact = page.locator('#impact-proof');
  await impact.getByText('可能受影响的上下游').click();
  const targets = impact.getByRole('region', { name: '该分支可通往的下游' });
  await expect(targets).toContainText('（0）');
  await impact.getByLabel('影响路径版本').selectOption('base');
  await expect(targets).toContainText('旧版审计');
  await expect(targets).not.toContainText('无关写入');
});
