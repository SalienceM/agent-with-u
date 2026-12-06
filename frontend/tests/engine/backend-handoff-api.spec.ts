import { test, expect } from '@playwright/test';

test('handoff API keeps owner/executor routing, registers the new Session and refuses offline fallback', async ({ page }) => {
  const frames: any[] = [];
  const source = { id: 'source', title: '原会话', workingDir: '', ownerId: 'local', isPrivate: true, privacyRevision: 0, backendId: 'dsh' };
  const next = { ...source, id: 'next', backendId: 'codex', handoffSourceId: 'source' };
  let peer: any, offline = false;
  await page.routeWebSocket(/.*/, ws => {
    if (offline) { ws.close(); return; }
    peer = ws;
    ws.onMessage(message => {
      const input = JSON.parse(String(message)); frames.push(input);
      const result: any = input.method === 'listSessions' ? [source]
        : input.method === 'loadSessionMeta' ? (input.params[0] === next.id ? next : source)
          : ['sessionBackendHandoffCreate', 'sessionBackendHandoffSwitch', 'sessionBackendHandoffStatus'].includes(input.method) ? { status: 'succeeded', session: next }
            : input.method === 'sessionBackendHandoffPreview' ? { status: 'ok', fingerprint: 'frozen', packet: {} }
              : input.method === 'sessionBackendHandoffGet' ? { status: 'ok', packet: { sourceSessionId: 'source' } } : null;
      ws.send(JSON.stringify({ id: input.id, result: result == null ? null : JSON.stringify(result) }));
    });
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    return url.pathname === '/' ? route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }) : route.continue();
  });
  await page.goto('/');
  await page.evaluate(async () => { const path = '/src/api.ts'; (window as any).handoffApi = await import(/* @vite-ignore */ path); });
  await expect.poll(() => page.evaluate(async () => (await (window as any).handoffApi.api.listSessions()).length)).toBe(1);
  const result = await page.evaluate(async () => {
    const m = (window as any).handoffApi;
    const preview = await m.api.sessionBackendHandoffPreview('source', 'local');
    const created = await m.api.sessionBackendHandoffCreate('source', 'local', {
      targetBackendId: 'codex', requestId: 'same-request', fingerprint: preview.fingerprint, note: 'keep goal',
    });
    const packet = await m.api.sessionBackendHandoffGet(created.session.id, 'local');
    await m.api.sessionBackendHandoffSwitch('source', 'local', 'next', { targetBackendId: 'codex', requestId: 'switch', fingerprint: 'frozen', checkpoint: 'checkpoint', note: '' });
    await m.api.sessionBackendHandoffStatus('source', 'local', 'switch', 'next');
    return { created, packet, executor: m.getSessionExecKey(created.session.id) };
  });
  expect(result.executor).toBe('local');
  expect(result.created.session.isPrivate).toBe(true);
  expect(result.packet.packet.sourceSessionId).toBe('source');
  expect(frames.find(row => row.method === 'sessionBackendHandoffCreate').params).toEqual(['source', 'codex', 'same-request', 'frozen', 'keep goal']);
  expect(frames.find(row => row.method === 'sessionBackendHandoffSwitch').params).toEqual(['next', 'source', 'codex', 'switch', 'frozen', 'checkpoint', '']);
  expect(frames.find(row => row.method === 'sessionBackendHandoffStatus').params).toEqual(['source', 'switch', 'next']);
  expect(frames.some(row => ['clearSessionContext', 'sendMessage', 'migrateSession'].includes(row.method))).toBe(false);
  const before = frames.length;
  const missing = await page.evaluate(async () => {
    try { await (window as any).handoffApi.api.sessionBackendHandoffPreview('source', 'missing-node'); return ''; }
    catch (e: any) { return e.message; }
  });
  expect(missing).toContain('找不到指定的执行节点');
  expect(frames.length).toBe(before);
  offline = true; peer.close();
  await expect.poll(async () => page.evaluate(async () => {
    try { await (window as any).handoffApi.api.sessionBackendHandoffStatus('source', 'local', 'same-request'); return false; }
    catch { return true; }
  })).toBe(true);
});
