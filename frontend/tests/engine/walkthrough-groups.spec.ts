import { test, expect } from '@playwright/test';

test('group editor can merge a step then split and rename it without losing either source member', async ({ page }) => {
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><meta charset="utf-8"><main></main><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>' });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const { React, createRoot } = await import('/tests/engine/react-harness.ts');
    const { WalkthroughGroupEditor } = await import('/src/components/WalkthroughGroupEditor.tsx');
    const { applyWalkFlowGroups } = await import('/src/utils/walkFlowGroups.ts');
    const groups = [{ id: 'read', label: '读取', memberIds: ['r'] }, { id: 'write', label: '写入', memberIds: ['w'] }];
    const members = new Map([['r', { id: 'r', label: '读取', origin: 'A.java:4' }], ['w', { id: 'w', label: '写入', origin: 'B.java:7' }]]);
    const renderer = createRoot(document.querySelector('main')!);
    function View() {
      const [grouping, setGroups] = React.useState(() => applyWalkFlowGroups({ members }, groups));
      return React.createElement(WalkthroughGroupEditor, { grouping, ready: true, error: '', save: async (draft: typeof groups) => {
        const next = applyWalkFlowGroups(grouping, draft);
        (window as any).result = next.groups; setGroups(next);
      } });
    }
    renderer.render(React.createElement(View));
  });
  const edit = page.getByRole('button', { name: '调整模块', exact: true });
  await edit.click();
  await page.getByRole('button', { name: '全选此模块' }).click();
  await page.getByLabel('合并到').selectOption('write');
  await page.getByRole('button', { name: '移动所选步骤' }).click();
  await expect(page.getByLabel('选择模块').locator('option')).toHaveCount(1);
  await page.getByLabel('选择步骤 A.java:4').check();
  await page.getByLabel('新模块名称').fill('准备输入');
  await page.getByRole('button', { name: '拆成新模块' }).click();
  await page.getByLabel('模块名称', { exact: true }).fill('读取输入');
  expect(await page.evaluate(() => (window as any).result)).toBeUndefined();
  await page.getByRole('button', { name: '保存分组' }).click();
  await expect(edit).toBeFocused();
  const result = await page.evaluate(() => (window as any).result);
  expect(result.map((g: { label: string }) => g.label)).toEqual(['写入', '读取输入']);
  expect(result.map((g: { memberIds: string[] }) => g.memberIds)).toEqual([['w'], ['r']]);
});

test('group revisions survive reopen, isolate version pairs, reject concurrent updates, and expire with history', async ({ page }) => {
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' });
    return route.continue();
  });
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { readWalkGroups, savedWalks, saveWalk, writeWalkGroups } = await import('/src/utils/walkthroughStore.ts');
    const signal = new AbortController().signal;
    const v = (n: number) => ({ kind: 'commit', version: n.toString(16).padStart(40, '0'), files: [],
      analysis: { methods: [], calls: [], warnings: [] }, complete: true, warnings: [] });
    const pair = (n: number, dir = '') => ({ base: v(0), head: v(n), scopePath: dir });
    const group = (label: string) => [{ id: 'reviewer', label, memberIds: ['one', 'two'] }];
    const scope = 'flow-test', id = await saveWalk(scope, pair(1), 'r1', signal);
    await writeWalkGroups(scope, id, group('归档'), 0, signal);
    const updated = await Promise.allSettled(['校验', '发布'].map(name => writeWalkGroups(scope, id, group(name), 1, signal)));
    await saveWalk(scope, pair(1), 'repeat', signal);
    const restored = await readWalkGroups(scope, id, signal);
    const otherDir = await saveWalk(scope, pair(1, 'src/main'), 'src', signal);
    const isolated = (await readWalkGroups(scope, otherDir, signal)) === undefined &&
      (await readWalkGroups('another workspace', id, signal)) === undefined;
    for (let n = 2; n <= 6; n++) await saveWalk(scope, pair(n), 'r' + n, signal);
    const [after, late] = await Promise.allSettled([readWalkGroups(scope, id, signal), writeWalkGroups(scope, id, group('晚到'), 2, signal)]);
    return { updated: updated.map(entry => entry.status), restored, isolated, after, late: late.status,
      retained: (await savedWalks(scope, signal)).length };
  });
  expect(result.updated.sort()).toEqual(['fulfilled', 'rejected']);
  expect(result.restored?.revision).toBe(2);
  expect(['校验', '发布']).toContain(result.restored?.groups[0].label);
  expect(result.isolated).toBe(true);
  expect(result.after).toMatchObject({ status: 'fulfilled', value: undefined });
  expect(result.late).toBe('rejected');
  expect(result.retained).toBe(5);
});
