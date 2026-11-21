import { test, expect, type Page } from '@playwright/test';

async function empty(page: Page) {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:55191') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Isolated local deletion</title>' });
    return route.continue();
  });
  await page.goto('/');
}

for (const kind of ['browser', 'managed'] as const) {
  test(`${kind}: real isolated storage deletes only the selected file/directory and rejects stale types`, async ({ page }) => {
    await empty(page);
    const result = await page.evaluate(async kind => {
      const { BrowserLocalFs, ManagedBrowserLocalFs } = await import('/src/utils/dirSync.ts');
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('deletion-' + crypto.randomUUID(), { create: true });
      const fs = kind === 'browser' ? new BrowserLocalFs(folder) : new ManagedBrowserLocalFs('deletion-' + crypto.randomUUID());
      const other = new ManagedBrowserLocalFs('unrelated-' + crypto.randomUUID());
      await other.writeBlob('dir/keep', new Blob(['other workspace']));
      for (const path of ['file.txt', 'dir/.hidden', 'dir/nested/child', 'directory/keep', 'keep']) {
        await fs.writeFile(path, btoa('fixture'));
      }
      const errors: string[] = [];
      const refuse = async (path: string, directory: boolean) => {
        try { await fs.deleteEntry(path, directory); }
        catch { errors.push(path); }
      };
      for (const path of ['', '.', '../outside', '/absolute', 'dir/../file.txt', 'dir//child', 'dir\\child', 'C:/file', '.git/config', 'nested/.GIT', 'file.', 'dir/.git ']) {
        await refuse(path, false);
      }
      await refuse('dir', false);
      await refuse('file.txt', true);
      await refuse('missing', true);
      const before = Object.keys(await fs.scan([], true, { hash: false })).sort();
      await fs.deleteEntry('dir', true);
      await fs.deleteEntry('file.txt', false);
      await refuse('file.txt', false);
      if (kind === 'browser') {
        await folder.getDirectoryHandle('empty', { create: true });
        await fs.deleteEntry('empty', true);
      }
      return { errors, before, after: Object.keys(await fs.scan([], true, { hash: false })).sort(),
        other: await (await other.readBlob('dir/keep')).text() };
    }, kind);
    expect(result.errors).toHaveLength(16);
    expect(result.before).toEqual(['dir/.hidden', 'dir/nested/child', 'directory/keep', 'file.txt', 'keep']);
    expect(result.after).toEqual(['directory/keep', 'keep']);
    expect(result.other).toBe('other workspace');
  });
}

test('Tauri adapter sends the local root and explicit type and preserves native failure', async ({ page }) => {
  await empty(page);
  const result = await page.evaluate(async () => {
    const { TauriLocalFs } = await import('/src/utils/dirSync.ts');
    const calls: unknown[] = [], errors: string[] = [];
    (window as any).__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: unknown) => {
      calls.push({ cmd, args });
      throw new Error('native deletion refused');
    } };
    const fs = new TauriLocalFs('C:/isolated-fixture');
    for (const path of ['../outside', '.git/config', 'nested/.GIT', 'dir//child', 'selected-dir']) {
      try { await fs.deleteEntry(path, true); } catch (e) { errors.push((e as Error).message); }
    }
    delete (window as any).__TAURI_INTERNALS__;
    return { calls, errors };
  });
  expect(result.calls).toEqual([{ cmd: 'dir_sync_delete_entry', args: { dir: 'C:/isolated-fixture', rel: 'selected-dir', directory: true } }]);
  expect(result.errors).toHaveLength(5);
  expect(result.errors[4]).toBe('native deletion refused');
});
