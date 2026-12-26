import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: [
      '<style>body{margin:0;font:14px system-ui}#root{height:100vh;background:#171d28;max-width:350px}</style><div id="root"></div>',
      '<script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);',
      'window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>',
    ].join('') });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const { React, createRoot } = await import('/tests/engine/chat-kit-feedback-harness.ts');
    const { Assistant } = await import('/src/components/javaReview/Assistant.tsx');
    const root = createRoot(document.getElementById('root')!);
    const fixture: any = (window as any).reviewAssistant = { calls: [], history: {}, wait: false };
    const route = { backendId: 'codex', model: 'demo', label: '后端甲', inherit: true, type: 'codex-office' };
    const other = { ...route, backendId: 'other', label: '其他后端', inherit: false };
    const client = { async extension(action: string, reviewId: string, payload: any) {
      if (action !== 'assistant' || reviewId !== 'review') throw new Error('错误上下文');
      fixture.calls.push(payload);
      const { op, method, requestId } = payload;
      const history = fixture.history[method] ||= [];
      const facts = [{ id: 'E1', text: '导出入口可达 ' + method, method, side: 'head', line: 21 }];
      const evidence = { facts, limits: [], contextDigest: method };
      if (op === 'options') return { ...evidence, routes: fixture.unavailable ? [other] : [other, route], runs: [...history] };
      if (op === 'preview') return { preview: { requestId, route, contextDigest: fixture.mismatch || method, constraints: '只读走查',
        content: payload.question + ' / ' + facts[0].text + (payload.priorRequest ? ' / 上次回答' : ''), approval: 'proof' } };
      if (op === 'start') {
        if (payload.approval !== 'proof') throw new Error('无预览');
        const run = { ...evidence, task: payload.task, state: 'running', route, requestId, createdAt: 100 };
        history.unshift(run);
        if (fixture.lostReceipt) throw new Error('回执丢失');
        return { run };
      }
      if (op === 'status' && fixture.wait) await new Promise(resolve => { fixture.release = resolve; });
      if (op === 'status' || op === 'cancel') {
        const value = op === 'cancel' ? { state: 'cancelled', reason: '已取消，未采纳回答。' }
          : { state: 'succeeded', answer: { claims: [{ kind: 'FACT', text: facts[0].text, refs: ['E1'] }] } };
        history[0] = { ...history[0], ...value };
        return { run: history[0] };
      }
      throw new Error(op);
    } };
    fixture.show = (method: string, focus?: object) => root.render(React.createElement(Assistant, {
      client, review: { reviewId: 'review', head: { methods: [{ id: 'Other#lookup()', file: 'Other.java', line: 20, end: 30, features: [] }] } },
      entry: { id: 'Flight#find()' }, method, mode: 'both', narrow: window.innerWidth < 640, focus,
      close() { root.unmount(); }, select(...args: unknown[]) { fixture.selection = args; },
    }));
    fixture.show('Cache#load()');
  });
  await expect(page.getByRole('complementary', { name: 'AI 对话' })).toBeVisible();
  await expect(page.getByLabel('问题', { exact: true })).toBeEnabled();
}

const calls = (page: Page) => page.evaluate(() => (window as any).reviewAssistant.calls.map((c: any) => c.op));
async function preview(page: Page, question = '谁在调用这个方法？') {
  await page.getByLabel('问题', { exact: true }).fill(question);
  await page.getByRole('button', { name: '预览发送内容' }).click();
  await expect(page.locator('pre')).toContainText('只读走查 ' + question + ' / 导出入口可达 Cache#load()');
}

test('question-only chat, exact preview, verified citations and cancellation', async ({ page }, info) => {
  await mount(page, 320);
  expect(await calls(page)).toEqual(['options']);
  await expect(page.getByText('跟随会话 · 后端甲 · demo')).toBeVisible();
  await expect(page.getByText(/不发送完整源码/)).toBeVisible();
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /归纳主线|五问建议|节点问答/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '预览发送内容' })).toBeDisabled();
  await page.screenshot({ path: info.outputPath('chat.png') });
  await preview(page);
  expect(await calls(page)).toEqual(['options', 'preview']);
  await page.screenshot({ path: info.outputPath('preview.png') });
  await page.getByRole('button', { name: '确认发送' }).click();
  await page.getByRole('button', { name: 'E1 · 待审 L21' }).click();
  expect(await page.evaluate(() => (window as any).reviewAssistant.selection)).toEqual(['Cache#load()', 'head', 21]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByRole('log')).toContainText('谁在调用这个方法？');
  await expect(page.getByRole('log')).toContainText('导出入口可达 Cache#load()');
  await expect(page.getByLabel('问题', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('带上上次回答继续追问')).toBeChecked();
  await page.screenshot({ path: info.outputPath('answer.png') });
  await preview(page, '导出时也会写缓存吗？');
  await expect(page.locator('pre')).toContainText('上次回答');
  const sent = await page.evaluate(() => (window as any).reviewAssistant.calls);
  expect(sent[1]).toMatchObject({ task: 'question', question: '谁在调用这个方法？', backendId: '', runtime: {}, priorRequest: '' });
  expect(sent[2]).toEqual({ ...sent[1], op: 'start', approval: 'proof' });
  expect(sent.at(-1).priorRequest).toEqual(sent.find((c: any) => c.op === 'start').requestId);
  await page.getByRole('button', { name: '确认发送' }).click();
  await page.getByRole('button', { name: '取消问答' }).click();
  await expect(page.getByText(/已取消，未采纳回答/)).toBeVisible();
  expect((await calls(page)).filter((op: string) => op === 'start')).toHaveLength(2);
  await page.getByLabel('带上上次回答继续追问').uncheck();
  await preview(page, '独立的问题');
  await expect(page.locator('pre')).not.toContainText('上次回答');
  await page.getByRole('button', { name: '返回编辑' }).click();
  await expect(page.getByLabel('问题', { exact: true })).toHaveValue('独立的问题');
  await page.getByRole('button', { name: '关闭对话' }).click();
  await expect(page.getByRole('complementary', { name: 'AI 对话' })).toHaveCount(0);
  expect((await calls(page)).filter((op: string) => op === 'start')).toHaveLength(2);
});

