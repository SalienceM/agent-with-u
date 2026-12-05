import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, width = 1200) {
  await page.setViewportSize({ width, height: 900 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<style>:root{--theme-panel-solid:#181c23;--theme-text:#edf1f7;--theme-border:#475569;--theme-text-muted:#a7b3c7;--theme-bg:#181c23;--theme-bg-secondary:#232b38}body{margin:0;background:#111827;color:var(--theme-text);font-family:Arial}</style><div id="root"></div><script>window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module">import {mountNotifications} from '/tests/engine/notifications-harness.tsx';mountNotifications();</script>` });
    return route.continue();
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).f.reads)).toBeGreaterThan(0);
}

test('关闭、待答、原请求返回和真实刷新保持身份及独立确认', async ({ page }) => {
  await mount(page);
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await page.getByRole('button', { name: '查看', exact: true }).click();
  await expect(page.getByRole('region', { name: '合并修复' })).toBeVisible();
  await expect(page.getByLabel('修复耗时').first()).toContainText('1分');
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).f.streams.size)).toBe(0);
  await page.getByRole('button', { name: '关闭通知', exact: true }).click();
  await page.evaluate(() => (window as any).f.ask());
  await expect(page.getByRole('button', { name: '通知，1 项待处理' })).toBeVisible();
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await page.getByRole('button', { name: /^待处理/ }).click();
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(page.getByText('保留哪一份？')).toBeVisible();
  await page.getByRole('radio', { name: '保留双方' }).check();
  await page.getByRole('button', { name: '提交答案', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).f.actions[0]?.slice(0, 4))).toEqual(['answer', 'integration', 'local', 'exact-question']);
  await page.evaluate(() => (window as any).f.finish());
  await expect(page.getByText('候选提交已核对', { exact: true })).toBeVisible();
  await expect(page.getByLabel('修复耗时').first()).toContainText('1分27秒');
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await expect(page.getByLabel('未读', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '本页已读' }).click();
  await expect(page.getByLabel('未读', { exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await expect(page.getByLabel('未读', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(page.getByLabel('修复耗时').first()).toContainText('1分27秒');
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
});

test('全部确认跨分类清除黄铃，保留待办并再次提醒新状态', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => (window as any).f.ask());
  const bell = page.getByRole('button', { name: '通知，1 项待处理' });
  await expect(bell.locator('svg')).toHaveCSS('color', 'rgb(244, 195, 78)');
  await bell.click();
  await page.getByRole('button', { name: /^结果/ }).click();
  await expect(page.getByRole('button', { name: '本页已读' })).toBeDisabled();
  const all = page.getByRole('button', { name: '全部确认已读' });
  await all.click();
  await expect(bell).toHaveAccessibleDescription('没有未读通知');
  await expect(bell.locator('svg')).toHaveCSS('fill', 'none');
  await expect(all).toBeDisabled();
  await page.getByRole('button', { name: /^待处理/ }).click();
  await expect(page.getByRole('button', { name: '处理', exact: true })).toBeEnabled();
  await expect.poll(() => page.evaluate(() => (window as any).f.marks)).toEqual([['local', '2', ['original-session']]]);
  await page.evaluate(() => (window as any).f.finish());
  await expect(bell).toHaveAccessibleDescription('有未读通知');
  await expect(all).toBeEnabled();
  expect(await page.evaluate(() => (window as any).f.actions)).toEqual([]);
});

test('批量确认保留不支持的节点并标明失败的节点', async ({ page }) => {
  await mount(page);
  await page.evaluate(async () => {
    const { api } = await import('/tests/engine/notifications-harness.tsx');
    const f = (window as any).f, list = api.notificationList, mark = api.notificationMarkAllRead;
    api.notificationList = async (...args) => {
      const page = await list(...args);
      return args[0] === 'node1' ? { ...page, readThrough: undefined, unread: 1 } : page;
    };
    api.notificationMarkAllRead = async (...args) => {
      if (args[0] === 'node2') throw Error('offline');
      await mark(...args);
    };
    f.nodeCount = 3; f.roster();
  });
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText(/节点 1 · 此节点仅支持本页已读/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^进行中/ })).toContainText('3');
  await page.getByRole('button', { name: '全部确认已读' }).click();
  await expect(page.getByText(/已读状态未确认：节点 2/)).toBeVisible();
  await expect(page.getByRole('button', { name: '通知', exact: true })).toHaveAccessibleDescription('有未读通知');
  expect(await page.evaluate(() => (window as any).f.marks)).toEqual([['local', '1', ['original-session']]]);
});

