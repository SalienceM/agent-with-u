import { test, expect, type Page } from '@playwright/test';

const VISUALIZE_PATH = 'C:/Users/Administrator/.codex/visualizations/2026/11/14/session/receipt-flow-diff.html';
const VISUALIZE_TITLE = '原有调度流程与外部回执改动对照';
const MARK_START = '\uE200';
const MARK_SEP = '\uE202';
const MARK_END = '\uE201';
const inlineCall = (name: string, payload: unknown) => `${MARK_START}${name}${MARK_SEP}${JSON.stringify(payload)}${MARK_END}`;

const content = [
  '我会用 `visualize` 把图改成可以切换场景的对照图。',
  '',
  inlineCall('visualize', { path: VISUALIZE_PATH, title: VISUALIZE_TITLE }),
  '',
  '后面这段普通文字仍要保留。',
].join('\n');

async function mount(page: Page, { text, readResult }: { text: string; readResult: any }) {
  const origin = test.info().project.use.baseURL;
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><div id="root"></div>
      <style>*{box-sizing:border-box}body{margin:0;font:14px system-ui}#root{min-height:100vh}</style>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async ({ text, readResult }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { MessageBubble } = await import('/src/components/MessageBubble.tsx');
    const { api } = await import('/src/api.ts');
    const fixture = { reads: [] as unknown[][], message: { id: 'viz-fixture', role: 'assistant', content: text, timestamp: 1 } as any };
    (window as any).vizFixture = fixture;
    api.visualizationRead = async (path: string, execKey?: string) => {
      fixture.reads.push([path, execKey]);
      return readResult;
    };
    createRoot(document.getElementById('root')!).render(React.createElement('div', {
      style: { '--theme-bg': '#ffffff', '--theme-bg-secondary': '#f6f8fa', '--theme-text': '#1f2328',
        '--theme-text-muted': '#656d76', '--theme-accent': '#0969da', '--theme-border': '#d0d7de' } as any,
    }, React.createElement(MessageBubble, {
      message: fixture.message, renderMarkdown: true, sessionId: 'viz-fixture', executor: 'fixture-node',
      workingDir: 'C:/fixture', onFocusFile: () => {},
    })));
  }, { text, readResult });
}

test('visualize inline call renders a card instead of raw JSON', async ({ page }) => {
  await mount(page, { text: content, readResult: { status: 'ok', text: '<section id="viz"><h2>首日 PNROD → 次日 SCH</h2><button type="button">正常执行</button></section>' } });
  const card = page.getByLabel(`可视化：${VISUALIZE_TITLE}`);
  await expect(card).toBeVisible();
  await expect(card.locator('iframe')).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).vizFixture.reads)).toEqual([[VISUALIZE_PATH, 'fixture-node']]);
  await expect(page.getByText('"path"', { exact: false })).toHaveCount(0);
  expect(await page.evaluate(() => document.body.innerText.includes('\uE200'))).toBe(false);
  await expect(page.getByText('我会用', { exact: false })).toBeVisible();
  await expect(page.getByText('后面这段普通文字仍要保留。')).toBeVisible();
  await expect(page.frameLocator('iframe').getByText('首日 PNROD → 次日 SCH')).toBeVisible();
  await expect(page.frameLocator('iframe').getByRole('button', { name: '正常执行' })).toBeVisible();
});

test('failed visualization keeps title and shows an actionable error', async ({ page }) => {
  await mount(page, { text: content, readResult: { status: 'error', message: '可视化文件不存在；可能已被清理' } });
  const card = page.getByLabel(`可视化：${VISUALIZE_TITLE}`);
  await expect(card).toBeVisible();
  await expect(card.getByRole('alert')).toContainText('可视化文件不存在');
  await expect(card.getByRole('alert')).toContainText(VISUALIZE_PATH);
  await expect(card.getByRole('button', { name: '重试' })).toBeVisible();
});

test('unknown inline calls stay as text', async ({ page }) => {
  const unknown = `前缀\n\n${inlineCall('unknownTool', { x: 1 })}\n\n后缀`;
  await mount(page, { text: unknown, readResult: { status: 'ok', text: 'unused' } });
  await expect(page.getByText('前缀', { exact: false })).toBeVisible();
  await expect(page.locator('section[data-visualize-card]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).vizFixture.reads)).toEqual([]);
});
