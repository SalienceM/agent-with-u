import { test, expect, type Page } from '@playwright/test';

async function load(page: Page) {
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const api = await import('/src/api.ts');
    const guard = await import('/src/utils/desktopTrialGuard.ts');
    const { composerDrafts } = await import('/src/utils/composerDrafts.ts');
    const { inputHistoryKey } = await import('/src/utils/inputHistory.ts');
    const key = (session: string, executor = 'local') =>
      (inputHistoryKey(api.getCurrentUserProfile(), executor, session) || 'composer') + ':' + api.harnessImageScope(session, executor).key;
    const edit = (session: string, text: string) => composerDrafts.edit(key(session), 'main', text);
    (window as any).fixture = { ...api, ...guard, composerDrafts, key, edit };
  });
}

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/.*/, ws => ws.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><div id="root"></div>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};
      window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
  });
  await load(page);
});

test('same window reload restores editable drafts across sessions and executors without credentials or private reveal', async ({ page }) => {
  const payload = await page.evaluate(async () => {
    const f = (window as any).fixture;
    const { showPrivateSessions } = await import('/src/utils/sessionVisibility.ts');
    await f.setConnectionTarget({ mode: 'relay', url: 'ws://example.test/relay?key=secret1', token: 'secret2',
      deviceId: 'dev', user: { userId: 'a' } });
    showPrivateSessions(true);
    const key = f.key('alpha');
    f.edit('alpha', 'old undo only');
    const row = f.composerDrafts.update(key, { text: '草稿一', textAttachments: [
      { id: 'block', content: '草稿二', name: 'a.txt', size: 9, source: 'file', kitApprovalDelegation: true },
    ], images: [{ id: 'i', size: 3, mime_type: 'image/png', base64: 'QUJD', secret: 'secret3' }] });
    row.kitApprovalDelegation = true;
    f.composerDrafts.select(key, 'main', { start: 1, end: 2, scrollTop: 0 });
    f.composerDrafts.edit(f.key('beta', 'relay:a:dev'), 'main', '草稿三');
    f.composerDrafts.ensure(f.key('empty'));
    const payload = f.takeDesktopDrafts();
    if (JSON.stringify([localStorage, sessionStorage]).includes('草稿')) throw Error('draft leaked into Storage');
    return payload;
  });
  expect(payload).not.toMatch(/secret|kitApprovalDelegation|old undo only|empty/);
  await load(page);
  const restored = await page.evaluate(async payload => {
    const f = (window as any).fixture;
    const { privateSessionsShown } = await import('/src/utils/sessionVisibility.ts');
    f.restoreDesktopDrafts(payload);
    const { React, createRoot, ChatInput, api } = await import('/tests/engine/chat-kit-feedback-harness.ts');
    const { inputHistoryKey } = await import('/src/utils/inputHistory.ts');
    api.listSessionSkillCommands = async () => ({ status: 'ok', commands: [] } as any);
    api.listSessions = async () => [];
    createRoot(document.getElementById('root')!).render(React.createElement(ChatInput, {
      sessionId: 'alpha', execKey: 'local', historyKey: inputHistoryKey(f.getCurrentUserProfile(), 'local', 'alpha'),
      isStreaming: false, activeBackendId: 'api', backends: [{ id: 'api', type: 'openai-compatible' }],
      onAbort: () => {}, onSend: () => {},
    }));
    const other = f.key('beta', 'relay:a:dev'), revision = f.composerDrafts.get(other).revision;
    f.composerDrafts.edit(other, 'main', f.composerDrafts.get(other).text + '续');
    return { visible: privateSessionsShown(), first: f.composerDrafts.get(f.key('alpha')),
      second: f.composerDrafts.get(other).text, newRevision: f.composerDrafts.get(other).revision > revision,
      leaked: JSON.stringify([localStorage, sessionStorage]).includes('草稿') };
  }, payload);
  expect(restored).toMatchObject({ visible: false, leaked: false, second: '草稿三续', newRevision: true,
    first: { text: '草稿一', textAttachments: [{ content: '草稿二' }], images: [{ base64: 'QUJD' }],
      selections: { main: { start: 1, end: 2 } } } });
  await expect(page.locator('.chat-textarea')).toHaveValue('草稿一');
  await page.locator('.chat-textarea').fill('仍可修改');
  expect(await page.evaluate(() => { const f = (window as any).fixture; return f.composerDrafts.get(f.key('alpha')).text; })).toBe('仍可修改');
});

