import { test, expect, type Page } from '@playwright/test';

const table = '| 左列 | 居中 | 右列 |\n| :--- | :---: | ---: |\n| **内容** | `code` | [链接](https://example.test "链接标题") |\n| 第二行 | | 42 |';
const syntax = '# 渲染验收\n\n## 层级与内容\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级\n\n**粗体** *强调* ~~删除~~\n下一行\n\n3. 第三项\n4. 第四项\n   - 嵌套条目\n\n- [x] 完成\n- [ ] 待办\n\n> 引用第一段\n>\n> 第二段\n\n---\n\n' + table + '\n\n```js title="demo"\nconst answer = 42;\n```';
const wide = '| A | B | C | D | E | F |\n|---|---|---|---|---|---|\n| ' + Array(6).fill('identifier_' + 'x'.repeat(25)).join(' | ') + ' |';
const longCode = '  const data = "' + 'x'.repeat(240) + '";  ';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS7kAAAAASUVORK5CYII=';
const flightDiagram = [
  'flowchart TD',
  '    A[加载本次覆盖范围内的有效航段] --> B[建立二次比对索引及待取消集合]',
  '    B --> C[分批读取SCH文件]',
  '    C --> D{是否匹配旧航段}',
  '    D -->|否| E[新增航段]',
  '    D -->|是| F[从待取消集合移除匹配ID]',
  '    F --> G{业务字段是否变化}',
  '    G -->|变化| H[更新原航段]',
  '    G -->|未变化| I[无需写数据库]',
  '    E --> J{文件是否全部处理成功}',
  '    H --> J',
  '    I --> J',
  '    J -->|继续读取| C',
  '    J -->|全部成功| K[取消集合中剩余的旧航段]',
  '    J -->|失败| L[停止收尾和发布]',
  '    K --> M[完成并发布SCH]',
].join('\n');
const mermaidFence = (source: string) => '```mermaid\n' + source + '\n```';
const diagramImages = (page: Page) => page.getByRole('img', { name: 'Mermaid 图表', exact: true });
const displayMode = (page: Page) => page.getByRole('group', { name: '消息显示方式' });

async function expectDesignDiagram(page: Page, name: string, labels: string[]) {
  const image = page.getByRole('img', { name, exact: true });
  await expect(image).toBeVisible({ timeout: 15_000 });
  const text = await image.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight || !/^(blob:|data:image\/svg\+xml)/.test(image.src)) {
      throw new Error('Expected a decodable local SVG');
    }
    const svg = new DOMParser().parseFromString(await (await fetch(image.src)).text(), 'image/svg+xml');
    return Array.from(svg.querySelectorAll('text, foreignObject')).map(element => element.textContent).join(' ');
  });
  for (const label of labels) expect(text).toContain(label);
}

type Surface = 'chat' | 'reader' | 'shared';

// Empty page + production components; every WebSocket and non-fixture HTTP blocked.
async function mount(page: Page, { width = 1200, theme = 'dark', surface = 'chat' as Surface, source = syntax, renderMarkdown = true } = {}) {
  const origin = test.info().project.use.baseURL;
  await page.setViewportSize({ width, height: 920 });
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
  await page.evaluate(async ({ theme, surface, source, image, renderMarkdown }) => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { MessageBubble } = await import('/src/components/MessageBubble.tsx');
    const { MarkdownPreview } = await import('/src/components/MarkdownPreview.tsx');
    const { MarkdownStyles } = await import('/src/components/MarkdownStyles.tsx');
    const { MarkdownBody } = await import('/src/components/MarkdownBody.tsx');
    const { markdownToHtml } = await import('/src/utils/markdown.ts');
    const { themes } = await import('/src/hooks/useConfig.ts');
    const { api } = await import('/src/api.ts');
    const palette = themes[theme];
    localStorage.setItem('agentwithu.markdownPreview.theme', theme);
    localStorage.setItem('agentwithu.markdownPreview.tocOpen', '0');
    const fixture = { copied: '', draft: '', focused: [] as unknown[], sessions: [] as unknown[], images: [] as string[],
      fileReads: [] as unknown[][], fileBytes: image,
      message: { id: 'md-fixture', role: 'assistant', content: source, timestamp: 1 } as any,
      update: (_value: any) => {}, export: (_text: string) => '' };
    (window as any).mdFixture = fixture;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { fixture.copied = text; } } });
    window.addEventListener('awu-open-workspace-session', (event: any) => fixture.sessions.push(event.detail));
    api.getSkillImage = async (filename: string) => { fixture.images.push(filename); return { ok: true, mime: 'image/png', base64: image }; };
    api.syncFileStat = async (dir: string, rel: string, node?: string) => {
      fixture.fileReads.push(['stat', dir, rel, node]);
      return { status: 'ok', size: 128 };
    };
    api.syncReadFile = async (dir: string, rel: string, node?: string) => {
      fixture.fileReads.push(['read', dir, rel, node]);
      return { status: 'ok', data: fixture.fileBytes };
    };
    api.sendMessage = async () => { throw new Error('Rendering must never send'); };
    const root = createRoot(document.getElementById('root')!);
    const render = () => root.render(React.createElement('div', { className: 'app-root', 'data-markdown-theme': theme, style: {
      '--theme-bg': palette.bg, '--theme-bg-secondary': palette.bgSecondary, '--theme-bg-tertiary': palette.bgTertiary,
      '--theme-text': palette.text, '--theme-text-muted': palette.textMuted, '--theme-accent': palette.accent,
      '--theme-border': palette.border, '--theme-code-bg': palette.codeBg, '--theme-message-bg': 'transparent',
      '--md-panel': palette.bgSecondary, '--md-soft': palette.bgTertiary, '--md-code': palette.codeBg,
      color: palette.text, background: `linear-gradient(140deg, ${palette.bg}, ${palette.bgSecondary})`, minHeight: '100vh',
    } }, React.createElement(MarkdownStyles), surface === 'reader'
      ? React.createElement('div', { style: { height: '900px', minWidth: 0 } }, React.createElement(MarkdownPreview, { source: fixture.message.content, initialDark: theme === 'dark' }))
      : surface === 'shared'
        ? React.createElement(MarkdownBody, { style: { padding: 16, minWidth: 0 }, text: fixture.message.content })
        : React.createElement(MessageBubble, { message: fixture.message, renderMarkdown, sessionId: 'md-fixture', executor: 'fixture-node', workingDir: 'C:/fixture',
          onFocusFile: (...args: unknown[]) => fixture.focused.push(args), onInsertCommand: (value: string) => { fixture.draft = value; } })));
    fixture.update = (patch: any) => { fixture.message = { ...fixture.message, ...patch }; render(); };
    const { buildStandaloneMarkdownHtml } = await import('/src/utils/markdownExport.ts');
    fixture.export = (text: string) => buildStandaloneMarkdownHtml('验收.md', markdownToHtml(text));
    render();
  }, { theme, surface, source, image, renderMarkdown });
  await expect(page.locator(renderMarkdown ? '.md-content' : '.message-bubble-wrapper').first()).toBeVisible();
}

