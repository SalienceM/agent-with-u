import { test, expect, type WebSocketRoute } from '@playwright/test';

for (const backend of ['deepseek-harness', 'codex-office']) test(`${backend}: right-hand browser leaves the conversation focused`, async ({ page }) => {
  test.setTimeout(55000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const origin = test.info().project.use.baseURL;
  await page.context().routeWebSocket(/.*/, connection => connection.onMessage(message => {
    connection.send(JSON.stringify({ id: JSON.parse(String(message)).id, result: null }));
  }));
  let socket: WebSocketRoute;
  await page.routeWebSocket(/.*/, connection => {
    socket = connection;
    socket.onMessage(message => socket.send(JSON.stringify({ id: JSON.parse(String(message)).id, result: null })));
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<div id="root"></div><script>window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' });
    return route.continue();
  });
  await page.goto('/');
  await page.evaluate(async kind => {
    const { mountPrivacyFixture } = await import('/tests/engine/session-privacy-harness.tsx');
    const { api } = await import('/src/api.ts');
    mountPrivacyFixture();
    api.getBackends = async () => [{ id: 'qa', type: kind, label: kind }];
    const calls: any[] = [];
    const state = { url: 'about:blank', agent: false, revision: 0, width: 1024, height: 680, pointer: null as any };
    Object.assign(window, { browserFixture: { calls, state } });
    api.sessionBrowser = async (sid, node, id, action, args = {}) => {
      calls.push([sid, node, id, action, args]);
      if (action === 'give' || action === 'take') { state.agent = action === 'give'; state.revision++; state.pointer = null; }
      if (action === 'frame') {
        const viewport = args.viewport as { width: number; height: number; highDensity: boolean };
        if (viewport && (state.width !== viewport.width || state.height !== viewport.height)) {
          state.width = viewport.width; state.height = viewport.height; state.revision++;
        }
        const hash = [state.width, state.height, viewport?.highDensity].join('/');
        if (hash === args.hash) return { ...state, hash, image: '' };
        const c = document.createElement('canvas'), scale = viewport?.highDensity ? 2 : 1;
        c.width = state.width * scale; c.height = state.height * scale;
        const ctx = c.getContext('2d')!;
        ctx.scale(scale, scale); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, state.width, state.height);
        ctx.fillStyle = '#222'; ctx.font = '16px sans-serif'; ctx.fillText('会话浏览器测试网页', 16, 32);
        return { ...state, hash, image: c.toDataURL('image/jpeg').split(',')[1] };
      }
      return { ...state };
    };
  }, backend);
  await page.locator('[aria-haspopup="menu"]').getByText('公开 A', { exact: true }).click();
  await page.getByRole('button', { name: '更多输入工具' }).click();
  await page.getByRole('button', { name: '会话浏览器', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '会话浏览器' });
  const viewport = panel.getByLabel('网页视口'), surface = panel.locator('[data-session-browser-surface]');
  const image = panel.getByRole('img', { name: '执行节点上的网页' });
  const surfaceWidth = () => surface.evaluate(el => el.clientWidth);
  await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(await surfaceWidth());
  await panel.getByLabel('网页缩放').selectOption('150');
  await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(Math.round(await surfaceWidth() / 1.5) * 2);
  await panel.getByRole('button', { name: '交给代理' }).click();
  const chat = page.locator('.chat-textarea:visible');
  await chat.fill('保留这份草稿');
  await page.evaluate(() => { (window as any).browserFixture.state.url = 'https://fixture.test/'; });
  await expect(panel.getByLabel('网页地址')).toHaveValue('https://fixture.test/');
  const push = await page.evaluate(() => {
    const { calls, state } = (window as any).browserFixture;
    return { view: calls[0][2], sessionId: 'a', width: state.width, height: state.height,
      pointer: { x: 90, y: 60, kind: 'click', seq: state.revision + 1 } };
  });
  socket!.send(JSON.stringify({ event: 'sessionBrowserPointer', data: { ...push, view: 'unrelated-window' } }));
  await expect(panel.getByLabel('代理点击位置')).toHaveCount(0);
  // 不在 frame 中放入该点击，真实 WS 推送必须独立触发鼠标和光圈。
  socket!.send(JSON.stringify({ event: 'sessionBrowserPointer', data: push }));
  const cursor = panel.getByLabel('代理指针');
  await expect(cursor).toBeVisible();
  await expect(panel.getByLabel('代理点击位置')).toBeVisible();
  const screen = (await viewport.boundingBox())!, tip = (await cursor.boundingBox())!;
  expect(Math.abs(tip.x - screen.x - 90 * screen.width / push.width)).toBeLessThan(2);
  expect(Math.abs(tip.y - screen.y - 60 * screen.height / push.height)).toBeLessThan(2);
  await expect(panel.getByLabel('代理点击位置')).toHaveCount(0);
  await expect(chat).toBeFocused();
  await expect(chat).toHaveValue('保留这份草稿');
  const left = await chat.boundingBox(), right = await panel.boundingBox();
  expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x + 1);
  await panel.getByRole('button', { name: '接管网页' }).click();
  await expect(panel.getByLabel('代理指针')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).browserFixture.calls.filter((r: any[]) => r[3] === 'frame').at(-1)[4].viewport.height))
    .toBe(Math.round(await surface.evaluate(el => el.clientHeight) / 1.5));
  await viewport.click({ position: { x: 135, y: 90 } });
  const human = await page.evaluate(() => (window as any).browserFixture.calls.find((r: any[]) => r[3] === 'click')[4]);
  expect(Math.abs(human.x - 90)).toBeLessThanOrEqual(1);
  expect(Math.abs(human.y - 60)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1120, height: 830 });
  await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(Math.round(await surfaceWidth() / 1.5) * 2);
  const sidebar = (name: string) => page.locator('[aria-haspopup="menu"]').getByText(name, { exact: true });
  await sidebar('公开 B').click();
  await expect(panel).toHaveCount(0);
  await sidebar('公开 A').click();
  await expect(panel.getByLabel('网页地址')).toHaveValue('https://fixture.test/');
  await expect(panel.getByLabel('网页缩放')).toHaveValue('150');

  await page.evaluate(() => {
    const open = window.open;
    window.open = () => { window.open = open; return null; };
  });
  await panel.getByRole('button', { name: '独立窗口' }).click();
  await expect(panel.getByRole('alert')).toContainText('允许本站弹窗');
  await expect(panel.getByLabel('网页地址')).toHaveValue('https://fixture.test/');

  const detach = async () => {
    const popup = page.waitForEvent('popup');
    await panel.getByRole('button', { name: '独立窗口' }).click();
    const child = await popup;
    await expect(child.getByLabel('网页地址')).toHaveValue('https://fixture.test/');
    await expect(panel).toHaveCount(0);
    return child;
  };
  const popup = await detach();
  const pane = page.locator('.awu-chat-pane:visible');
  const showWindow = pane.getByRole('button', { name: '显示浏览器窗口' });
  const dockWindow = pane.getByRole('button', { name: '收回到会话' });
  const context = pane.getByRole('button', { name: /上下文/ });
  const kits = pane.getByTitle('Workspace Kits · Session 标准配件（实验）');
  // 同一个会话也可能处于很窄的分栏中；逐个核对可点击性和整个按钮的占位。
  const conversation = page.locator('[data-workbench-conversation]:visible').filter({ has: showWindow });
  for (const width of [760, 436, 280]) {
    await conversation.evaluate((el, size) => { el.style.maxWidth = size + 'px'; }, width);
    const buttons = [showWindow, dockWindow, context, kits];
    const bounds = await Promise.all(buttons.map(async button => {
      await expect(button).toBeVisible();
      return (await button.boundingBox())!;
    }));
    const area = (await pane.boundingBox())!;
    for (const [i, rect] of bounds.entries()) {
      expect(rect.x).toBeGreaterThanOrEqual(area.x);
      expect(rect.x + rect.width).toBeLessThanOrEqual(area.x + area.width);
      for (const other of bounds.slice(i + 1)) {
        const overlaps = rect.x < other.x + other.width && other.x < rect.x + rect.width
          && rect.y < other.y + other.height && other.y < rect.y + rect.height;
        expect(overlaps, `${width}px: controls overlap at ${rect.x},${rect.y}`).toBe(false);
      }
    }
    for (const button of buttons) await button.click({ trial: true });
  }
  await conversation.evaluate(el => el.style.removeProperty('max-width'));
  await sidebar('公开 B').click();
  await popup.getByLabel('网页缩放').selectOption('125');
  await popup.getByRole('button', { name: '交给代理' }).click();
  await expect(popup.getByRole('button', { name: '接管网页' })).toBeVisible();
  await popup.getByRole('button', { name: '收回到会话' }).click();
  await sidebar('公开 A').click();
  await expect(panel.getByRole('button', { name: '接管网页' })).toBeVisible();
  await expect(panel.getByLabel('网页缩放')).toHaveValue('125');
  const second = await detach();
  await second.close();
  await expect(panel.getByLabel('网页地址')).toHaveValue('https://fixture.test/');
  await page.getByRole('button', { name: '关闭公开 A', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await sidebar('公开 A').click();
  await expect(panel.getByLabel('网页地址')).toHaveValue('https://fixture.test/');
  await expect.poll(() => page.evaluate(() => {
    const calls = (window as any).browserFixture.calls as any[][];
    return [calls.filter(r => r[3] === 'open').length, new Set(calls.map(r => r[2])).size, calls.filter(r => r[3] === 'close').length];
  })).toEqual([1, 1, 0]);
  await panel.getByRole('button', { name: '关闭会话浏览器' }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).browserFixture.calls.at(-1).slice(0, 4)))
    .toEqual(['a', 'local', expect.any(String), 'close']);
  await sidebar('公开 B').click();
  await sidebar('公开 A').click();
  await expect(panel).toHaveCount(0);
});