test('restore is atomic and cannot overwrite another window, account, or fresh draft', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = (window as any).fixture;
    f.edit('alpha', 'A'); f.edit('beta', 'B');
    const payload = f.takeDesktopDrafts(), packet = JSON.parse(payload);
    f.composerDrafts.clear();
    const rejected = (input: string) => { try { f.restoreDesktopDrafts(input); return false; } catch { return true; } };
    packet.rows[1].draft.images = [{ base64: '!' }];
    const invalid = rejected(JSON.stringify(packet));
    const empty = !f.composerDrafts.activeDrafts().length;
    f.edit('beta', 'new');
    const conflict = rejected(payload), unchanged = f.composerDrafts.get(f.key('beta')).text;
    f.composerDrafts.clear();
    localStorage.setItem('awu.preview-identity-epoch-v1', 'changed');
    const account = rejected(payload);
    localStorage.removeItem('awu.preview-identity-epoch-v1');
    const { windowTransport } = await import('/src/utils/workbenchWindows.ts');
    const clientId = windowTransport.identity!.clientId;
    windowTransport.clear(); windowTransport.activate({ clientId, windowId: 'other' });
    sessionStorage.setItem('awu-window-id-v1:local', 'other');
    return { invalid, empty, conflict, unchanged, account, crossWindow: rejected(payload), count: f.composerDrafts.activeDrafts().length };
  });
  expect(result).toEqual({ invalid: true, empty: true, conflict: true, unchanged: 'new', account: true, crossWindow: true, count: 0 });
});

test('missing window storage and multi-byte over-budget drafts stop the switch without truncation', async ({ page }) => {
  const reasons = await page.evaluate(() => {
    const f = (window as any).fixture;
    f.edit('alpha', '中'.repeat(6 * 1024 * 1024));
    const big = f.desktopSwitchBlocker(), kept = f.composerDrafts.get(f.key('alpha')).text.length;
    f.composerDrafts.clear();
    sessionStorage.removeItem('awu-window-id-v1:local');
    return [big, kept, f.desktopSwitchBlocker()];
  });
  expect(reasons).toEqual([expect.stringContaining('16 MiB'), 6 * 1024 * 1024, expect.stringContaining('导航')]);
});

test('the window navigation snapshot survives local quota failures and memory-only snapshots block switching', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = (window as any).fixture;
    const { saveWorkbenchSnapshot, sessionWorkbenchTab } = await import('/src/utils/workbench.ts');
    const save = (id: string) => saveWorkbenchSnapshot(f.getCurrentUserProfile(), { version: 1, layout: '1x1',
      workbench: { active: sessionWorkbenchTab(id), tabs: ['chat', sessionWorkbenchTab(id)] }, panes: [id], focused: 0 }, false);
    f.edit('alpha', 'keep');
    save('old');
    const original = Storage.prototype.setItem;
    let allFull = false;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage || allFull) throw new DOMException('fixture', 'QuotaExceededError');
      original.call(this, key, value);
    };
    save('current');
    const payload = f.takeDesktopDrafts();
    allFull = true;
    save('memoryOnly');
    return { payload, blocked: f.desktopSwitchBlocker() };
  });
  expect(result.blocked).toContain('导航');
  await load(page);
  expect(await page.evaluate(async payload => {
    const f = (window as any).fixture;
    const { loadWorkbenchSnapshot } = await import('/src/utils/workbench.ts');
    f.restoreDesktopDrafts(payload);
    return [loadWorkbenchSnapshot(f.getCurrentUserProfile()).workbench.active, f.composerDrafts.get(f.key('alpha')).text];
  }, result.payload)).toEqual(['session:current', 'keep']);
});

