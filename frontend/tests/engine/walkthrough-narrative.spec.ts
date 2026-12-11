import { expect, test } from '@playwright/test';

test('unchanged frozen sources support a baseline narrative from the current chat and preserve its evidence on reopen', async ({ page }) => {
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><main></main>
      <button id="open">打开报告</button><textarea aria-label="普通对话草稿"></textarea>
      <button id="send">模拟发送问题</button><button id="reply">模拟本轮答复</button><button id="clear">清空对话上下文</button>
      <output aria-label="已发送消息数">0</output>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { CodeWalkthroughDialog } = await import('/src/components/CodeWalkthroughDialog.tsx');
    const { registerWalkthroughComposer } = await import('/src/utils/walkthroughQuestion.ts');
    const { api } = await import('/src/api.ts');
    const target = { sessionId: 'narrative-session', execKey: 'fixture-node', workingDir: '/fixture/narrative' };
    const base = 'a'.repeat(40);
    const source = { path: 'src/main/java/ReleaseJob.java', text: [
      'package releases;', 'class ReleaseJob {', '  private RecordStore store;', '  boolean execute() {',
      '    return store.ready();', '  }', '}', 'class RecordStore {', '  boolean ready() { return true; }', '}',
    ].join('\n') };
    const reads: string[] = [];
    (window as any).narrativeReads = reads;
    api.workspaceDocuments = async () => ({
      walkthroughSources: async (ref: string) => {
        reads.push(ref);
        return { version: ref === 'WORKTREE' ? 'b'.repeat(64) : ref, kind: ref === 'WORKTREE' ? 'worktree' : 'commit',
          files: [source], complete: true, warnings: [] };
      },
    });
    const box = document.querySelector('textarea')!, count = document.querySelector('output')!;
    let messages: { id: string; role: 'user' | 'assistant'; content: string }[] = [];
    registerWalkthroughComposer({ ...target, messages: () => messages, append: (prompt: string) => {
      box.value = prompt; return { ok: true };
    } });
    let question = '', replies = 0;
    document.getElementById('send')!.onclick = () => {
      question = box.value; box.value = '';
      messages = [{ id: 'question', role: 'user', content: question }]; count.value = '1';
    };
    document.getElementById('reply')!.onclick = () => {
      const packet = JSON.parse(question.slice(question.lastIndexOf('\n') + 1));
      const proof = packet.evidence.find((row: {base?: { lines: string[] }}) =>
        row.base?.lines.some(line => line.includes('return store.ready();')));
      const value = { review: ++replies === 1 ? 'another-report' : packet.review,
        baseline: { task: { text: '发布任务读取记录的就绪状态。', refs: [proof.ref] },
          entry: null, subject: null, decision: null, outcome: null, boundary: null },
        core: null, steps: [], branches: [], limits: [] };
      messages = [...messages, { id: 'answer-' + replies, role: 'assistant', content: JSON.stringify(value) }];
    };
    document.getElementById('clear')!.onclick = () => { messages = []; };
    const renderer = createRoot(document.querySelector('main')!);
    document.getElementById('open')!.onclick = () => renderer.render(React.createElement(CodeWalkthroughDialog, {
      ...target, commits: [{ hash: base, shortHash: base.slice(0, 10), message: '相同业务源码的基准' }],
      hasMore: false, loadingCommits: false, logError: '', onRefresh: () => {}, onLoadMore: () => {},
      onClose: () => renderer.render(null),
    }));
  });
  const open = page.getByRole('button', { name: '打开报告' }), close = page.getByRole('button', { name: '关闭代码走查' });
  const narrative = page.getByRole('region', { name: '模型业务归纳' });
  const adopt = narrative.getByRole('button', { name: '采用到这份报告' });
  await open.click();
  await page.getByRole('button', { name: '分析所选版本' }).click();
  await expect(page.getByRole('region', { name: '主干调用路径' })).toContainText('ReleaseJob.execute');
  await narrative.getByRole('button', { name: '用当前对话模型梳理业务' }).click();
  await close.click();
  await expect(page.getByLabel('普通对话草稿')).toHaveValue(/\[AWU-WALK [a-f0-9]{32}\]/);
  await expect(page.getByLabel('已发送消息数')).toHaveText('0');

  await page.getByRole('button', { name: '模拟发送问题' }).click();
  await page.getByRole('button', { name: '模拟本轮答复' }).click();
  await open.click();
  await expect(narrative).toContainText('回复属于另一份走查材料');
  await expect(adopt).toHaveCount(0);
  await close.click();
  await page.getByRole('button', { name: '模拟本轮答复' }).click();
  await open.click();
  await expect(narrative).toContainText('发布任务读取记录的就绪状态。');
  await expect(narrative).toContainText('待确认');
  await adopt.click();
  await expect(narrative).toContainText('已采用的业务归纳');
  await close.click();

  await page.getByRole('button', { name: '清空对话上下文' }).click();
  await open.click();
  await expect(narrative).toContainText('已采用的业务归纳');
  await expect(narrative).toContainText('发布任务读取记录的就绪状态。');
  await narrative.getByRole('button', { name: /查看冻结证据 E\d+/ }).first().click();
  await expect(narrative).toContainText('基准 · src/main/java/ReleaseJob.java');
  await expect(narrative.locator('pre').first()).toContainText('5     return store.ready();');
  expect(await page.evaluate(() => (window as any).narrativeReads)).toEqual(['a'.repeat(40), 'WORKTREE']);

  const history = page.getByLabel('历史走查');
  const pair = await history.inputValue();
  await page.getByLabel('目标版本').selectOption('BASE_ONLY');
  await page.getByRole('button', { name: '分析基准版本' }).click();
  const mainline = page.getByRole('region', { name: '主干调用路径' });
  await expect(mainline).toContainText('ReleaseJob.execute');
  await expect(mainline.getByRole('button', { name: '本次改动影响哪条路径' })).toHaveCount(0);
  await close.click();
  await open.click();
  await expect(mainline).toContainText('ReleaseJob.execute');
  await expect(mainline.getByRole('button', { name: '本次改动影响哪条路径' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).narrativeReads)).toEqual(['a'.repeat(40), 'WORKTREE', 'a'.repeat(40)]);
  await history.selectOption(pair);
  await page.getByRole('button', { name: '查看已保存的基准走查' }).click();
  await expect(mainline.getByRole('button', { name: '本次改动影响哪条路径' })).toHaveCount(0);
  await page.getByRole('button', { name: '返回版本对比' }).click();
  await expect(narrative).toContainText('已采用的业务归纳');
  expect(await page.evaluate(() => (window as any).narrativeReads)).toHaveLength(3);
});
