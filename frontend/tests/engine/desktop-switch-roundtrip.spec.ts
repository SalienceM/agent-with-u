import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

// 先运行 npm run build。正式版从 dist 读，开发版走与桌面端相同的构建管道。
// 两版均为实际打包的应用，只在浏览器外模拟桌面壳及 WebSocket。
const origin = 'http://tauri.localhost';
const revision = randomUUID();
const prefix = `/__awu_trial/${revision}/`;
const assets = new Map<string, Buffer>();
const relay = {
  mode: 'relay', url: 'ws://relay.invalid/session', deviceId: 'fixture-node', token: 'fixture-only',
  user: { userId: 'fixture-owner', username: 'fixture', displayName: '测试用户', managed: true },
};
const title = '切换前的会话';
const history = '上次讨论的内容';
const draft = '保留尚未发送的草稿';

test.beforeAll(() => {
  test.setTimeout(90_000);
  const output = execFileSync(process.execPath, ['scripts/desktop-switch.mjs'], {
    cwd: resolve(__dirname, '../..'), maxBuffer: 120 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
  });
  const records = output.trimEnd().split('\n').map(line => JSON.parse(line));
  expect(records.pop()).toEqual({ ready: true });
  for (const row of records) assets.set(prefix + row.path, Buffer.from(row.base64, 'base64'));
  expect(assets.has(prefix + 'assets/main.js')).toBe(true);
});

async function desktop(page: Page, mode: string) {
  const status = { sameWindow: true, phase: 'idle', revision: '', root: 'C:/fixture', message: '' };
  let pending: { ticket: string; revision: string; drafts: string; recovery: boolean } | undefined;
  const changes: string[] = [];
  await page.exposeFunction('nativeSwitch', (command: string, args: any) => {
    switch (command) {
      case 'desktop_trial_status': return status;
      case 'desktop_trial_prepare': return { ...status, phase: 'ready', revision };
      case 'desktop_trial_switch':
        if (pending || ![revision, ''].includes(args.revision) || args.drafts.includes(relay.token)) throw Error('交接信息无效');
        pending = { ticket: randomUUID(), revision: args.revision, drafts: args.drafts, recovery: false };
        changes.push(args.revision);
        return pending.ticket;
      case 'desktop_trial_boot': {
        if (!pending || pending.ticket !== args.ticket) throw Error('交接凭据不匹配');
        const boot = { revision: pending.revision, drafts: pending.drafts, recovery: pending.recovery };
        pending = boot.revision ? { ...pending, revision: '', recovery: true } : undefined;
        return boot;
      }
      case 'desktop_trial_done':
        if (!pending || pending.ticket !== args.ticket) throw Error('交接未完成');
        pending = undefined;
        return null;
      default: throw Error('意料之外的桌面命令 ' + command);
    }
  });
  await page.addInitScript(() => {
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
      transformCallback: () => 1, unregisterCallback() {},
      invoke: async (command: string, args: object) => {
        if (command.startsWith('desktop_trial_')) return (window as any).nativeSwitch(command, args);
        if (command === 'get_ws_port') return 58137;
        if (command === 'get_local_identity_token') return 'fixture-local';
        return null;
      },
    };
  });
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (path === '/setup') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (path === prefix + 'assets/main.js') {
      if (mode === 'Failed boot') return route.abort();
      // 已加载模块但首次 React 提交失败，不能提前确认并清掉草稿。
      if (mode === 'Failed render') return route.fulfill({ contentType: 'text/javascript',
        body: 'export function mount(drafts, notice, startup) { queueMicrotask(() => startup.failed()); }' });
    }
    const body = assets.get(path);
    if (body) return route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' });
    if (path === '/' || /^\/assets\/[\w.-]+\.(?:m?js|css)$/.test(path)) {
      return route.fulfill({ path: resolve(__dirname, '../../dist', path === '/' ? 'index.html' : path.slice(1)) });
    }
    return route.abort();
  });
  return { changes, finished: () => !pending };
}