async function tableStyles(page: Page) {
  return page.locator('thead th').evaluateAll(cells => cells.map(cell => {
    const css = getComputedStyle(cell);
    return { align: css.textAlign, border: parseFloat(css.borderTopWidth), style: css.borderTopStyle, padding: parseFloat(css.paddingLeft), background: css.backgroundColor };
  }));
}

for (const width of [1200, 360]) for (const theme of ['dark', 'light']) {
  test(`chat grammar, table grid and theme (${theme}, ${width})`, async ({ page }, info) => {
    await mount(page, { width, theme });
    const styles = await tableStyles(page);
    expect(styles.map(cell => cell.align)).toEqual(['left', 'center', 'right']);
    for (const cell of styles) { expect(cell.border).toBeGreaterThan(0); expect(cell.style).toBe('solid'); expect(cell.padding).toBeGreaterThan(4); expect(cell.background).not.toBe('rgba(0, 0, 0, 0)'); }
    for (let level = 1; level <= 6; level++) await expect(page.locator(`.md-content h${level}`)).toBeVisible();
    await expect(page.locator('ol')).toHaveAttribute('start', '3');
    await expect(page.locator('ol ul')).toContainText('嵌套');
    await expect(page.locator('input[type=checkbox]').first()).toBeChecked();
    await expect(page.locator('input[type=checkbox]').first()).toBeDisabled();
    await expect(page.locator('blockquote p')).toHaveCount(2);
    await expect(page.locator('del')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('pre > code .hljs-keyword')).toHaveText('const');
    await expect(page.getByRole('link', { name: '链接', exact: true })).toHaveAttribute('title', '链接标题');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: info.outputPath(`markdown-${theme}-${width}.png`), fullPage: true });
  });

  test(`wide content scrolls locally (${theme}, ${width})`, async ({ page }) => {
    await mount(page, { width, theme, source: wide + '\n\n```text\n' + longCode + '\n```\n\n' + 'url'.repeat(250) + '\n\n`' + 'inline'.repeat(130) + '`' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    for (const selector of ['.md-table-wrap', 'pre.md-pre']) {
      const box = page.locator(selector);
      expect(await box.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await box.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      expect(await box.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    }
    await page.locator('.md-table-wrap').focus();
    await expect(page.locator('.md-table-wrap')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('pre > code')).toHaveText(longCode);
  });
}

for (const surface of ['reader', 'shared'] as Surface[]) {
  test(`${surface} without App retains layout and local highlight theme`, async ({ page }, info) => {
    await mount(page, { surface, width: 360 });
    expect((await tableStyles(page)).map(cell => cell.align)).toEqual(['left', 'center', 'right']);
    expect((await tableStyles(page))[0].border).toBeGreaterThan(0);
    await expect(page.locator('.md-content pre > code')).toHaveCSS('padding-left', '0px');
    await expect(page.locator('.md-content pre > code')).toHaveCSS('overflow-x', 'visible');
    const keyword = page.locator('.hljs-keyword');
    const dark = await keyword.evaluate(el => getComputedStyle(el).color);
    if (surface === 'reader') {
      await page.getByRole('button', { name: /白天/ }).click();
      await expect(keyword).not.toHaveCSS('color', dark);
      await page.getByRole('button', { name: /展开目录/ }).click();
      await expect(page.getByRole('navigation')).toContainText('渲染验收');
      await page.getByRole('button', { name: '关闭目录', exact: true }).click();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    if (surface === 'reader') await page.locator('pre.md-pre').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`markdown-${surface}.png`), fullPage: true });
  });
}

test('code copy, draft insertion, file and Session links retain existing behavior', async ({ page }) => {
  const code = '/review "演示 <文件>"  ';
  await mount(page, { source: '```text title="not copied"\n' + code + '\n```\n\n[文件](<C:/fixture/a b.ts:12> "作者标题")\n\n[会话](#awu-session=target&node=local "Session 标题")' });
  await page.getByRole('button', { name: '复制代码' }).click();
  expect(await page.evaluate(() => (window as any).mdFixture.copied)).toBe(code);
  expect(await page.locator('pre.md-pre').evaluate(pre => {
    const code = pre.querySelector('code')!.getBoundingClientRect();
    const button = pre.querySelector('.code-copy-btn')!.getBoundingClientRect();
    return button.top >= code.bottom;
  })).toBe(true);
  await page.getByRole('button', { name: /填入输入框/ }).click();
  expect(await page.evaluate(() => (window as any).mdFixture.draft)).toBe(code.trim());
  const file = page.getByRole('link', { name: '文件', exact: true });
  await expect(file).toHaveAttribute('title', '作者标题');
  await file.click();
  expect(await page.evaluate(() => (window as any).mdFixture.focused)).toEqual([['a b.ts', 12, undefined]]);
  await page.getByRole('link', { name: '会话', exact: true }).click();
  expect(await page.evaluate(() => (window as any).mdFixture.sessions)).toEqual([{ node: 'local', session: 'target' }]);
  await expect(page.locator('.code-copy-btn')).toHaveCount(1);
  await expect(page.locator('.command-draft-btn')).toHaveCount(1);
});

test('streaming prefixes converge, actions remain unique and tool blocks stay ordered', async ({ page }) => {
  const source = table + '\n\n```text\n/review demo\n```';
  await mount(page, { source: 'start' });
  for (const length of [8, 28, 65, source.length - 2, source.length]) {
    await page.evaluate(content => (window as any).mdFixture.update({ content, streaming: true }), source.slice(0, length));
    await expect(page.locator('.command-draft-btn')).toHaveCount(0);
  }
  await page.evaluate(() => (window as any).mdFixture.update({ streaming: false }));
  await expect(page.locator('.command-draft-btn')).toHaveCount(1);
  const final = await page.locator('.md-content').innerHTML();
  await page.evaluate(source => (window as any).mdFixture.update({ id: 'history', content: source }), source);
  await expect(page.locator('.command-draft-btn')).toHaveCount(1);
  expect(await page.locator('.md-content').innerHTML()).toBe(final);
  await page.evaluate(() => (window as any).mdFixture.update({ content: 'unused total', thinking: 'internal thought',
    toolCalls: [{ id: 'tool1', name: 'Read', input: 'fixture', output: 'fixture output', status: 'done' }],
    contentBlocks: [{ type: 'thinking' }, { type: 'text', text: 'before table' }, { type: 'tool', toolIndex: 0 }, { type: 'text', text: 'after table' }],
  }));
  await expect(page.locator('.msg-content')).toHaveCount(2);
  await expect(page.locator('.msg-content').first()).toHaveText('before table');
  await expect(page.locator('.msg-content').last()).toHaveText('after table');
  await expect(page.locator('.message-bubble-wrapper')).not.toContainText('unused total');
  const text = await page.locator('.message-bubble-wrapper').innerText();
  expect(text.indexOf('before table')).toBeLessThan(text.indexOf('Read'));
  expect(text.indexOf('Read')).toBeLessThan(text.indexOf('after table'));
});

test('Codex workbook citations render in paragraphs and open only files in the current workspace', async ({ page }, info) => {
  const output = ':codex-file-citation{path="C:/fixture/outputs/项目验收金额确认单-A版.xlsx" artifact_kind="workbook" purpose="output"}';
  const source = ':codex-file-citation{path="C:/fixture/资料/B-1表-汇总人月价格.xlsx" artifact_kind="workbook" purpose="source" sheet="1" range="A9:G9"}';
  const otherSession = ':codex-file-citation{path="C:/other-session/outputs/人员 明细.xlsx" artifact_kind="workbook" purpose="source" sheet="1" range="A4:X288"}';
  const body = '确认单已生成。\n\n' + output + '\n\n汇总金额已复核。' + source + otherSession;
  await mount(page, { source: body, width: 360 });
  const citations = page.locator('.msg-content .md-file-citation');
  await expect(citations).toHaveCount(3);
  await expect(citations.nth(0)).toContainText('项目验收金额确认单-A版.xlsx');
  await expect(citations.nth(1)).toContainText('B-1表-汇总人月价格.xlsx');
  await expect(citations.nth(1)).toContainText('A9:G9');
  await expect(citations.nth(2)).toContainText('人员 明细.xlsx');
  await expect(citations.nth(2)).toContainText('A4:X288');
  await expect(page.locator('.msg-content p').last()).toContainText('汇总金额已复核。');
  await expect(page.locator('.msg-content')).not.toContainText(':codex-file-citation');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.locator('.msg-content').screenshot({ path: info.outputPath('codex-workbook-citations.png') });
  const focused = () => page.evaluate(() => (window as any).mdFixture.focused);
  expect(await focused()).toEqual([]);
  await citations.nth(0).click();
  await citations.nth(1).focus();
  await page.keyboard.press('Enter');
  const requests = await focused();
  expect(requests.map((args: unknown[]) => args[0])).toEqual(['outputs/项目验收金额确认单-A版.xlsx', '资料/B-1表-汇总人月价格.xlsx']);
  expect(requests[1][3]).toMatchObject({ sheet: '1', range: 'A9:G9' });
  await citations.nth(2).click();
  await expect(page.getByRole('status')).toContainText('C:/other-session/outputs/人员 明细.xlsx');
  expect(await focused()).toEqual(requests);
});

test('a streamed Codex citation renders once and reopens identically from a historical content block', async ({ page }) => {
  const directive = ':codex-file-citation{path="C:/fixture/产物.xlsx" purpose="output"}';
  const partial = directive.slice(0, -1);
  await mount(page, { source: '正在生成' });
  const update = (patch: object) => page.evaluate(value => (window as any).mdFixture.update(value), patch);
  await update({ streaming: true, content: partial });
  await expect(page.locator('.msg-content')).toContainText(partial);
  await expect(page.locator('.md-file-citation')).toHaveCount(0);
  await update({ streaming: false, content: directive });
  await expect(page.locator('.md-file-citation')).toHaveCount(1);
  const label = await page.locator('.md-file-citation').innerText();
  await update({ id: 'history-with-citations', content: '', contentBlocks: [
    { type: 'text', text: directive }, { type: 'text', text: '`' + directive + '`' },
  ] });
  await expect(page.locator('.md-file-citation')).toHaveCount(1);
  await expect(page.locator('.md-file-citation')).toHaveText(label, { useInnerText: true });
  await expect(page.locator('.msg-content code')).toHaveText(directive);
});

test('shared Markdown and offline HTML show file references without links to the local disk', async ({ page }) => {
  const source = '审阅结果。:codex-file-citation{path="/project/审阅报告.pdf" purpose="source"}';
  await mount(page, { surface: 'shared', source });
  const citation = page.locator('.md-file-citation');
  await expect(citation).toContainText('审阅报告.pdf');
  await expect(page.locator('.md-content a, .md-content [role="button"]')).toHaveCount(0);
  const html = await page.evaluate(source => (window as any).mdFixture.export(source), source);
  await page.setContent(html);
  await expect(citation).toContainText('审阅报告.pdf');
  await expect(page.locator('.md-content a, .md-content [role="button"]')).toHaveCount(0);
});

test('plain assistant messages format citations while preserving literal user text', async ({ page }) => {
  const citation = ':codex-file-citation{path="/project/说明.pdf" purpose="source"}';
  const source = '**说明** ' + citation + '\n示例 `' + citation + '`';
  await mount(page, { source, renderMarkdown: false });
  const bubble = page.locator('.message-bubble-wrapper');
  await expect(bubble).toContainText('**说明** 【来源 · 说明.pdf】');
  await expect(bubble).toContainText('示例 `' + citation + '`');
  await expect(bubble.locator('.md-file-citation')).toHaveCount(0);
  await page.evaluate(() => (window as any).mdFixture.update({ role: 'user' }));
  await expect(bubble).toContainText('**说明** ' + citation);
});

test('generated image loads by RPC, retains metadata and opens the image viewer', async ({ page }) => {
  await mount(page, { source: '![测试图片](http://127.0.0.1:9999/api/skill-images/fixture.png "图片说明")' });
  const img = page.getByAltText('测试图片');
  await expect(img).toBeVisible();
  await expect(img).toHaveAttribute('title', '图片说明');
  await expect(img).toHaveAttribute('src', /^data:image\/png;base64,/);
  expect(await page.evaluate(() => (window as any).mdFixture.images)).toEqual(['fixture.png']);
  await img.click();
  await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('workspace image path is read through the executor instead of the page origin', async ({ page }) => {
  await mount(page, { source: '![本地截图](.qa/chat-header/toolbar-1366.png)' });
  const img = page.getByAltText('本地截图');
  await expect(img).toBeVisible();
  await expect(img).toHaveAttribute('src', /^data:image\/png;base64,/);
  expect(await page.evaluate(() => (window as any).mdFixture.fileReads)).toEqual([
    ['stat', 'C:/fixture', '.qa/chat-header/toolbar-1366.png', 'fixture-node'],
    ['read', 'C:/fixture', '.qa/chat-header/toolbar-1366.png', 'fixture-node'],
  ]);
});

test('paths outside the workspace are never read', async ({ page }) => {
  await mount(page, { source: '![越界图片](../../secret.png)' });
  await expect(page.locator('.md-image-error').first()).toBeVisible();
  expect(await page.evaluate(() => (window as any).mdFixture.fileReads)).toEqual([]);
});

test('workspace images and diagrams survive per-message preview toggles with Markdown disabled globally', async ({ page }) => {
  const source = '![本地截图](.qa/chat-header/toolbar-1366.png)\n\n' + mermaidFence('flowchart LR\nA[输入] --> B[输出]');
  await mount(page, { source, renderMarkdown: false });
  expect(await page.evaluate(() => (window as any).mdFixture.fileReads)).toEqual([]);
  const mode = displayMode(page);
  for (let pass = 0; pass < 2; pass++) {
    await mode.getByRole('button', { name: '预览', exact: true }).click();
    await expect(page.getByAltText('本地截图')).toBeVisible();
    await expect(page.getByAltText('本地截图')).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expectDesignDiagram(page, 'Mermaid 图表', ['输入', '输出']);
    await mode.getByRole('button', { name: '原文', exact: true }).click();
    await expect(page.locator('pre.message-source')).toHaveText(source);
    await expect(page.getByAltText('本地截图')).toHaveCount(0);
  }
  expect(await page.evaluate(() => (window as any).mdFixture.fileReads)).toEqual([
    ['stat', 'C:/fixture', '.qa/chat-header/toolbar-1366.png', 'fixture-node'],
    ['read', 'C:/fixture', '.qa/chat-header/toolbar-1366.png', 'fixture-node'],
  ]);
});

test('Mermaid flowchart previews by default and the bubble copies the exact Markdown source', async ({ page }, info) => {
  const source = '## 航段处理\n\n' + mermaidFence(flightDiagram) + '\n\n完成后发布。';
  await mount(page, { source, width: 390 });
  const mode = displayMode(page);
  const diagram = diagramImages(page);
  await expect(mode.getByRole('button', { name: '预览', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(diagram).toBeVisible({ timeout: 15_000 });
  await diagram.evaluate((img: HTMLImageElement) => img.decode());
  expect(await diagram.evaluate((img: HTMLImageElement) => img.naturalWidth > 0 && img.naturalHeight > 0)).toBe(true);
  const labels = await diagram.evaluate(async (img: HTMLImageElement) => {
    if (!/^(blob:|data:image\/svg\+xml)/.test(img.src)) throw Error('Expected an in-memory SVG image');
    const svg = new DOMParser().parseFromString(await (await fetch(img.src)).text(), 'image/svg+xml');
    return svg.documentElement.textContent;
  });
  for (const label of ['是否匹配旧航段', '新增航段', '未变化', '取消集合中剩余的旧航段', '停止收尾和发布']) expect(labels).toContain(label);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.setViewportSize({ width: 1200, height: 920 });
  await page.locator('.message-bubble-wrapper').screenshot({ path: info.outputPath('mermaid-flight-flow.png') });
  await page.setViewportSize({ width: 390, height: 920 });
  const enlarge = page.getByRole('button', { name: '放大 Mermaid 图表' });
  await enlarge.focus();
  await enlarge.press('Enter');
  await expect(page.getByRole('dialog', { name: '图片预览' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(enlarge).toBeFocused();
  await mode.getByRole('button', { name: '原文', exact: true }).click();
  expect(await page.locator('pre.message-source').textContent()).toBe(source);
  await expect(diagram).toHaveCount(0);
  await mode.getByRole('button', { name: '复制原文', exact: true }).click();
  expect(await page.evaluate(() => (window as any).mdFixture.copied)).toBe(source);
  await mode.getByRole('button', { name: '预览', exact: true }).click();
  await expect(diagram).toBeVisible();
  await expect(page.getByRole('heading', { name: '航段处理' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).mdFixture.message.content)).toBe(source);
});

test('multiple Mermaid diagrams keep their positions around tool activity in old messages', async ({ page }) => {
  const first = mermaidFence('flowchart LR\nA[输入] --> B[输出]');
  const second = mermaidFence('sequenceDiagram\nAlice->>Bob: 接收结果');
  const last = second + '\n\n```js\nconst value = 7;\n```';
  await mount(page, { source: '开始' });
  await page.evaluate(({ first, last }) => (window as any).mdFixture.update({
    id: 'saved-mermaid-history', content: first + '\n\n' + last,
    toolCalls: [{ id: 'read-1', name: 'Read', status: 'done', output: '读取完成' }],
    contentBlocks: [{ type: 'text', text: first }, { type: 'tool', toolIndex: 0 }, { type: 'text', text: last }],
  }), { first, last });
  const diagrams = diagramImages(page);
  await expect(diagrams).toHaveCount(2, { timeout: 15_000 });
  const read = page.locator('[data-tool-activity]');
  await expect(read).toContainText('Read');
  await expect(page.locator('pre.md-pre > code:visible')).toHaveText('const value = 7;');
  const ordered = () => read.evaluate(tool => {
    const textBlocks = tool.closest('.message-bubble-wrapper')!.querySelectorAll('img[alt="Mermaid 图表"], pre.message-source');
    return textBlocks.length === 2 && !!(textBlocks[0].compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING)
      && !!(tool.compareDocumentPosition(textBlocks[1]) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(await ordered()).toBe(true);
  await displayMode(page).getByRole('button', { name: '原文', exact: true }).click();
  expect(await page.locator('pre.message-source').allTextContents()).toEqual([first, last]);
  expect(await ordered()).toBe(true);
  await displayMode(page).getByRole('button', { name: '复制原文' }).click();
  expect(await page.evaluate(() => (window as any).mdFixture.copied)).toBe(first + '\n\n' + last);
  await page.evaluate(() => (window as any).mdFixture.update({ id: 'a-different-history-message', content: '**另一条消息**', contentBlocks: undefined, toolCalls: undefined }));
  await expect(page.locator('.msg-content strong')).toHaveText('另一条消息');
});

const mermaidDesigns = [
  { kind: 'class', source: 'classDiagram\nclass Invoice {\n  +approve()\n}\nInvoice --> Ledger : posts', labels: ['Invoice', 'approve', 'Ledger', 'posts'] },
  { kind: 'entity relationship', source: 'erDiagram\n  CUSTOMER ||--o{ INVOICE : receives\n  INVOICE {\n    int invoice_id PK\n  }', labels: ['CUSTOMER', 'INVOICE', 'invoice_id', 'receives'] },
  { kind: 'state', source: 'stateDiagram-v2\n  [*] --> Draft\n  Draft --> Approved : confirm\n  Approved --> [*]', labels: ['Draft', 'Approved', 'confirm'] },
  { kind: 'C4 context', source: 'C4Context\n  Person(customer, "Customer")\n  System(orders, "Order System")\n  Rel(customer, orders, "Places orders")', labels: ['Customer', 'Order System', 'Places orders'] },
  { kind: 'architecture', source: 'architecture-beta\n  group api(cloud)[应用环境]\n  service db(database)[订单库] in api\n  service app(server)[订单服务] in api\n  app:R -- L:db', labels: ['应用环境', '订单库', '订单服务'] },
  { kind: 'mind map', source: 'mindmap\n  root((Design))\n    Review\n    Ship', labels: ['Design', 'Review', 'Ship'] },
  { kind: 'Gantt', source: 'gantt\n  title Delivery\n  dateFormat YYYY-MM-DD\n  section Beta\n  Prototype :p1, 2025-01-01, 2d\n  Review :after p1, 1d', labels: ['Delivery', 'Prototype', 'Review'] },
];

for (const { kind, source, labels } of mermaidDesigns) {
  test(`Mermaid design diagram renders ${kind} labels inside the chat image`, async ({ page }) => {
    await mount(page, { source: mermaidFence(source) });
    await expectDesignDiagram(page, 'Mermaid 图表', labels);
  });
}

const dotDesign = 'digraph Components { client [label="前端"]; service [label="服务"]; client -> service [label="查询"]; }';
const umlDesign = '@startuml\nparticipant Client\nparticipant Ledger\nClient -> Ledger : 确认订单\nLedger --> Client : 完成\n@enduml';
const svgDesign = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 60"><rect x="1" y="1" width="218" height="58" fill="#fff"/><text x="12" y="30" fill="#111">订单概览</text></svg>';
const otherDesigns = [
  { kind: 'Graphviz', fences: ['dot', 'graphviz', ''], code: dotDesign, labels: ['前端', '服务', '查询'] },
  { kind: 'PlantUML', fences: ['plantuml', 'puml', ''], code: umlDesign, labels: ['Client', 'Ledger', '确认订单', '完成'] },
  { kind: 'SVG', fences: ['svg'], code: svgDesign, labels: ['订单概览'] },
  { kind: 'Mermaid', fences: ['mmd'], code: 'sequenceDiagram\nClient->>Store: 更新记录', labels: ['Client', 'Store', '更新记录'] },
];

for (const { kind, fences, code, labels } of otherDesigns) {
  for (const fence of fences) {
    test(`inline design diagram renders ${kind} with ${fence || 'an unlabelled fence'} and preserves the original`, async ({ page }) => {
      const source = '```' + fence + '\n' + code + '\n```';
      await mount(page, { source });
      await expectDesignDiagram(page, kind + ' 图表', labels);
      await displayMode(page).getByRole('button', { name: '原文', exact: true }).click();
      expect(await page.locator('pre.message-source').textContent()).toBe(source);
      await expect(page.getByRole('img', { name: kind + ' 图表', exact: true })).toHaveCount(0);
    });
  }
}

test('static SVG preserves its paper, aspect ratio and original when shown alongside rejected diagrams', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).hostname === 'diagram-image.invalid') requests.push(request.url());
  });
  const sources = [
    '<svg width="160" viewBox="0 0 80 20"><text x="4" y="12">流程</text></svg>',
    '<svg viewBox="0 0 30 20"><style>svg { background: navy }</style></svg>',
    '<svg><image href="https://diagram-image.invalid/missing.png"/></svg>',
    '<svg><rect></svg>',
  ];
  await mount(page, { source: sources.map(svg => '```svg\n' + svg + '\n```').join('\n\n') });
  const images = page.getByRole('img', { name: 'SVG 图表', exact: true });
  await expect(images).toHaveCount(2);
  const pixels = await images.evaluateAll(async elements => Promise.all(elements.map(async element => {
    const image = element as HTMLImageElement;
    await image.decode();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return [image.naturalWidth, image.naturalHeight, ...context.getImageData(0, 0, 1, 1).data];
  })));
  expect(pixels).toEqual([[160, 40, 255, 255, 255, 255], [30, 20, 0, 0, 128, 255]]);
  await expect(page.locator('.md-diagram-error')).toHaveCount(2);
  await expect(page.locator('pre > code:visible')).toHaveText(sources.slice(2));
  expect(requests).toEqual([]);
});

test('PlantUML class design diagram includes members and the labelled relation', async ({ page }) => {
  const source = ['```plantuml', '@startuml', 'class Invoice {', '  +approve()', '}', 'class Ledger', 'Invoice --> Ledger : 记账', '@enduml', '```'].join('\n');
  await mount(page, { source });
  await expectDesignDiagram(page, 'PlantUML 图表', ['Invoice', 'approve()', 'Ledger', '记账']);
});

test('component and sequence design diagrams can share one assistant bubble', async ({ page }, info) => {
  const source = [
    '## 订单服务设计', '### 组件关系',
    '```dot\ndigraph Orders { rankdir=LR; node [shape=box]; A [label="客户端"]; B [label="订单服务"]; C [label="账本"]; A -> B [label="提交"]; B -> C [label="记账"]; }\n```',
    '### 下单时序', '```plantuml\n' + umlDesign + '\n```',
  ].join('\n\n');
  await mount(page, { source, theme: 'light' });
  await expectDesignDiagram(page, 'Graphviz 图表', ['客户端', '订单服务', '账本']);
  await page.getByRole('heading', { name: '下单时序' }).scrollIntoViewIfNeeded();
  await expectDesignDiagram(page, 'PlantUML 图表', ['Client', 'Ledger', '确认订单', '完成']);
  await page.locator('.message-bubble-wrapper').screenshot({ path: info.outputPath('design-diagrams.png') });
  await displayMode(page).getByRole('button', { name: '原文', exact: true }).click();
  expect(await page.locator('pre.message-source').textContent()).toBe(source);
});

test('ordinary code containing diagram syntax stays code and an invalid design diagram keeps its source', async ({ page }) => {
  const code = 'digraph Inventory { store -> stock }';
  const broken = 'digraph Inventory { store -> }';
  const brokenUml = '@startuml\nparticipant One\n???? clearly invalid syntax ????\n@enduml';
  const source = ['```text\n' + code + '\n```', '```dot\n' + broken + '\n```', '```puml\n' + brokenUml + '\n```', mermaidFence('flowchart LR\nA[Receive] --> B[Confirm]')].join('\n\n');
  await mount(page, { source });
  await expect(page.locator('.md-diagram-error')).toHaveCount(2, { timeout: 15_000 });
  await expectDesignDiagram(page, 'Mermaid 图表', ['Receive', 'Confirm']);
  await expect(page.locator('pre.md-pre > code:visible')).toHaveText([code, broken, brokenUml]);
  await expect(page.getByRole('img', { name: 'Graphviz 图表', exact: true })).toHaveCount(0);
});

test('streaming a Mermaid fence preserves its source and malformed diagrams leave adjacent content usable', async ({ page }) => {
  await mount(page, { source: '正在生成' });
  const update = (content: string, streaming: boolean) => page.evaluate(patch => (window as any).mdFixture.update(patch), { content, streaming });
  const graph = 'flowchart LR\nA[开始] --> B[完成]';
  await update('```mermaid\n' + graph, true);
  await expect(page.locator('pre code')).toHaveText(graph);
  await expect(diagramImages(page)).toHaveCount(0);
  const broken = 'flowchart TD\nA[未闭合';
  await update(mermaidFence(graph) + '\n\n' + mermaidFence(broken) + '\n\n**后续正文**', false);
  await expect(diagramImages(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('.md-diagram-error')).toBeVisible();
  await expect(page.locator('pre code:visible')).toHaveText(broken);
  await expect(page.locator('.msg-content strong')).toHaveText('后续正文');
});

test('a local Mermaid preview does not request remote images embedded in labels', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).hostname === 'diagram-image.invalid') requested.push(request.url());
  });
  const source = mermaidFence('flowchart LR\nA["<img src=\'https://diagram-image.invalid/fixture.png\'>"] --> B[流程结束]');
  await mount(page, { source });
  await expect(page.locator('img[alt="Mermaid 图表"], .md-diagram-error')).toHaveCount(1, { timeout: 15_000 });
  expect(requested).toEqual([]);
});

test('an individual Mermaid bubble can preview when Markdown is disabled globally and user text stays literal', async ({ page }) => {
  const source = mermaidFence('flowchart LR\nA --> B');
  await mount(page, { source, renderMarkdown: false });
  await expect(diagramImages(page)).toHaveCount(0);
  await expect(page.locator('.message-bubble-wrapper')).toContainText(source);
  await displayMode(page).getByRole('button', { name: '预览', exact: true }).click();
  await expect(diagramImages(page)).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => (window as any).mdFixture.update({ role: 'user' }));
  await expect(displayMode(page)).toHaveCount(0);
  await expect(diagramImages(page)).toHaveCount(0);
  await expect(page.locator('.message-bubble-wrapper')).toContainText(source);
});

for (const ordered of [true, false]) {
  test(`ordinary screenshots stay lazy and deliverable images survive ${ordered ? 'ordered' : 'legacy'} grouping`, async ({ page }) => {
    await mount(page);
    await page.evaluate(ordered => {
      const f = (window as any).mdFixture;
      const shot = 'cua-' + 'b'.repeat(64) + '.png';
      f.update({ content: '', streaming: false, toolCalls: [
        { id: 'deliver', name: 'PowerShell', status: 'done', output: '![成果](/api/skill-images/final.png)' },
        { id: 'shot', name: 'PowerShell', status: 'done', images: [{ src: '/api/skill-images/' + shot, alt: '按需截图' }] },
        { id: 'copy', name: 'PowerShell', status: 'done', output: '![重复成果](/api/skill-images/final.png)' },
      ], contentBlocks: ordered ? [0, 1, 2].map(toolIndex => ({ type: 'tool', toolIndex })) : undefined });
    }, ordered);
    await expect(page.getByRole('img', { name: '成果', exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: '重复成果' })).toHaveCount(0);
    const group = page.locator('[data-tool-activity]');
    await group.getByRole('button').click();
    expect(await page.evaluate(() => (window as any).mdFixture.images)).toEqual(['final.png']);
    await group.getByRole('button').nth(2).click();
    await expect(group.getByRole('img', { name: '按需截图' })).toBeVisible();
    await group.getByRole('button').first().click();
    await expect(group.locator('img')).toHaveCount(0);
    await group.getByRole('button').first().click();
    await expect(group.locator('img')).toHaveCount(0);
  });

  test(`tool screenshots and child activity share the executor in ${ordered ? 'ordered' : 'legacy'} messages`, async ({ page }) => {
    await mount(page);
    await page.evaluate(async ({ ordered, image }) => {
      const { api } = await import('/src/api.ts');
      const filename = 'cua-' + 'a'.repeat(64) + '.png';
      api.getSkillImage = async (name, node) => ({ ok: name === filename && node === 'fixture-node', mime: 'image/png', base64: image });
      api.codexChildPanel = async (_session, node, _message, turn, child) => ({ status: 'ok', task: [node, turn, child].join('/') });
      (window as any).mdFixture.update({
        toolCalls: [
          { id: 'task', name: 'Task', status: 'done' },
          { id: 'shot', parentToolUseId: 'task', name: 'cua_run_code', status: 'done',
            images: [{ src: '/api/skill-images/' + filename, alt: '工具截图' }] },
          { id: 'codex-agent:turn:child', name: '子代理活动', status: 'completed', subagent: { codexRole: 'agent', taskId: 'child' } },
        ],
        contentBlocks: ordered ? [{ type: 'tool', toolIndex: 0 }, { type: 'tool', toolIndex: 2 }] : undefined,
      });
    }, { ordered, image });
    await page.getByRole('img', { name: '工具截图' }).click();
    await expect(page.getByRole('dialog', { name: '图片预览' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /查看活动/ }).click();
    await expect(page.getByRole('dialog', { name: '本轮子代理' })).toContainText('fixture-node/turn/child');
  });
}

test('standalone export retains grid, alignment, scrolling and themes offline', async ({ page }, info) => {
  await mount(page, { width: 360 });
  const html = await page.evaluate(source => (window as any).mdFixture.export(source), syntax + '\n\n' + wide);
  await page.setContent(html);
  expect((await tableStyles(page)).slice(0, 3).map(cell => cell.align)).toEqual(['left', 'center', 'right']);
  expect((await tableStyles(page))[0].border).toBeGreaterThan(0);
  const last = page.locator('.md-table-wrap').last();
  expect(await last.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await last.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  expect(await last.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  const before = await page.locator('html').getAttribute('data-awu-theme');
  await page.locator('#awu-theme-toggle').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-awu-theme', before!);
  if (await page.locator('html').getAttribute('data-awu-toc') === 'open') await page.locator('#awu-toc-toggle').click();
  await expect(page.locator('.awu-reader-toc')).toHaveCSS('opacity', '0');
  await last.evaluate(el => { el.scrollLeft = 0; });
  // 兼容历史调用者提供的裸 table，不仅验证新 wrapper。
  await page.locator('.md-content').evaluate(el => {
    const legacy = document.createElement('table');
    legacy.innerHTML = '<tr><td align="center">legacy</td></tr>';
    legacy.dataset.legacy = 'true'; el.appendChild(legacy);
  });
  await expect(page.locator('[data-legacy] td')).toHaveCSS('text-align', 'center');
  await expect(page.locator('[data-legacy] td')).toHaveCSS('border-top-width', '1px');
  await page.screenshot({ path: info.outputPath('markdown-export.png'), fullPage: true, animations: 'disabled' });
});

test('shared styles do not restyle non-Markdown code previews', async ({ page }) => {
  await mount(page, { surface: 'shared' });
  const result = await page.evaluate(() => {
    const pre = document.createElement('pre');
    pre.innerHTML = '<code class="hljs"><span class="hljs-keyword">const</span> value = 1;</code>';
    document.querySelector('.app-root')!.appendChild(pre);
    const measure = () => [pre, pre.firstElementChild!, pre.querySelector('span')!].map(el => {
      const css = getComputedStyle(el); return [css.fontSize, css.padding, css.color, css.backgroundColor, css.overflowX];
    });
    const before = measure();
    (document.querySelector('style[data-awu-markdown-styles]') as HTMLStyleElement).sheet!.disabled = true;
    return { before, after: measure() };
  });
  expect(result.after).toEqual(result.before);
});