test('only unresolved work prevents reload, ordinary documents and completed transfers do not', async ({ page }) => {
  const reasons = await page.evaluate(async () => {
    const { desktopSwitchBlocker: reason } = (window as any).fixture;
    const { documentStore } = await import('/src/utils/documentStore.ts');
    const { fileTransfers } = await import('/src/utils/fileTransfers.ts');
    const { terminalResources } = await import('/src/utils/workspaceTerminals.ts');
    const { languageResources } = await import('/src/utils/workspaceLanguages.ts');
    const { windowTransport } = await import('/src/utils/workbenchWindows.ts');
    const workspace = { sessionId: 'alpha', ownerId: 'local', workingDir: '/tmp', executorInstance: 'inst', workspaceRevision: 'w' };
    const doc = await documentStore.open({ identity: workspace, read: async () => ({
      document: { workspace, source: 'executor', relativePath: 'a.txt' }, editable: true, text: 'base',
      complete: true, version: {}, canSave: true }) } as any, 'a.txt');
    const results = [reason()];
    documentStore.edit(doc.key, 'changed'); results.push(reason()); documentStore.edit(doc.key, 'base');
    documentStore.freezeProject('id', workspace); results.push(reason()); documentStore.releaseProject('id', false);
    terminalResources.set('test', [{ exitConfirmed: false }] as any); results.push(reason()); terminalResources.clear();
    languageResources.set('test', [{ exitConfirmed: false }] as any); results.push(reason()); languageResources.clear();
    windowTransport.hold('local', 'alpha', true); results.push(reason()); windowTransport.hold('local', 'alpha', false);
    const job = fileTransfers.start('test', 'fixture', 'pull', 'a')!; results.push(reason()); fileTransfers.finish(job, 'ok');
    windowTransport.observe('local', { windowId: 'other', workspace, frozen: false } as any);
    results.push(reason());
    windowTransport.markUnknown('local', 'alpha'); results.push(reason());
    windowTransport.observe('local', { windowId: 'other', workspace, frozen: false } as any);
    await documentStore.save({ identity: workspace, save: async () => { throw Error('lost'); } } as any, doc.key).catch(() => {});
    results.push(reason());
    return results;
  });
  expect(reasons).toEqual([null, ...['未保存', '汇合', '终端', '语言服务', '交接', '文件传输'].map(x => expect.stringContaining(x)),
    null, expect.stringContaining('交接'), expect.stringContaining('保存结果')]);
});

test('pending receipts block, accepted drafts are omitted, later edits survive', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = (window as any).fixture, scope = f.harnessImageScope('alpha', 'local');
    f.edit('alpha', 'sent');
    const key = f.key('alpha'), revision = f.composerDrafts.get(key).revision;
    const receipt = { version: 1, sessionId: 'alpha', requestId: 'r', userMessageId: 'u', messageId: 'm',
      draftRevision: revision, revision: 1, state: 'unknown', snapshotCurrent: true };
    f.composerSubmissions.adopt(scope, [receipt], { content: 'sent' }, revision);
    const message = f.desktopSwitchBlocker();
    f.composerSubmissions.adopt(scope, [{ ...receipt, state: 'accepted' }], { content: 'sent' }, revision);
    const empty = f.takeDesktopDrafts();
    f.edit('alpha', 'next');
    const next = f.takeDesktopDrafts().includes('next');
    const pending = f.harnessImageSubmissions.submit(scope, { content: 'x' }, false);
    const image = f.desktopSwitchBlocker(); await pending;
    f.composerDrafts.setReview(key, { roles: [], targetIds: [], newContext: false,
      receipt: { request: 'r', fingerprint: 'f', draftRevision: 1 } });
    return [message, empty, next, image, f.desktopSwitchBlocker()];
  });
  expect(result).toEqual([expect.stringContaining('消息'), '', true, expect.stringContaining('图片'), expect.stringContaining('评议')]);
});
