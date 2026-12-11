import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page) {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:55191') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div><script type="module">window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;</script>' });
    return route.continue();
  });
  await page.goto('/');
}

test('api activation installs the window identity before any workbench request', async ({ page }) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const { api } = await import('/src/api.ts');
    const { windowTransport } = await import('/src/utils/workbenchWindows.ts');
    void api;
    return { identity: windowTransport.identity, metadata: windowTransport.metadata('local', 'listSessions', []) };
  });
  expect(result.identity).toBeTruthy();
  expect(result.identity?.clientId).toMatch(/^[\w-]{1,128}$/);
  expect(result.identity?.windowId).toMatch(/^[\w-]{1,128}$/);
  // 每个请求都带 metadata，服务端绑定后不会再有 window_metadata_required。
  expect(result.metadata).toMatchObject({ clientId: result.identity?.clientId, windowId: result.identity?.windowId });
});

test('window identity survives storage being unavailable', async ({ page }) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const { loadWindowNavigation } = await import('/src/utils/workbenchWindows.ts');
    const broken = { getItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      setItem: () => { throw new DOMException('blocked', 'SecurityError'); } };
    const first = loadWindowNavigation('unit-user', broken, broken);
    const second = loadWindowNavigation('unit-user', broken, broken);
    return { first, second };
  });
  expect(result.first.clientId).toMatch(/^[\w-]{1,128}$/);
  expect(result.first.windowId).toMatch(/^[\w-]{1,128}$/);
  // 同一页面内存储不可用时，重复读取必须得到同一身份，而不是每次新 id。
  expect(result.second).toEqual(result.first);
});
