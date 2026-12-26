import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, mode: 'branch' | 'merge' | 'git') {
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: [
      '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);',
      'window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>',
    ].join('') });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async mode => {
    localStorage.setItem('awu.sessionExec', JSON.stringify({ entry: 'local', child: 'local' }));
    const { React, createRoot, api } = await import('/tests/engine/chat-kit-feedback-harness.ts');
    const { ReviewWorkspaceContext } = await import('/src/components/javaReview/ReviewWorkspaceContext.ts');
    const { SessionBranchDialog } = await import('/src/components/SessionBranchDialog.tsx');
    const { SessionGitDialog } = await import('/src/components/SessionGitDialog.tsx');
    const { ReviewSpace } = await import('/src/components/javaReview/ReviewSpace.tsx');
    const fixture: any = (window as any).reviewProject = {
      reads: [], writes: [], opened: [], listeners: new Set(), meta: { id: 'entry', execKey: 'local', ownerId: 'local', workingDir: 'C:/fixture', backendId: 'test', title: '入口' },
    };
    api.getBackends = async () => [];
    api.loadSessionMeta = async () => fixture.meta;
    api.onSessionConnectionStatus = (_id, cb) => { cb(true); return () => {}; };
    api.gitDetect = async () => ({ isRepo: true });
    api.gitStatus = async () => ({ branch: 'main', ahead: 0, behind: 0, files: [] });
    api.gitLog = async () => ({ commits: ['deadbee', 'c'.repeat(40)].map(hash => ({
      hash, author: '本地', shortHash: hash.slice(0, 7), date: '2025-01-02', message: hash.length === 40 ? '完整提交' : '不完整提交',
    })), hasMore: false });
    api.gitShow = async () => ({ files: [] });
    api.peekSessionMeta = id => id === 'entry' ? fixture.meta : null;
    api.onSessionMetaChanged = (_id, cb) => { fixture.metaChanged = cb; return () => {}; };
    api.onExecutorConnectionStatus = (_executor, cb) => { fixture.listeners.add(cb); cb(true); return () => fixture.listeners.delete(cb); };
    api.onTaskWorkspaceUpdated = () => () => {};
    api.onProjectMergeUpdated = () => () => {};
    api.collaborationList = async () => ({ items: [], nextOffset: null });
    api.projectMergeCapabilities = async () => ({ branchGraph: 1, mergeWorkflow: 1 });
    const source = { sessionId: 'child', title: '航班查询', branch: 'search', head: 'b'.repeat(40), root: 'C:/child', state: 'known', main: false };
    const target = { sessionId: 'entry', title: '主线', branch: 'main', head: 'a'.repeat(40), root: 'C:/fixture', state: 'known', main: true };
    api.projectBranchGraph = async () => ({ branches: [target, source, { ...source, sessionId: 'bad', title: '未知提交', head: 'deadbee' }],
      commits: [], root: target.root, snapshot: 'fixture' } as any);
    const operation = { id: 'merge', revision: 1, status: 'preview', source, target, files: [], blockers: [], direction: 'merge',
      sourceSessionId: 'child', verification: { status: 'not_run' }, integrationConfig: { backendId: 'fixture' },
      workflow: { diagnostics: [], tests: { state: 'unknown', items: [] }, sides: {} } };
    api.projectMergeOperations = async () => ({ items: [{ id: 'merge', sourceSessionId: 'child', targetSessionId: 'entry',
      originSessionId: 'child', revision: 1, status: 'preview' }], nextOffset: null });
    api.projectMergeInspect = async () => operation as any;
    api.projectMergeAction = async () => { fixture.writes.push('merge'); throw Error(); };
    api.projectMergePreview = async () => { fixture.writes.push('preview'); throw Error(); };
    api.javaReview = async (session, executor, path) => {
      fixture.reads.push([session, executor, path]);
      return { async list() { return { reviews: [] }; }, async start() { fixture.writes.push('analysis'); throw Error(); } } as any;
    };
    const host = document.getElementById('root')!;
    Object.assign(host.style, { height: '95vh', display: 'flex', flexDirection: 'column' });
    const root = createRoot(host);
    const trigger = document.createElement('button');
    trigger.textContent = '来源'; document.body.appendChild(trigger); trigger.focus();
    const Workspace = () => {
      const [opened, setOpened] = React.useState(true);
      const [review, setReview] = React.useState<any>();
      const props = { session: fixture.meta, focusTarget: trigger, onClose: () => setOpened(false) };
      const panel = mode === 'git' ? React.createElement(SessionGitDialog, props) : React.createElement(SessionBranchDialog, {
        ...props, action: mode === 'merge' ? 'merge' : 'manage', initialOperation: mode === 'merge' ? 'merge' : undefined,
        onOpenSession: (session: string) => fixture.writes.push(session),
      });
      return React.createElement(ReviewWorkspaceContext.Provider, {
        value: (target: any) => { fixture.opened.push(target); setReview(target); },
      }, opened && panel,
      review && React.createElement('button', { role: 'tab', id: 'workbench-tab-review:entry', autoFocus: true }, '走查空间'),
      review && React.createElement(ReviewSpace, { session: review.session, target: review, active: true,
        owner: 'local', directoryHost: null, close: () => setReview(undefined) }));
    };
    root.render(React.createElement(Workspace));
  }, mode);
  if (mode === 'branch') {
    await page.getByRole('button', { name: '分支', exact: true }).click();
    await page.getByRole('button', { name: /航班查询/ }).click();
  }
}

