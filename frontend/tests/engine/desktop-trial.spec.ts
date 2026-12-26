import { test, expect, type Page } from '@playwright/test';

const rootPath = 'C:/隔离环境/AWU src';
const trial = (page: Page) => page.getByRole('dialog', { name: '试用开发版' });
const click = (page: Page, name: string) => trial(page).getByRole('button', { name, exact: true }).click();
const writes = (page: Page) => page.evaluate(() => (window as any).launcher.calls.filter((cmd: string) => cmd !== 'status'));
const patch = (page: Page, state: object) => page.evaluate(value => Object.assign((window as any).launcher, value), state);

async function mount(page: Page, mode: 'desktop' | 'web' | 'detached' | 'connecting' = 'desktop') {
  // 真正的主页面，空会话列表及离线节点。只模拟原生命令，不启动本机进程。
  await page.routeWebSocket(/.*/, ws => ws.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><style>body{margin:0}</style><div id="root"></div>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};
      window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
  });
  await page.goto(mode === 'detached' ? '/?sessionWindow=1&windowSession=demo&windowExecutor=local&workbenchWindow=w&workbenchHome=h' : '/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async ({ mode, rootPath }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    if (mode === 'connecting') {
      (window as any).WebSocket = class { readyState = 0; close() {} };
    }
    const { api } = await import('/src/api.ts');
    const { App } = await import('/src/App.tsx');
    const f: any = (window as any).launcher = { calls: [], phase: 'idle', root: '', message: '' };
    if (mode !== 'web') (window as any).__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: async (command: string, args: object) => {
        if (!command.startsWith('desktop_trial_')) return null;
        if (Object.keys(args || {}).length && !['desktop_trial_switch', 'desktop_trial_done'].includes(command)) throw Error('unexpected payload');
        const op = command.slice('desktop_trial_'.length);
        f.calls.push(op);
        if (op === 'choose' && !f.cancel) f.root = rootPath;
        if (op === 'prepare') f.phase = f.buildFail ? 'failed' : 'ready';
        if (f.old) throw Error('Command ' + command + ' not found');
        if (f.fail === op) throw Error('操作结果未知');
        const result = { sameWindow: !f.isolatedShell, phase: f.phase, root: f.root, message: f.message,
          revision: f.phase === 'ready' ? '217ecf16-2a9b-4536-af88-812e3d9fefb5' : '' };
        if (f.hold === op) await new Promise(resolve => { f.resume = resolve; });
        if (op === 'switch') return 'c3091b33-624e-49ef-b131-bb26261b5d92';
        return result;
      },
    };
    api.onConnectionStatus = (update: (online: boolean) => void) => {
      f.updateConnection = update;
      if (mode !== 'connecting') update(false);
      return () => {};
    };
    api.listSessions = async () => [];
    api.getBackends = async () => [];
    api.getAppConfig = async () => ({});
    api.setAppConfig = async () => ({});
    createRoot(document.getElementById('root')!).render(React.createElement(App));
  }, { mode, rootPath });
}

async function open(page: Page) {
  await page.getByRole('button', { name: '更多功能', exact: true }).click();
  await page.getByRole('menuitem', { name: '试用开发版' }).click();
  await expect(trial(page)).toBeVisible();
}

test('source confirmation is separate, a failed build leaves the workbench intact', async ({ page }, info) => {
  await mount(page);
  await open(page);
  await expect(trial(page)).toContainText('可信');
  await expect(trial(page)).toContainText('当前窗口');
  await patch(page, { cancel: true });
  await click(page, '选择 AWU 源码目录');
  await expect.poll(() => writes(page)).toEqual(['choose']);
  await expect(trial(page).getByRole('button', { name: '选择 AWU 源码目录' })).toBeEnabled();
  await expect(trial(page).getByText('切到开发版')).toHaveCount(0);
  await patch(page, { cancel: false });
  await click(page, '选择 AWU 源码目录');
  await expect(trial(page)).toContainText(rootPath);
  expect(await writes(page)).toEqual(['choose', 'choose']);
  await page.screenshot({ path: info.outputPath('ready.png') });
  await patch(page, { buildFail: true, message: '找不到 Node.js' });
  await click(page, '切到开发版');
  await expect(trial(page).getByRole('alert')).toContainText('找不到 Node.js');
  await expect(trial(page).getByText('切到开发版')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trial(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '更多功能', exact: true })).toBeFocused();
  expect(await writes(page)).toEqual(['choose', 'choose', 'prepare']);
});