test('日志独立跟随、上翻暂停、密集输出无额外 Git 查询', async ({ page }) => {
  await mount(page);
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await page.getByRole('button', { name: '查看', exact: true }).click();
  const log = page.getByLabel('当前修复进度', { exact: true });
  await expect(log).toBeVisible();
  await page.evaluate(() => { for (let i = 0; i < 100; i++) (window as any).f.streams.forEach((cb: any) => cb({ executor: 'local', sessionId: 'integration', type: 'text_delta', text: `line ${i}\n` })); });
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(24);
  const reads = await page.evaluate(() => (window as any).f.gitReads);
  await log.evaluate(el => { el.scrollTop = 120; el.dispatchEvent(new Event('scroll')); });
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await page.evaluate(() => (window as any).f.streams.forEach((cb: any) => cb({ executor: 'local', sessionId: 'integration', type: 'text_delta', text: 'next line\n' })));
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBe(120);
  await expect(log).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(log).toHaveCSS('color', 'rgb(121, 242, 157)');
  await expect(log).toHaveCSS('user-select', 'text');
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(24);
  await expect.poll(() => page.evaluate(() => (window as any).f.gitReads)).toBe(reads);
  await page.getByText('修复执行记录', { exact: true }).click();
  const history = page.getByLabel('修复执行记录', { exact: true });
  await expect.poll(() => history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(24);
  await page.screenshot({ path: '../.qa/engine-browser/notification-repair-desktop.png' });
});

test('私密会话按当前窗口显示通知、角标和详情，迟到摘要不能重新打开', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => (window as any).f.ask());
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await expect(page.getByText('功能合并', { exact: true })).toBeVisible();
  await page.evaluate(() => { const f = (window as any).f; f.delay = 400; f.emit(); });
  await expect.poll(() => page.evaluate(() => (window as any).f.active)).toBeGreaterThan(0);
  await page.evaluate(() => { const f = (window as any).f; f.sessionPrivate = true; f.render(); });
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await expect(page.getByText('功能合并', { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).f.active)).toBe(0);
  await expect(page.getByText('功能合并', { exact: true })).toHaveCount(0);
  await page.evaluate(async () => { const { showPrivateSessions } = await import('/src/utils/sessionVisibility.ts'); showPrivateSessions(true); });
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(page.getByRole('region', { name: '合并修复' })).toBeVisible();
  await page.evaluate(() => { const f = (window as any).f; f.online = false; f.roster(); });
  await page.evaluate(async () => { const { showPrivateSessions } = await import('/src/utils/sessionVisibility.ts'); showPrivateSessions(false); });
  await expect(page.getByRole('region', { name: '合并修复' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await expect(page.getByText('功能合并', { exact: true })).toHaveCount(0);
  await page.evaluate(async () => { const { showPrivateSessions } = await import('/src/utils/sessionVisibility.ts'); showPrivateSessions(true); });
  await expect(page.getByText('功能合并', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '处理', exact: true })).toBeDisabled();
});

test('窄屏入口、焦点、已读与旧节点覆盖', async ({ page }) => {
  await mount(page, 360);
  await page.evaluate(() => (window as any).f.ask());
  const entry = page.getByRole('button', { name: '通知，1 项待处理' });
  await entry.click();
  await expect(page.getByRole('dialog', { name: '通知', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: '../.qa/engine-browser/notification-center-360.png' });
  await page.keyboard.press('Escape');
  await expect(entry).toBeFocused();
  await page.evaluate(() => { const f = (window as any).f; f.nodeCount = 2; f.unsupported = true; f.roster(); });
  await entry.click();
  await expect(page.getByText(/此节点通知未汇总/)).toBeVisible();
});

test('跨节点并发有界、事件合并、迟到账号结果丢弃', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => { const f = (window as any).f; f.delay = 300; f.nodeCount = 5; f.roster(); for (let i = 0; i < 100; i++) f.notify.forEach((cb: any) => cb('local')); });
  await expect.poll(() => page.evaluate(() => (window as any).f.active)).toBe(2);
  await page.evaluate(() => { const f = (window as any).f; f.owner = { ...f.owner, userId: 'other' }; f.ownerChange(f.owner); });
  await expect.poll(() => page.evaluate(() => (window as any).f.active)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as any).f.maxActive)).toBeLessThanOrEqual(2);
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText('新账号记录').first()).toBeVisible();
  await expect(page.getByText('功能合并', { exact: true })).toHaveCount(0);
});