for (const merge of [false, true]) test((merge ? 'merge request' : 'branch') + ' prefills pinned commits on entry session without running', async ({ page }) => {
  await mount(page, merge ? 'merge' : 'branch');
  const button = page.getByRole('button', { name: 'Java 走查' });
  await expect(button).toBeEnabled();
  expect(await page.evaluate(() => (window as any).reviewProject.reads)).toEqual([]);
  await button.click();
  const panel = page.getByRole('tabpanel', { name: '走查空间' });
  await expect(panel.getByRole('button', { name: '开始分析' })).toBeEnabled();
  await expect(panel.getByLabel('基线版本')).toHaveValue((merge ? 'a' : 'b').repeat(40));
  await expect(panel.getByLabel('待审版本')).toHaveValue('b'.repeat(40));
  await expect(panel.getByLabel('从唯一共同祖先比较')).toBeChecked({ checked: merge });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '来源' })).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => (window as any).reviewProject.reads)).toEqual([['entry', 'local', 'C:/fixture']]);
  expect(await page.evaluate(() => (window as any).reviewProject.writes)).toEqual([]);
});

test('incomplete commit, wrong node or owner cannot launch project review', async ({ page }) => {
  await mount(page, 'branch');
  const button = page.getByRole('button', { name: 'Java 走查' });
  await page.getByRole('button', { name: /未知提交/ }).click();
  await expect(button).toBeDisabled();
  await page.getByRole('button', { name: /航班查询/ }).click();
  await expect(button).toBeEnabled();
  await page.evaluate(() => (window as any).reviewProject.listeners.forEach((cb: any) => cb(false)));
  await expect(button).toBeDisabled();
  await page.evaluate(() => (window as any).reviewProject.listeners.forEach((cb: any) => cb(true)));
  await expect(button).toBeEnabled();
  for (const [node, owner] of [['other', 'local'], ['local', 'other']]) {
    await page.evaluate(([node, owner]) => {
      const f = (window as any).reviewProject;
      Object.assign(f.meta, { execKey: node, ownerId: owner });
      f.metaChanged(f.meta);
    }, [node, owner]);
    await expect(button).toBeDisabled();
  }
  expect(await page.evaluate(() => (window as any).reviewProject.opened)).toEqual([]);
});

test('Git history refuses to open a review after the entry working directory changed', async ({ page }) => {
  await mount(page, 'git');
  const git = page.getByRole('dialog', { name: '会话 Git 工作区' });
  await git.getByRole('button', { name: '历史', exact: true }).click();
  await page.getByText('完整提交', { exact: true }).click();
  await page.evaluate(() => { (window as any).reviewProject.meta.workingDir = 'C:/other'; });
  await page.getByRole('button', { name: 'Java 架构走查' }).last().click();
  await expect(page.getByText('Git 日志')).toHaveCount(0);
  await expect(git.getByRole('alert')).toContainText('会话或工作目录已变化');
  await expect(git.getByRole('button', { name: '历史', exact: true })).toBeFocused();
  expect(await page.evaluate(() => (window as any).reviewProject.opened)).toEqual([]);
  expect(await page.evaluate(() => (window as any).reviewProject.reads)).toEqual([]);
});

for (const history of [false, true]) test('Git ' + (history ? 'history' : 'workspace') + ' opens the review tab and closes both overlays', async ({ page }) => {
  await mount(page, 'git');
  const git = page.getByRole('dialog', { name: '会话 Git 工作区' });
  const review = page.getByRole('button', { name: 'Java 架构走查' }).last();
  await expect(review).toBeEnabled();
  if (history) {
    await git.getByRole('button', { name: '历史', exact: true }).click();
    await page.getByText('不完整提交', { exact: true }).click();
    await expect(review).toBeDisabled();
    await page.getByText('完整提交', { exact: true }).click();
    await expect(review).toBeEnabled();
  }
  await review.click();
  const panel = page.getByRole('tabpanel', { name: '走查空间' });
  await expect(panel.getByRole('button', { name: '开始分析' })).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Git 日志')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '来源' })).not.toBeFocused();
  if (history) await expect(panel.getByLabel('基线版本')).toHaveValue('c'.repeat(40));
  expect(await page.evaluate(() => (window as any).reviewProject.reads)).toEqual([['entry', 'local', 'C:/fixture']]);
  expect(await page.evaluate(() => (window as any).reviewProject.writes)).toEqual([]);
});
