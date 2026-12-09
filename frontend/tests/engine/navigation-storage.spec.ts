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

/** 用可控的假存储替换 window.localStorage；容量按字符数计算。 */
async function installStorage(page: Page, options: { limit?: number; block?: boolean; initial?: Record<string, string> } = {}) {
  await page.evaluate(({ limit, block, initial }) => {
    const data = new Map<string, string>(Object.entries(initial || {}));
    const size = () => Array.from(data.values()).reduce((total, value) => total + value.length, 0);
    const fake = {
      get length() { return data.size; },
      key: (index: number) => Array.from(data.keys())[index] ?? null,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (block) throw new DOMException('storage blocked', 'SecurityError');
        const previous = data.get(key)?.length ?? 0;
        if (limit != null && size() - previous + value.length > limit) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        data.set(key, value);
      },
      removeItem: (key: string) => { data.delete(key); },
      clear: () => data.clear(),
    };
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => fake });
    (window as any).storageData = data;
  }, { limit: options.limit ?? null, block: !!options.block, initial: options.initial || {} });
}

test('quota failure is reported once with its real reason and stays readable in memory', async ({ page }) => {
  await mount(page);
  await installStorage(page, { limit: 20 });
  const result = await page.evaluate(async () => {
    const mod = await import('/src/utils/clientNavigation.ts');
    let events = 0;
    window.addEventListener(mod.NAVIGATION_ERROR, () => { events += 1; });
    const first = mod.writeNavigation('awu:navigation:test', 'x'.repeat(40));
    const afterFirst = events;
    const second = mod.writeNavigation('awu:navigation:test', 'x'.repeat(40));
    return { first, second, afterFirst, events, failure: mod.navigationFailure(),
      memoryRead: mod.readNavigation('awu:navigation:test') };
  });
  expect(result.first).toBe(false);
  expect(result.second).toBe(false);
  expect(result.afterFirst).toBe(1);
  // 同一类失败在恢复前只提示一次，避免导航每次变化都重复弹 toast。
  expect(result.events).toBe(1);
  expect(result.failure?.kind).toBe('quota');
  expect(result.failure?.key).toBe('awu:navigation:test');
  expect(result.failure?.bytes).toBe(40);
  expect(result.memoryRead).toBe('x'.repeat(40));
});

test('navigation write purges rebuildable caches and succeeds instead of spamming the toast', async ({ page }) => {
  await mount(page);
  await installStorage(page, {
    limit: 800,
    initial: { 'other-data': 'o'.repeat(500), 'awu.sessionListCache.v1': 'c'.repeat(200) },
  });
  const result = await page.evaluate(async () => {
    const mod = await import('/src/utils/clientNavigation.ts');
    let events = 0;
    window.addEventListener(mod.NAVIGATION_ERROR, () => { events += 1; });
    const saved = mod.writeNavigation('awu:navigation:test', 'n'.repeat(200));
    const data = (window as any).storageData as Map<string, string>;
    return { saved, events, failure: mod.navigationFailure(), cache: data.get('awu.sessionListCache.v1') ?? null,
      stored: data.get('awu:navigation:test') ?? null };
  });
  expect(result.saved).toBe(true);
  expect(result.events).toBe(0);
  expect(result.failure).toBeNull();
  expect(result.cache).toBeNull();
  expect(result.stored).toBe('n'.repeat(200));
});

test('disabled storage is reported as blocked rather than a generic failure', async ({ page }) => {
  await mount(page);
  await installStorage(page, { block: true });
  const result = await page.evaluate(async () => {
    const mod = await import('/src/utils/clientNavigation.ts');
    let events = 0;
    window.addEventListener(mod.NAVIGATION_ERROR, () => { events += 1; });
    const saved = mod.writeNavigation('awu:navigation:test', 'value');
    return { saved, events, failure: mod.navigationFailure() };
  });
  expect(result.saved).toBe(false);
  expect(result.events).toBe(1);
  expect(result.failure?.kind).toBe('blocked');
});