test('本地秒表在线递增、离线保留、结束冻结，旧记录不猜时间', async ({ page }) => {
  await mount(page);
  await page.clock.install();
  await page.evaluate(async () => {
    (window as any).f.stop();
    const { React, createRoot, RepairElapsed } = await import('/tests/engine/notifications-harness.tsx');
    const root = createRoot(document.getElementById('root')!);
    const f = (window as any).f;
    f.repair = { requestId: 'test', elapsedMs: 65000, lastObservedAt: 1, timingState: 'live' };
    f.timerRender = (live: boolean) => root.render(React.createElement(RepairElapsed, { repair: f.repair, live }));
    f.timerRender(true);
  });
  const timer = page.getByLabel('修复耗时');
  await expect(timer).toContainText('1分5秒');
  const reads = await page.evaluate(() => (window as any).f.reads);
  await page.clock.runFor(3000);
  await expect(timer).toContainText('1分8秒');
  await page.evaluate(() => (window as any).f.timerRender(false));
  await page.clock.runFor(3000);
  await expect(timer).toContainText('1分8秒（截至上次核对）');
  await page.evaluate(() => { const f = (window as any).f; f.repair = { ...f.repair, durationMs: 73000, timingState: 'finished' }; f.timerRender(true); });
  await page.clock.runFor(3000);
  await expect(timer).toContainText('1分13秒');
  await expect.poll(() => page.evaluate(() => (window as any).f.reads)).toBe(reads);
  await page.evaluate(() => { const f = (window as any).f; f.repair = { status: 'ready' }; f.timerRender(false); });
  await expect(timer).toHaveText('耗时未记录');
});

test('通知打开 Kit 不领取客户端步骤；原运行缺失不回退', async ({ page }) => {
  await mount(page);
  await page.evaluate(async () => {
    (window as any).f.stop();
    const { React, createRoot, WorkspaceKitsPanel, api } = await import('/tests/engine/notifications-harness.tsx');
    const f = (window as any).f;
    const run = { id: 'exact-run', kitId: 'kit', canonicalKitId: 'kit', sessionId: 's', status: 'waiting_client', currentStep: 0,
      assertions: [], stdout: '', stderr: '', error: '', artifactIds: [], inputs: {},
      steps: [{ id: 'step', type: 'command', status: 'waiting_client', title: '测试命令', target: 'client', config: {}, assertions: [], stdout: '', stderr: '', error: '' }] };
    api.kitGetState = async () => ({ status: 'ok', sessionId: 's', kits: [{ id: 'kit', title: '测试 Kit', inputs: [], steps: [], artifacts: [], outputs: [], assertions: [],
      description: '', command: '', cwd: '', shell: 'powershell', enabled: true, executionTarget: 'client', controlMode: 'human', dependencies: [],
      schedule: { mode: 'manual', intervalSeconds: 0 }, view: { default: 'logs', showLogs: true, showData: false, showTerminal: false }, versions: [] }], runs: [run], dataMarket: [], artifacts: [] } as any);
    api.onKitUpdated = () => () => {};
    api.onKitGenerationUpdated = () => () => {};
    api.kitResume = async (...args) => { f.actions.push(args); throw Error('must not run'); };
    api.kitClientStepStart = async (...args) => { f.actions.push(args); throw Error('must not claim'); };
    const root = createRoot(document.getElementById('root')!);
    f.kitRender = (id: string) => root.render(React.createElement(WorkspaceKitsPanel, { sessionId: 's', open: true, onClose: () => {}, targetRunId: id, targetStepId: 'step', autoClaimClient: false }));
    f.kitRender('exact-run');
  });
  await expect(page.getByText('Workspace Kits', { exact: false }).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
  await page.evaluate(() => (window as any).f.kitRender('deleted-run'));
  await expect(page.getByText('原运行记录已不可用。')).toBeVisible();
  await expect(page.getByText('测试命令', { exact: true })).toHaveCount(0);
});

test('通知精确原生请求及过期执行计划，不共用批准入口', async ({ page }) => {
  await mount(page);
  await page.evaluate(async () => {
    const { api } = await import('/tests/engine/notifications-harness.tsx');
    const f = (window as any).f; f.ask();
    const list = api.notificationList;
    api.notificationList = async (...args) => { const result = await list(...args); return { ...result, items: result.items.map(row => ({ ...row, id: 'interaction:exact-question', sourceKind: 'interaction', target: { kind: 'interaction', interactionId: 'exact-question' } } as any)) }; };
    f.emit();
  });
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(page.getByText('保留哪一份？')).toBeVisible();
  await page.getByRole('button', { name: '关闭原生交互' }).click();
  await page.evaluate(async () => {
    const { api } = await import('/tests/engine/notifications-harness.tsx');
    const f = (window as any).f;
    const list = api.notificationList;
    api.notificationList = async (...args) => { const result = await list(...args); return { ...result, items: result.items.map(row => ({ ...row, id: 'permission:old-plan', sourceKind: 'permission', target: { kind: 'permission', requestId: 'old-plan' } } as any)) }; };
    f.permission = { requestId: 'new-plan', sessionId: 'original-session', tools: [] }; f.emit();
  });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(page.getByText('该确认已结束或计划已更新。请查看当前操作。')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
});

test('旧 Kit 提醒偏好保留待办，断线重连只读取', async ({ page }) => {
  await mount(page);
  await page.evaluate(async () => {
    const { api, notificationRuntime } = await import('/tests/engine/notifications-harness.tsx');
    localStorage.setItem(`awu:kit-reminder:${notificationRuntime.getCurrentUserProfile().userId}`, 'off');
    (window as any).f.ask();
  });
  await page.reload();
  await page.getByRole('button', { name: '通知，1 项待处理' }).click();
  await page.getByText('提醒设置', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '突出提醒 Kit 待确认' })).not.toBeChecked();
  await expect(page.getByRole('button', { name: '处理', exact: true })).toBeEnabled();
  await page.evaluate(() => { const f = (window as any).f; f.online = false; f.roster(); });
  await expect(page.getByRole('button', { name: '处理', exact: true })).toBeDisabled();
  const reads = await page.evaluate(() => (window as any).f.reads);
  await page.evaluate(() => { const f = (window as any).f; f.online = true; f.roster(); });
  await expect.poll(() => page.evaluate(() => (window as any).f.reads)).toBeGreaterThan(reads);
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
});

