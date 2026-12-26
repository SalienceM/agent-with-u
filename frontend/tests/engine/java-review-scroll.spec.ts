import { expect, test, type Page } from '@playwright/test';

type Side = 'base' | 'head';
type Sample = { base: string | null; head: string | null };
const makeLines = (n: number) => Array.from({ length: n }, (_, i) => 'int value' + (i + 1) + ' = 0;');
const version = { base: '基线', head: '待审' };
const pane = (page: Page, side: Side) => page.getByRole('region', { name: version[side] + '源码' });
const line = (page: Page, side: Side, n: number) => page.getByRole('button', { name: version[side] + '第 ' + n + ' 行', exact: true });
const nav = (page: Page) => page.getByRole('navigation', { name: '当前文件改动' });
const prev = (page: Page) => nav(page).getByRole('button', { name: '上一处改动' });
const next = (page: Page) => nav(page).getByRole('button', { name: '下一处改动' });
const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));

async function mount(page: Page, sample: Sample, initial = 1, narrow = false, file = 'Api.java') {
  await page.setViewportSize({ width: narrow ? 390 : 1200, height: 640 });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0;background:#121824;color:white}' +
      '#root{display:flex;flex-direction:column;height:100vh}</style><div id="root"></div>' +
      '<script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};' +
      'window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>' });
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async ({ sample, initial, narrow, file }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { Source } = await import('/src/components/javaReview/Source.tsx');
    const root = createRoot(document.getElementById('root')!);
    const state = (window as any).review = { narrow, flow: false, reads: [] as string[], visits: [] as string[],
      point: { file, side: sample.head ? 'head' : 'base', line: initial } };
    const client = { source: async (_id: string, side: Side) => { state.reads.push(side); return sample[side]; } };
    const show = (patch = {}) => {
      Object.assign(state, patch);
      root.render(React.createElement(Source, {
        client, reviewId: 'frozen', point: state.point, flow: state.flow, narrow: state.narrow, indent: (state as any).indent,
        select: (point: { side: Side; line: number }) => { state.visits.push(point.side + ':' + point.line); show({ point }); },
      }));
    };
    (window as any).review.show = show;
    show();
  }, { sample, initial, narrow, file });
  await expect(page.getByText(/正在读取/).first()).toHaveCount(0);
  await expect(pane(page, 'head')).toBeVisible();
  await frames(page);
}

test.afterEach(async ({ page }) => {
  expect(await page.pageErrors()).toEqual([]);
  expect(await page.evaluate(() => (window as any).review.reads.sort())).toEqual(['base', 'head']);
});

