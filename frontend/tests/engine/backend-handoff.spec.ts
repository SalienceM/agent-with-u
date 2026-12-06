import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>
      :root{--theme-text:#273244;--theme-text-muted:#687487;--theme-bg:#fff;--theme-bg-secondary:#f6f8fa;--theme-border:#dce1e8;--theme-accent:#4b82f0;--theme-accent-bg:#4b82f014}body{margin:0;font:14px system-ui}
      </style></head><body><div id="root"></div><script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>` });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => { const path = '/tests/engine/backend-handoff-harness.tsx'; (await import(/* @vite-ignore */ path)).mountHandoffFixture(); });
}
async function open(page: Page) {
  await page.getByRole('button', { name: '更多输入工具', exact: true }).click();
  await page.getByRole('button', { name: '交接到其他 Backend', exact: true }).click();
}
async function submit(page: Page) {
  await page.getByLabel('目标 Backend', { exact: true }).selectOption('codex');
  await page.getByLabel('交接补充', { exact: true }).fill('先检查实际文件，再处理未完成项');
  await page.getByRole('button', { name: '同步并切换' }).click();
}

for (const width of [1280, 390]) test(`handoff preview, fresh session, lazy notice, source draft ${width}`, async ({ page }, info) => {
  await mount(page, width);
  await page.locator('.chat-textarea').fill('来源草稿保留');
  await open(page);
  await expect(page.getByRole('dialog')).toContainText('接回已有对话');
  await expect(page.getByRole('dialog')).toContainText('11 / 42');
  await expect(page.getByRole('dialog')).toContainText('2 个附件未转交正文');
  await expect(page.getByLabel('目标 Backend', { exact: true }).locator('option')).toHaveCount(2);
  await page.getByText('原始对话摘录', { exact: true }).click();
  await expect(page.getByText('保留最初目标', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`handoff-${width}.png`), fullPage: true });
  await submit(page);
  await expect(page.getByTestId('selected')).toHaveText('new');
  await expect(page.locator('.chat-textarea')).toHaveValue('');
  expect(await page.evaluate(() => (window as any).handoffFixture.gets)).toBe(0);
  await page.getByRole('button', { name: 'Backend 交接资料', exact: true }).click();
  await expect(page.getByText('先检查实际文件，再处理未完成项')).toBeVisible();
  await page.getByRole('button', { name: '回看来源会话' }).click();
  await expect(page.getByTestId('selected')).toHaveText('old');
  await expect(page.locator('.chat-textarea')).toHaveValue('来源草稿保留');
  expect(await page.evaluate(() => (window as any).handoffFixture.sends)).toBe(0);
});

test('receipt loss reads once and reopening only checks the same request', async ({ page }) => {
  await mount(page); await open(page);
  await page.evaluate(() => { const f = (window as any).handoffFixture; f.mode = 'unknown'; f.status = 'offline'; });
  await submit(page);
  await expect(page.getByRole('alert')).toContainText('offline status');
  await page.getByRole('button', { name: '关闭交接' }).click();
  await open(page);
  await page.getByRole('button', { name: '核对结果', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('offline status');
  expect(await page.evaluate(() => (window as any).handoffFixture.writes.length)).toBe(1);
  await page.evaluate(() => { (window as any).handoffFixture.status = 'succeeded'; });
  await page.getByRole('button', { name: '核对结果', exact: true }).click();
  await expect(page.getByTestId('selected')).toHaveText('new');
  expect(await page.evaluate(() => { const f = (window as any).handoffFixture; return f.reads.every((id: string) => id === f.writes[0].requestId); })).toBe(true);
});

test('explicit continuation reuses frozen parameters; offline submission does not poll', async ({ page }) => {
  await mount(page); await open(page);
  await page.evaluate(() => { (window as any).handoffFixture.mode = 'offline'; });
  await submit(page);
  await expect(page.getByRole('alert')).toContainText('节点离线，未提交');
  expect(await page.evaluate(() => (window as any).handoffFixture.reads)).toEqual([]);
  await page.evaluate(() => { const f = (window as any).handoffFixture; f.mode = 'unknown'; f.status = 'not_found'; });
  await submit(page);
  await expect(page.getByLabel('交接补充', { exact: true })).toBeDisabled();
  await page.evaluate(() => { (window as any).handoffFixture.mode = 'success'; });
  await page.getByRole('button', { name: '继续切换', exact: true }).click();
  await expect(page.getByTestId('selected')).toHaveText('new');
  expect(await page.evaluate(() => { const w = (window as any).handoffFixture.writes; return JSON.stringify(w[1]) === JSON.stringify(w[2]); })).toBe(true);
});

test('the backend badge switches back to the original task slot with a fresh handoff', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => { const f = (window as any).handoffFixture; f.sidebar(true); });
  const badge = page.getByRole('button', { name: '为 来源任务 切换 Backend' });
  await expect(badge).toHaveCount(1);
  await expect(badge.locator('xpath=ancestor::section[1]')).toContainText('收藏');
  await badge.click();
  await page.getByLabel('目标 Backend', { exact: true }).selectOption('session:old');
  await page.getByLabel('交接补充', { exact: true }).fill('Codex 本次已完成的修改');
  await page.getByRole('button', { name: '同步并切换' }).click();
  await expect(page.getByTestId('selected')).toHaveText('old');
  await expect(badge).toContainText('DSH');
  expect(await page.evaluate(() => (window as any).handoffFixture.switches)).toEqual([['new', 'local', 'old', 'frozen', 'old-rev']]);
  expect(await page.evaluate(() => (window as any).handoffFixture.writes)).toEqual([]);
  const notice = page.getByRole('button', { name: 'Backend 交接资料', exact: true });
  await expect(notice).toContainText('本次 Codex 来源');
  expect(await page.evaluate(() => (window as any).handoffFixture.gets)).toBe(0);
  await notice.click();
  await expect(page.getByRole('dialog', { name: 'Backend 交接资料', exact: true }).getByText('Codex 本次已完成的修改')).toBeVisible();
  await page.getByRole('button', { name: '回看来源会话' }).click();
  await expect(page.getByTestId('selected')).toHaveText('new');
  expect(await page.evaluate(() => (window as any).handoffFixture.sends)).toBe(0);
});

test('closing or moving focus during creation does not navigate on a late reply', async ({ page }) => {
  await mount(page); await open(page);
  await page.evaluate(() => { (window as any).handoffFixture.mode = 'delay'; });
  await submit(page);
  await page.getByRole('button', { name: '关闭交接' }).click();
  await page.evaluate(() => { const f = (window as any).handoffFixture; f.focus(false); f.finish(); });
  await expect(page.getByTestId('selected')).toHaveText('old');
  expect(await page.evaluate(() => (window as any).handoffFixture.opens)).toEqual([]);
});

test('escape preserves draft and returns focus to the tool menu', async ({ page }) => {
  await mount(page);
  await page.locator('.chat-textarea').fill('unsent');
  await open(page);
  await page.getByLabel('目标 Backend', { exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '更多输入工具', exact: true })).toBeFocused();
  await expect(page.locator('.chat-textarea')).toHaveValue('unsent');
  expect(await page.evaluate(() => (window as any).handoffFixture.writes)).toEqual([]);
});