test('窄屏浅色壁纸下日志不透明，裁剪保留阅读锚点', async ({ page }) => {
  await mount(page, 360);
  await page.evaluate(async () => {
    const f = (window as any).f; f.stop();
    const { React, createRoot, RepairLog } = await import('/tests/engine/notifications-harness.tsx');
    const root = createRoot(document.getElementById('root')!);
    document.body.style.background = 'linear-gradient(45deg, #fff, #c8f)';
    document.documentElement.style.setProperty('--theme-text', '#172a34');
    document.documentElement.style.setProperty('--theme-text-muted', '#526275');
    document.documentElement.style.setProperty('--theme-bg-secondary', '#f8fafc');
    document.documentElement.style.setProperty('--theme-border', '#64748b');
    f.lines = Array.from({ length: 100 }, (_, i) => `第 ${i} 行 · 保留双方修改`);
    f.logRender = (lines: string[]) => root.render(React.createElement(RepairLog, { text: lines.join('\n'), label: '日志', height: 200 }));
    f.logRender(f.lines);
  });
  const log = page.getByLabel('日志');
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(24);
  await log.evaluate(el => { el.scrollTop = 600; el.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => { const f = (window as any).f; f.logRender([...f.lines.slice(10), '新增一行']); });
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBeGreaterThan(350);
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBeLessThan(450);
  await page.evaluate(() => { const f = (window as any).f; f.logRender([f.lines[99], '长行'.repeat(1000)]); });
  await expect(page.getByText('较早内容已截断')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await expect(log).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(log).toHaveCSS('color', 'rgb(121, 242, 157)');
  await page.screenshot({ path: '../.qa/engine-browser/notification-log-360-light.png' });
});

test('实际主窗口在空页、聊天、工程与 LOOP 保留同一个通知入口', async ({ page }) => {
  await mount(page);
  // 测 App 的导航/顶栏，昂贵的会话内容用无执行能力的替身隔离。
  await page.route('**/src/components/SessionWorkbench.tsx', route => route.fulfill({ contentType: 'application/javascript', body: `
    import React from '/node_modules/.vite/deps/react.js';
    import {sessionViewKey} from '/src/utils/sessionViewPreference.ts';
    import {ChatInput} from '/src/components/ChatInput.tsx';
    export const SessionWorkbench = props => {
      const [engine, setEngine] = React.useState(false);
      return React.createElement('div', null,
      React.createElement('span', null, '内容视图 ' + props.sessionId),
      props.sessionId === 'normal' && !engine && React.createElement(ChatInput, { ...props, isStreaming: false,
        activeBackendId: 'fake', execKey: 'local', onSend: () => {}, onAbort: () => {} }),
      React.createElement('button', {onClick: () => { setEngine(true); props.onViewModeChange(sessionViewKey(props.currentUser.userId, 'local', props.sessionId), 'engine'); }}, '进入测试工程'));
    };
  ` }));
  await page.evaluate(async () => {
    const f = (window as any).f; f.stop();
    const { React, createRoot, api } = await import('/tests/engine/notifications-harness.tsx');
    const { App } = await import('/src/App.tsx');
    const sessions = ['normal', 'loop'].map(id => ({ id, title: `测试${id}`, sessionType: id === 'loop' ? 'loop' : 'normal', backendId: 'fake', execKey: 'local', ownerId: 'local', workingDir: 'C:/isolated', messages: [], createdAt: 1, updatedAt: 1 }));
    api.listSessions = async () => sessions;
    api.peekSessionMeta = (id: string) => sessions.find(row => row.id === id) as any;
    api.getBackends = async () => [{ id: 'fake', label: 'Fake', name: 'Fake', model: 'fake', enabled: true, type: 'openai-compatible' }];
    createRoot(document.getElementById('root')!).render(React.createElement(App));
  });
  await expect(page.locator('.awu-topbar').getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await page.getByText('测试normal', { exact: true }).first().click();
  await expect(page.getByText('内容视图 normal')).toBeVisible();
  const composerBell = page.getByLabel('输入工具栏').getByRole('button', { name: '通知', exact: true });
  await expect(composerBell).toBeVisible();
  await expect(page.locator('.awu-topbar').getByRole('button', { name: '通知', exact: true })).toHaveCount(0);
  await page.getByText('测试loop', { exact: true }).first().click();
  await expect(page.getByText('内容视图 loop')).toBeVisible();
  await expect(page.locator('.awu-topbar').getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '测试normal', exact: true }).click();
  await page.setViewportSize({ width: 360, height: 900 });
  // 桌面已展开的侧栏在窄屏变为模态抽屉，先通过正常入口收起。
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await composerBell.click();
  await expect(page.getByRole('dialog', { name: '通知', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: '../.qa/engine-browser/notification-app-360.png' });
  await page.getByRole('button', { name: '关闭通知' }).click();
  await page.getByRole('button', { name: '进入测试工程' }).last().click();
  await expect(page.getByRole('region', { name: 'Session 工程工作区' })).toBeVisible();
  await page.locator('.awu-topbar').getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '通知', exact: true })).toBeVisible();
});