for (const narrow of [false, true]) test('navigation counts contiguous hunks and wraps in both directions, narrow=' + narrow, async ({ page }) => {
  const base = makeLines(2000), head = base.slice();
  head[31] = 'replace one'; head[32] = 'replace two';
  head.splice(1799, 2);
  head.splice(710, 0, 'insert one', 'insert two');
  await mount(page, { base: base.join('\n'), head: head.join('\n') }, 32, narrow);
  const code = pane(page, 'head').locator('[data-source-line]').first();
  await expect(code).toHaveCSS('font-size', '12px');
  await expect(code).toHaveCSS('line-height', '18px');
  expect((await code.boundingBox())!.height).toBe(18);
  await expect(nav(page)).toContainText('1 / 3 处改动');
  await prev(page).click();
  await expect(nav(page)).toContainText('3 / 3 处改动');
  await expect(line(page, 'base', 1800)).toHaveAttribute('aria-current', 'location');
  await expect(line(page, 'base', 1800)).toBeInViewport();
  await next(page).click();
  await expect(line(page, 'head', 32)).toBeInViewport();
  await next(page).click();
  await expect(nav(page)).toContainText('2 / 3 处改动');
  await expect(line(page, 'head', 711)).toBeInViewport();
  await line(page, 'head', 712).click();
  await expect(nav(page)).toContainText('2 / 3 处改动');
  await prev(page).click();
  await expect(line(page, 'head', 32)).toBeInViewport();
  expect(await page.evaluate(() => (window as any).review.visits))
    .toEqual(['base:1800', 'head:32', 'head:711', 'head:712', 'head:32']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(narrow ? 390 : 1200);
});

test('manual scrolling changes the next target without sending clicks or moving the chosen line', async ({ page }) => {
  const base = makeLines(2500), head = base.slice();
  for (const i of [15, 500, 1600, 2300]) head[i] += ' changed';
  await mount(page, { base: base.join('\n'), head: head.join('\n') }, 16);
  await pane(page, 'head').evaluate(el => { el.scrollTop = 18 * 1000; });
  await frames(page);
  expect(await page.evaluate(() => (window as any).review.visits)).toEqual([]);
  await next(page).click();
  await expect(line(page, 'head', 1601)).toHaveAttribute('aria-current', 'location');
  await expect(nav(page)).toContainText('3 / 4 处改动');
  const selected = line(page, 'base', 1613);
  const y = (await selected.boundingBox())!.y;
  await selected.click();
  await expect(selected).toHaveAttribute('aria-current', 'location');
  await frames(page);
  expect((await selected.boundingBox())!.y).toBe(y);
  await prev(page).click();
  await expect(line(page, 'head', 1601)).toHaveAttribute('aria-current', 'location');
});

test('rapid two-way scrolling, horizontal movement, resizing and hiding keep a stable virtual window', async ({ page }) => {
  const base = makeLines(6500), head = base.slice();
  head[10] = '\t' + 'long line '.repeat(300);
  head[6010] = 'last change';
  await mount(page, { base: base.join('\n'), head: head.join('\n') });
  const before = pane(page, 'base'), after = pane(page, 'head');
  const width = await after.evaluate(el => { el.scrollLeft = 135; return el.scrollWidth; });
  await after.hover();
  await page.mouse.wheel(0, 820);
  await expect.poll(() => before.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  const offsets = await page.evaluate(async () => {
    const [base, head] = document.querySelectorAll<HTMLDivElement>('[role=region]');
    const history = [];
    for (let i = 1; i <= 24; i++) {
      const y = i * 3107;
      (i % 2 ? head : base).scrollTop = y;
      await new Promise(requestAnimationFrame);
      history.push([y, base.scrollTop, head.scrollTop]);
    }
    return history;
  });
  for (const [y, left, right] of offsets) expect([left, right]).toEqual([y, y]);
  const y = offsets.at(-1)![0];
  const topLine = Math.ceil(y / 18) + 1;
  const stable = async () => {
    await frames(page);
    expect(await before.evaluate(el => el.scrollTop)).toBe(y);
    expect(await after.evaluate(el => [el.scrollTop, el.scrollLeft, el.scrollWidth])).toEqual([y, 135, width]);
    await expect(line(page, 'base', topLine)).toBeInViewport();
    expect(await before.getByRole('button').count()).toBeLessThan(100);
  };
  await stable();
  await page.evaluate(() => (window as any).review.show({ narrow: true }));
  await stable();
  await page.evaluate(() => { document.getElementById('root')!.style.display = 'none'; });
  await frames(page);
  await page.evaluate(() => { document.getElementById('root')!.style.display = 'flex'; });
  await stable();
  await after.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await frames(page);
  await expect(line(page, 'head', 6500)).toBeInViewport();
  await expect(line(page, 'base', 6500)).toBeInViewport();
});

test('a single distant change can still be located from an unchanged line', async ({ page }) => {
  const base = makeLines(700), head = base.slice();
  head[610] = 'distant change';
  await mount(page, { base: base.join('\n'), head: head.join('\n') });
  await expect(nav(page)).toContainText('共 1 处改动');
  await next(page).click();
  await expect(line(page, 'head', 611)).toBeInViewport();
  await expect(nav(page)).toContainText('1 / 1 处改动');
});

for (const side of ['base', 'head'] as const) test('added or deleted file counts as one hunk, existing side ' + side, async ({ page }) => {
  await mount(page, { base: null, head: null, [side]: makeLines(400).join('\n') }, 301, true);
  await expect(nav(page)).toContainText('1 / 1 处改动');
  await expect(line(page, side, 301)).toBeInViewport();
  await next(page).click();
  await expect(line(page, side, 1)).toBeInViewport();
});

test('identical text opens only one copy without diff navigation', async ({ page }) => {
  await mount(page, { base: 'class A {}', head: 'class A {}' });
  await expect(nav(page)).toHaveCount(0);
  await expect(pane(page, 'base')).toHaveCount(0);
  await expect(pane(page, 'head')).toContainText('class A {}');
});

test('Java mapper syntax, actual tabs and raw text survive theme changes and method navigation', async ({ page }, info) => {
  const head = [
    'package demo;', '', 'import java.util.List;', '', '@Mapper',
    'public interface BatchPlanMapper {', '\t/**', '\t * 查询计划 <img onerror=alert(1)>', '\t */',
    '\tList<BatchPlan> findByNamespace(', '\t\t@Param("namespace") String namespace,',
    '\t\t@Param("limit") int limit);', '', '\tdefault int size() {', '\t\treturn 42;', '\t}', '}',
  ];
  const base = head.slice(); base[10] = '\t\t@Param("name") String name,'; base[14] = '\t\treturn 0;';
  await mount(page, { base: base.join('\n'), head: head.join('\n') }, 11, false, 'BatchPlanMapper.java');
  const after = pane(page, 'head');
  const token = (kind: string, value: string) => after.locator('[data-token="' + kind + '"]').getByText(value, { exact: true });
  const parts = [['keyword', 'public'], ['type', 'BatchPlan'], ['annotation', '@Param'], ['string', '"namespace"'],
    ['number', '42'], ['method', 'findByNamespace']];
  const palette = async () => Promise.all(parts.map(([kind, value]) => token(kind, value).first().evaluate(el => getComputedStyle(el).color)));
  await expect(after.locator('[data-token="comment"]')).toContainText(['查询计划']);
  await expect(after.locator('img')).toHaveCount(0);
  const original = () => after.locator('[data-source-line]').allTextContents();
  expect(await original()).toEqual(head);
  const width = (n: number) => after.locator('[data-source-line="' + n + '"] > span:first-child').evaluate(el => el.getBoundingClientRect().width);
  expect(await width(11)).toBeCloseTo(2 * await width(10), 1);
  const dark = await palette();
  expect(new Set(dark).size).toBe(parts.length);
  await page.screenshot({ path: info.outputPath('mapper-dark.png') });
  await page.evaluate(() => document.body.dataset.markdownTheme = 'light');
  const light = await palette();
  expect(new Set(light).size).toBe(parts.length);
  expect(light.every((color, i) => color !== dark[i])).toBeTruthy();
  await page.screenshot({ path: info.outputPath('mapper-light.png') });
  await page.evaluate(() => (window as any).review.show({ flow: true, indent: 2 }));
  await expect(pane(page, 'base')).toHaveCount(0);
  await expect.poll(() => width(6)).toBe(0);
  await expect.poll(() => width(11)).toBeCloseTo(2 * await width(10), 1);
  expect(await width(11)).toBeLessThan(40);
  expect(await original()).toEqual(head);
});

test('unindented Java gains visible nesting and folding leaves hunk navigation on original rows', async ({ page }) => {
  const head = ['class A {', 'void f() {', 'if (ready) {', 'work();', '}', '}', '}'];
  const base = head.slice(); base[3] = 'old();';
  await mount(page, { base: base.join('\n'), head: head.join('\n') });
  await page.evaluate(() => (window as any).review.show({ indent: 4 }));
  const after = pane(page, 'head'), before = pane(page, 'base');
  const prefix = after.locator('[data-source-line="4"] > span:first-child');
  await expect.poll(() => prefix.evaluate(el => (el as HTMLElement).style.width)).toBe('12ch');
  await expect(prefix).toHaveCSS('background-image', /repeating-linear-gradient/);
  expect(await after.locator('[data-source-line]').allTextContents()).toEqual(head);
  await after.getByRole('button', { name: '折叠待审第 2 行' }).click();
  await expect(line(page, 'head', 4)).toHaveCount(0);
  await expect(line(page, 'base', 4)).toHaveCount(0);
  await expect(before.getByRole('button', { name: '展开基线第 2 行' })).toBeVisible();
  await next(page).click();
  await expect(line(page, 'head', 4)).toHaveAttribute('aria-current', 'location');
  await expect(line(page, 'base', 4)).toBeVisible();
  expect(await after.locator('[data-source-line]').allTextContents()).toEqual(head);
});

test('reindented long lines keep horizontal position when leaving the virtual window', async ({ page }) => {
  const text = ['class Main {', 'void run() {', 'if (ready) {', 'String name = "' + 'a'.repeat(225) + '";',
    '}', ...makeLines(200), '}', '}'].join('\n');
  await mount(page, { head: text, base: text });
  const after = pane(page, 'head');
  const width = await after.evaluate(el => el.scrollWidth);
  await page.evaluate(() => (window as any).review.show({ indent: 8 }));
  await expect.poll(() => after.evaluate(el => el.scrollWidth)).toBeGreaterThan(width + 120);
  const position = await after.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    el.scrollTop = 18 * 120;
    return [el.scrollWidth, el.scrollLeft];
  });
  await expect(line(page, 'head', 4)).toHaveCount(0);
  await frames(page);
  expect(await after.evaluate(el => [el.scrollWidth, el.scrollLeft])).toEqual(position);
});