async function executor(page: Page, remote: boolean) {
  const meta = { id: 'existing', title, ownerId: remote ? relay.user.userId : 'local', workingDir: '/fixture/work',
    backendId: 'fixture-api', sessionType: 'normal', isPrivate: false, privacyRevision: 0, updatedAt: 1710000000 };
  const loads: { clientId: string; windowId: string; documentId: string }[] = [];
  const violations: string[] = [];
  await page.context().routeWebSocket(/.*/, ws => {
    const url = new URL(ws.url());
    const viaRelay = url.href === relay.url;
    if (!viaRelay && (url.host !== '127.0.0.1:58137' || url.searchParams.get('localUserId') !== (remote ? relay.user.userId : null)))
      violations.push('unexpected executor');
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.t === 'hello') {
        if (!remote || !viaRelay || frame.token !== relay.token || frame.deviceId !== relay.deviceId) violations.push('unexpected login');
        ws.send(JSON.stringify({ t: 'ready' }));
        return;
      }
      const { method, id, params } = frame;
      if (String(raw).includes(draft) || ['createSession', 'sendMessage', 'composerSubmit'].includes(method)) violations.push(method);
      let value: unknown = null;
      switch (method) {
        case 'getAppConfig': value = {}; break;
        case 'getBackends': value = [{ id: meta.backendId, type: 'openai-compatible', label: '测试' }]; break;
        case 'getSessionRunState': value = { status: 'ok', busy: false, activeCount: 0 }; break;
        case 'seqtaskGet': value = { status: 'ok', seqTasks: [], seqAuto: false }; break;
        case 'listSessions': value = viaRelay === remote ? [meta] : []; break;
        case 'loadSessionMeta': value = meta; break;
        case 'loadSession':
          if (remote !== viaRelay || params[0] !== meta.id) violations.push('wrong session');
          loads.push(frame.workbench);
          value = { ...meta, messages: [{ role: 'assistant', id: 'existing-message', content: history, timestamp: meta.updatedAt }] };
          break;
      }
      ws.send(JSON.stringify({ id, result: value === null ? null : JSON.stringify(value) }));
    });
  });
  return { loads, violations };
}

for (const mode of ['Local', 'Relay', 'Failed boot', 'Failed render']) test(`${mode} keeps the active session and draft across desktop switches`, async ({ page }) => {
  const remote = mode === 'Relay';
  const recovery = mode.startsWith('Failed');
  const shell = await desktop(page, mode);
  const { loads, violations } = await executor(page, remote);
  page.on('pageerror', error => violations.push(error.message));
  await page.goto(origin + '/setup');
  if (remote) await page.evaluate(target => localStorage.setItem('awu.connectionTarget', JSON.stringify(target)), relay);
  await page.goto(origin + '/');
  const sidebar = page.locator('.awu-sidebar [title*="/fixture/work"]').getByText(title, { exact: true });
  const composer = page.locator('.chat-textarea:visible');
  const back = page.getByRole('button', { name: /切回正式版/ });
  async function inSession(text: string) {
    await expect(page).toHaveURL(origin + '/');
    await expect(sidebar).toBeVisible();
    await expect(page.getByRole('tab', { name: title, exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText(history, { exact: true })).toBeVisible();
    await expect(composer).toHaveValue(text);
    expect(await page.evaluate(value => JSON.stringify([localStorage, sessionStorage]).includes(value), draft)).toBe(false);
  }
  await sidebar.click();
  await inSession('');
  await composer.fill(draft);
  await page.getByRole('button', { name: '更多功能', exact: true }).click();
  await page.getByRole('menuitem', { name: '试用开发版' }).click();
  await page.getByRole('button', { name: '切到开发版', exact: true }).click();
  if (recovery) {
    await expect(page.getByText('开发版加载失败，已返回正式版。')).toBeVisible();
    await inSession(draft);
    expect(shell.changes).toEqual([revision]);
  } else {
    await expect(back).toBeVisible();
    await inSession(draft);
    await expect(page.locator(`link[rel="stylesheet"][href*="${prefix}"]`)).toHaveCount(1);
    await composer.fill(draft + '，接着写');
    await back.click();
    await expect(page.getByRole('button', { name: '更多功能', exact: true })).toBeVisible();
    await inSession(draft + '，接着写');
    await expect(back).toHaveCount(0);
    expect(shell.changes).toEqual([revision, '']);
  }
  await expect.poll(shell.finished).toBe(true);
  expect(loads.every(record => record.documentId && record.clientId && record.windowId)).toBe(true);
  expect(new Set(loads.map(record => record.documentId)).size).toBe(recovery ? 2 : 3);
  expect(new Set(loads.map(record => record.clientId)).size).toBe(1);
  expect(new Set(loads.map(record => record.windowId)).size).toBe(1);
  expect(violations).toEqual([]);
  expect(page.context().pages()).toHaveLength(1);
});