test('连续导航拒绝迟到详情，无权限或离线不换目标', async ({ page }) => {
  await mount(page);
  await page.evaluate(async () => {
    const f = (window as any).f; f.stop(); f.metaReads = []; f.metaReturns = [];
    const { React, createRoot, NotificationTargetHost, api } = await import('/tests/engine/notifications-harness.tsx');
    api.notificationSessionMeta = async (executor, sid) => {
      f.metaReads.push([executor, sid]);
      if (sid === 'old') await new Promise(resolve => setTimeout(resolve, 350));
      f.metaReturns.push(sid);
      if (sid === 'denied') throw Error('原节点离线或没有访问权限');
      return { id: sid, execKey: executor, title: sid };
    };
    api.userInteractionList = async (sid, executor, id) => ({ items: [{ id: id!, sessionId: sid, revision: 1, kind: 'question', status: 'answered', title: `问题 ${id}`, questions: [], answers: {} }] as any });
    const root = createRoot(document.getElementById('root')!);
    f.target = (sid: string) => root.render(React.createElement(NotificationTargetHost, { key: sid, executor: 'local', row: {
      id: sid, sessionId: sid, target: { kind: 'interaction', interactionId: sid } } as any, onClose: () => {}, onOpenSession: () => {} }));
    f.target('old');
  });
  await expect.poll(() => page.evaluate(() => (window as any).f.metaReads.length)).toBe(1);
  await page.evaluate(() => (window as any).f.target('new'));
  await expect(page.getByText('问题 new', { exact: false })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).f.metaReturns.length)).toBe(2);
  await expect(page.getByText('问题 old', { exact: false })).toHaveCount(0);
  await page.evaluate(() => (window as any).f.target('denied'));
  await expect(page.getByText(/原节点离线或没有访问权限/)).toBeVisible();
  await expect(page.getByText('问题 new', { exact: false })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).f.actions.length)).toBe(0);
});