test('MyBatis XML uses SQL highlighting inside dynamic tags and keeps bindings intact', async ({ page }, info) => {
  const text = ['<mapper namespace="app.Repository">', '  <select id="find" resultType="Item">',
    '    SELECT id, name FROM plan', '    <where>', '      <if test="id != null">AND id = #{id}</if>',
    '      <![CDATA[ AND id < 100 ]]>', '    </where>', '  </select>', '</mapper>'].join('\n');
  await mount(page, { head: text, base: text }, 1, false, 'Repository.xml');
  const after = pane(page, 'head');
  await expect(after.locator('[data-token="tag"]')).toContainText(['mapper', 'select', 'if']);
  await expect(after.locator('[data-token="keyword"]')).toContainText(['SELECT', 'FROM', 'AND']);
  await expect(after.locator('[data-token="constant"]')).toHaveText('#{id}');
  expect((await after.locator('[data-source-line]').allTextContents()).join('\n')).toBe(text);
  await page.screenshot({ path: info.outputPath('mapper-xml.png') });
});

for (const [file, content, kind] of [
  ['query.sql', 'SELECT * FROM thing WHERE a = 1', 'keyword'],
  ['application.yml', 'server:\n  port: 8080', 'property'],
  ['application.properties', 'server.port=8080', 'property'],
  ['config.json', '{"name":"dark"}', 'string'],
]) test('syntax for ' + file, async ({ page }) => {
  await mount(page, { head: content, base: content }, 1, false, file);
  await expect(pane(page, 'head').locator('[data-token="' + kind + '"]').first()).toBeVisible();
});

test('cross-line comments keep their color across a virtual window boundary', async ({ page }) => {
  const head = ['class A {', '/*', ...Array(560).fill('private void fake() {}'), '*/', 'void real() {}', '}'].join('\n');
  await mount(page, { head, base: head }, 550);
  await expect(pane(page, 'head').locator('[data-source-line="550"] [data-token="comment"]')).toHaveText('private void fake() {}');
  await expect(pane(page, 'head').locator('[data-token="method"]')).toHaveText('real');
});

test('large input limits are explicit and do not invent a hunk count', async ({ page }) => {
  await mount(page, { base: 'a', head: 'x'.repeat(65537) });
  await expect(nav(page)).toContainText('无法逐行对齐');
  await expect(nav(page)).not.toContainText('0 处改动');
  await expect(nav(page).getByRole('button')).toHaveCount(0);
});