test('the launcher stays available while the host is connecting and after disconnect', async ({ page }) => {
  await mount(page, 'connecting');
  await page.getByRole('button', { name: '试用开发版' }).click();
  await expect(trial(page)).toContainText('选择 AWU 源码目录');
  await page.evaluate(() => (window as any).launcher.updateConnection(false));
  await expect(trial(page)).toContainText('选择 AWU 源码目录');
  await click(page, '关闭面板');
  await open(page);
  expect(await writes(page)).toEqual([]);
});

test('closing the panel during compilation prevents a late switch or duplicate build', async ({ page }) => {
  await mount(page);
  await patch(page, { hold: 'prepare', root: rootPath });
  await open(page);
  const start = trial(page).getByRole('button', { name: '切到开发版' });
  await start.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(trial(page)).toContainText('正在编译开发版');
  await page.waitForFunction(() => !!(window as any).launcher.resume);
  await click(page, '关闭面板');
  await open(page);
  await expect(trial(page)).toContainText('切到开发版');
  await page.evaluate(() => (window as any).launcher.resume());
  expect(await writes(page)).toEqual(['prepare']);
});

test('closing the panel with a handoff pending discards the ticket without reloading', async ({ page }) => {
  await mount(page);
  await patch(page, { hold: 'switch', root: rootPath });
  await open(page);
  await click(page, '切到开发版');
  await page.waitForFunction(() => !!(window as any).launcher.resume);
  await click(page, '关闭面板');
  await page.evaluate(() => (window as any).launcher.resume());
  await expect.poll(() => writes(page)).toEqual(['prepare', 'switch', 'done']);
  expect(await page.evaluate(() => sessionStorage.getItem('awu:desktop-switch:ticket'))).toBeNull();
});

test('a lost build receipt can only be reconciled by reading the status', async ({ page }) => {
  await mount(page);
  await patch(page, { fail: 'prepare', root: rootPath });
  await open(page);
  await click(page, '切到开发版');
  await expect(trial(page)).toContainText('操作结果未知');
  await click(page, '重新检查');
  await expect(trial(page)).toContainText('切到开发版');
  expect(await writes(page)).toEqual(['prepare']);
});

test('late navigation or editor changes block an otherwise successful build', async ({ page }) => {
  await mount(page);
  await patch(page, { hold: 'prepare', root: rootPath });
  await open(page);
  await click(page, '切到开发版');
  await page.waitForFunction(() => !!(window as any).launcher.resume);
  await page.evaluate(() => {
    sessionStorage.removeItem('awu-window-id-v1:local');
    (window as any).launcher.resume();
  });
  await expect(trial(page).getByRole('alert')).toContainText('当前账号和窗口');
  expect(await writes(page)).toEqual(['prepare']);
});

test('the web client cannot start native source code', async ({ page }) => {
  await mount(page, 'web');
  await open(page);
  await expect(trial(page)).toContainText('桌面主窗口');
  await expect(trial(page).getByRole('button')).toHaveCount(1);
});

for (const legacy of ['old', 'isolatedShell']) {
  test('older shell ' + legacy + ' cannot launch a separate instance', async ({ page }) => {
    await mount(page);
    await patch(page, { [legacy]: true, root: rootPath });
    await open(page);
    await expect(trial(page).getByRole('alert')).toContainText('更新 AWU 桌面端');
    await expect(trial(page).getByText('切到开发版')).toHaveCount(0);
    expect(await writes(page)).toEqual([]);
  });
}

test('detached sessions cannot switch the main window', async ({ page }) => {
  await mount(page, 'detached');
  await page.getByRole('button', { name: '更多功能', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '试用开发版' })).toHaveCount(0);
  expect(await writes(page)).toEqual([]);
});

if (process.env.VITE_AWU_DESKTOP_TRIAL === '1') {
  test('a trial build labels the main window and has no recursive launch actions', async ({ page }, info) => {
    await mount(page);
    await expect(page.getByText('隔离测试', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '更多功能', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '试用开发版' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('trial-badge.png') });
    expect(await writes(page)).toEqual([]);
  });
}