test('source line resolves the actual method and refuses unowned lines', async ({ page }) => {
  await mount(page, 840);
  const go = (line: number) => page.evaluate(line => (window as any).reviewAssistant.show('Cache#load()', { side: 'head', file: 'Other.java', line }), line);
  await go(21);
  await expect(page.getByText('Other.lookup · 待审第 21 行')).toBeVisible();
  await expect(page.getByLabel('问题', { exact: true })).toBeEnabled();
  expect(await page.evaluate(() => (window as any).reviewAssistant.calls.at(-1))).toMatchObject({
    method: 'Other#lookup()', op: 'options', focus: { file: 'Other.java', side: 'head', line: 21 },
  });
  await go(10);
  await expect(page.getByText(/当前行无法唯一对应/)).toBeVisible();
  expect(await calls(page)).toEqual(['options', 'options']);
});

test('late answers are visible only when their original selection is reopened', async ({ page }) => {
  await mount(page, 840);
  await page.evaluate(() => { (window as any).reviewAssistant.wait = true; });
  await preview(page);
  await page.getByRole('button', { name: '确认发送' }).click();
  await page.waitForFunction(() => !!(window as any).reviewAssistant.release);
  await page.evaluate(() => (window as any).reviewAssistant.show('Other#lookup()'));
  await expect(page.getByText('Other.lookup · 改动前后')).toBeVisible();
  await page.evaluate(() => (window as any).reviewAssistant.release());
  await expect(page.getByRole('log')).not.toContainText('Cache#load()');
  await page.evaluate(() => (window as any).reviewAssistant.show('Cache#load()'));
  await expect(page.getByRole('button', { name: 'E1 · 待审 L21' })).toBeVisible();
  await expect(page.getByRole('log')).not.toContainText('谁在调用这个方法');
  expect((await calls(page)).filter((op: string) => op === 'start')).toHaveLength(1);
});

test('no alternate backend is selected when the session backend is unavailable', async ({ page }) => {
  await mount(page, 320);
  await page.evaluate(() => {
    const fixture = (window as any).reviewAssistant;
    fixture.unavailable = true;
    fixture.show('Other#lookup()');
  });
  await expect(page.getByText(/当前会话的后端无法回答/)).toBeVisible();
  await expect(page.getByRole('button', { name: '预览发送内容' })).toHaveCount(0);
  expect(await calls(page)).toEqual(['options', 'options']);
});

test('a mismatched evidence preview cannot be sent', async ({ page }) => {
  await mount(page, 390);
  await page.evaluate(() => { (window as any).reviewAssistant.mismatch = 'other'; });
  await page.getByLabel('问题', { exact: true }).fill('影响哪里？');
  await page.getByRole('button', { name: '预览发送内容' }).click();
  await expect(page.getByRole('alert')).toContainText('无法核对发送内容');
  await expect(page.getByRole('button', { name: '确认发送' })).toHaveCount(0);
  expect(await calls(page)).toEqual(['options', 'preview']);
});

test('a lost receipt only checks the same request and never resends', async ({ page }) => {
  await mount(page, 390);
  await page.evaluate(() => { (window as any).reviewAssistant.lostReceipt = true; });
  await preview(page);
  await page.getByRole('button', { name: '确认发送' }).click();
  await expect(page.getByText(/未确认提交结果/)).toBeVisible();
  await expect(page.getByRole('button', { name: '预览发送内容' })).toHaveCount(0);
  await page.getByRole('button', { name: '核对状态' }).click();
  await expect(page.getByRole('button', { name: 'E1 · 待审 L21' })).toBeVisible();
  expect(await calls(page)).toEqual(['options', 'preview', 'start', 'status']);
  const history = await page.evaluate(() => (window as any).reviewAssistant.calls);
  expect(history[3].requestId).toEqual(history[2].requestId);
});
