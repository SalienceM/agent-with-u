import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:55191') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><div id="root"></div><script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>` });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => { const path = '/tests/engine/session-recycle-harness.tsx'; (await import(/* @vite-ignore */ path)).mountRecycleFixture(); });
}

test('restores original identity on its owning node and keeps archive state', async ({ page }, info) => {
  await mount(page, 390);
  await expect(page.getByText('历史消息仍在')).toBeVisible();
  await page.screenshot({ path: info.outputPath('recycle-mobile.png') });
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByText('已恢复原会话 · 仍已归档')).toBeVisible();
  expect(await page.evaluate(() => (window as any).recycleFixture.writes)).toEqual([
    { id: 'original', revision: 1, request: expect.any(String), executor: 'remote-owning-node' },
  ]);
});

test('lost reply and pending status never replay restoration automatically', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => { (window as any).recycleFixture.mode = 'unknown'; });
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByText(/恢复结果未确认/)).toBeVisible();
  await page.evaluate(() => { (window as any).recycleFixture.mode = 'pending'; });
  await page.getByRole('button', { name: '核对恢复状态' }).click();
  await expect(page.getByRole('button', { name: '核对恢复状态' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).recycleFixture.writes.length)).toBe(1);
  await page.evaluate(() => { (window as any).recycleFixture.mode = 'success'; });
  await page.getByRole('button', { name: '核对恢复状态' }).click();
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByText('已恢复原会话 · 仍已归档')).toBeVisible();
  expect(await page.evaluate(() => (window as any).recycleFixture.reads.length)).toBe(2);
});

test('offline restoration preserves content and exposes retry without writing elsewhere', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => { (window as any).recycleFixture.mode = 'offline'; });
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByText('所属节点离线，未提交')).toBeVisible();
  await expect(page.getByText('历史消息仍在')).toBeVisible();
  expect(await page.evaluate(() => (window as any).recycleFixture.reads.length)).toBe(0);
});
