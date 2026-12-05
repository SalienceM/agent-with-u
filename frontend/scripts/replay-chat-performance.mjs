// 用法：node scripts/replay-chat-performance.mjs <生产构建目录> [重复次数]
// 在独立浏览器上下文中启动完整 AWU，所有 RPC 和事件均使用内存夹具。
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { chromium } from 'playwright';

const dist = path.resolve(process.argv[2] || 'dist');
const repetitions = Number(process.argv[3] || 5);
const origin = 'http://127.0.0.1:55831';
const sdk = process.env.AWU_TEST_WEBVIEW2_SDK;
let host, profile, browser;
async function runWebView2() {
  profile = await mkdtemp(path.join(os.tmpdir(), 'awu-test-webview2-'));
  const loader = await readFile(path.join(sdk, 'WebView2Loader.dll'));
  const shell = loader.readUInt16LE(loader.readUInt32LE(60) + 4) === 0x14c
    ? path.join(process.env.WINDIR, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe') : 'powershell.exe';
  const setup = `if (location.hostname === 'awu-fixture.test') {
    (${installFixture})(${Number(process.env.AWU_PERF_SESSIONS || 32)});
    addEventListener('load', () => (${nativeReplay})(${measureRound}, ${repetitions})
      .then(result => chrome.webview.postMessage(result), e => chrome.webview.postMessage({error: String(e)})));
  }`;
  await writeFile(path.join(profile, 'fixture.js'), setup);
  host = spawn(shell, ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('./performance-webview2.ps1', import.meta.url)),
    '-SdkDir', sdk, '-ProfileDir', profile, '-BuildDir', dist], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const timer = setTimeout(() => host.kill(), 60000);
  try {
    const [code] = await once(host, 'exit');
    if (code !== 0) throw Error('WebView2 fixture exited: ' + code);
    const report = JSON.parse(await readFile(path.join(profile, 'result.json'), 'utf8'));
    if (report.error) throw Error(report.error);
    console.log(JSON.stringify(report));
  } finally { clearTimeout(timer); }
}

async function nativeReplay(sample, runs) {
  async function waitFor(read) {
    for (let i = 0; i < 500; i++) {
      const value = read();
      if (value) return value;
      await new Promise(r => setTimeout(r, 16));
    }
    throw Error('WebView2 fixture element did not appear: ' + document.body.innerText.slice(0, 200));
  }
  let firstSessionReadyMs;
  for (const index of [0, 1]) {
    const row = await waitFor(() => [...document.querySelectorAll('.awu-sidebar [aria-haspopup="menu"]')].find(el => el.title.split('\n')[0] === 'QA session ' + index));
    row.click();
    await waitFor(() => [...document.querySelectorAll('.message-bubble-wrapper')].some(el => el.offsetWidth && el.textContent.includes('History qa-' + index + ' row 0')));
    firstSessionReadyMs ??= performance.now();
  }
  const samples = [];
  for (let run = 0; run <= runs; run++) {
    document.getElementById('workbench-tab-session:qa-0').click();
    await window.replay.painted();
    const result = await sample({ run, n: run === 0 ? 9 : 100 });
    if (run) samples.push(result);
  }
  if (window.replay.mutations.length) throw Error('unexpected model submission');
  return { browser: navigator.userAgent, firstSessionReadyMs, samples };
}

function installFixture(size) {
  const sockets = new Set();
  const rows = Array.from({ length: Math.max(33, size) }, (_, index) => ({
    id: 'qa-' + index, title: 'QA session ' + index, backendId: 'qa', sessionType: 'normal',
    createdAt: 1, updatedAt: 32 - index, ownerId: 'local', privacyRevision: 1, isPrivate: false,
    ...(index === 32 ? { viewMode: 'engine', workingDir: '/qa' } : {}),
  }));
  const history = (id, count) => Array.from({ length: count }, (_, i) => ({
    id: id + '-history-' + i, role: 'assistant', timestamp: 1,
    content: 'History ' + id + ' row ' + i + '\n\n`history`',
  }));
  const times = [];
  new PerformanceObserver(list => times.push(...list.getEntries().map(e => [e.startTime, e.duration])))
    .observe({ type: 'longtask', buffered: true });
  const mutations = [], cacheWrites = [];
  const write = Storage.prototype.setItem;
  Storage.prototype.setItem = function(key, value) {
    const t = performance.now();
    write.call(this, key, value);
    if (key === 'awu.sessionListCache.v1') cacheWrites.push({ ms: performance.now() - t, chars: value.length });
  };
  function reply(method, params) {
    const row = rows.find(r => r.id === params?.[0]);
    switch (method) {
      case 'listSessions': return rows;
      case 'getBackends': return [{ id: 'qa', type: 'openai-compatible', label: 'QA' }];
      case 'loadSessionMeta': return row;
      case 'loadSession': {
        // 压力夹具注入已加载历史，单独测真实分页行为。
        const messages = history(row.id, row.id === 'qa-1' ? 200 : 20);
        return { ...row, messages, messagesTotal: messages.length };
      }
      case 'seqtaskGet': return { status: 'ok', seqTasks: [] };
      case 'userInteractionList': return { items: [], capability: { questions: true } };
      case 'getAppConfig': return {};
      case 'sendMessage': case 'abortMessage': mutations.push(method); return null;
      default: return null;
    }
  }
  window.WebSocket = class FixtureSocket {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      sockets.add(this);
      setTimeout(() => { this.readyState = 1; this.onopen?.(new Event('open')); }, 0);
    }
    send(frame) {
      const { id, method, params } = JSON.parse(frame);
      queueMicrotask(() => this.receive({ id, result: JSON.stringify(reply(method, params)) }));
    }
    receive(frame) { this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) })); }
    close() { this.readyState = 3; sockets.delete(this); this.onclose?.(new Event('close')); }
  };
  window.replay = {
    times, mutations, cacheWrites,
    emit(sessionId, messageId, type, extra = {}) {
      const frame = { event: 'streamDelta', data: JSON.stringify({ sessionId, messageId, type, ...extra }) };
      for (const socket of sockets) socket.receive(frame);
    },
    painted: () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  };
}

async function measureRound({ run, n }) {
  const f = window.replay, start = performance.now();
  const profiling = window.awuProfileCounts;
  const counts = profiling && { initial: { ...profiling } };
  const message = 'round-' + run;
  const output = 'x'.repeat(8192);
  const textarea = [...document.querySelectorAll('.chat-textarea')].find(el => el.offsetWidth);
  const emit = (type, extra) => f.emit('qa-0', message, type, extra);
  // 一帧 10 次调用，真实 streamDelta 路由、RAF、ChatPane 和输入框均参与。
  emit('text_delta', { text: 'Round ' + run });
  for (let i = 0; i < n; i++) {
    const id = message + '-' + i;
    emit('tool_start', { toolCall: { id, name: 'PowerShell', input: 'input ' + i } });
    emit('tool_result', { toolCall: { id, status: i === 1 ? 'error' : 'done', output, duration: 4 } });
    if (i % 10 === 9) await new Promise(requestAnimationFrame);
  }
  const inputStart = performance.now();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'draft ' + run);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await f.painted();
  const inputMs = performance.now() - inputStart;
  const last = performance.now();
  emit('text_delta', { text: ' end ' + run });
  emit('done', {});
  await f.painted();
  const visibleMs = performance.now() - last;
  const bubble = [...document.querySelectorAll('.message-bubble-wrapper')].find(el => el.textContent.includes('Round ' + run));
  if (!bubble?.textContent.includes('end ' + run)) throw Error('终态正文未就绪');
  const header = [...bubble.querySelectorAll('span')].filter(el => el.textContent === 'PowerShell')[1];
  const group = bubble.querySelector('[data-tool-activity] button[aria-expanded]');
  const nodes = bubble.querySelectorAll('*').length;
  if (counts) counts.collapsed = { ...profiling };
  let quickFailureMs;
  const shortcut = bubble.querySelector('button[title="查看第一条失败记录"]');
  if (!counts && (shortcut || !group)) {
    const click = performance.now();
    (shortcut ?? header).click();
    await f.painted();
    quickFailureMs = performance.now() - click;
    if (!bubble.textContent.includes(output)) throw Error('失败详情未就绪');
    (group ?? header).click();
    await f.painted();
  }
  const openTime = performance.now();
  let detailStart = openTime;
  if (group) {
    group.click();
    await f.painted();
    detailStart = performance.now();
    if (counts) counts.list = { ...profiling };
    const row = bubble.querySelectorAll('[data-tool-activity] button[aria-expanded]')[2];
    row.click();
  } else { header.click(); }
  await f.painted();
  if (!bubble.textContent.includes(output)) throw Error('详情展开失败');
  const openMs = performance.now() - openTime;
  const detailMs = performance.now() - detailStart;
  if (counts) counts.detail = { ...profiling };
  const switched = performance.now();
  document.getElementById('workbench-tab-session:qa-1').click();
  await f.painted();
  if (![...document.querySelectorAll('.message-bubble-wrapper')].some(el => el.offsetWidth && el.textContent.includes('History qa-1 row'))) throw Error('切换会话失败');
  const switchMs = performance.now() - switched;
  return { nodes, inputMs, visibleMs, openMs, detailMs, quickFailureMs, switchMs, counts,
    longTaskMs: f.times.filter(([t]) => t >= start).reduce((a, b) => a + b[1], 0) };
}

async function runChromium() {
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  // 夹具缺失的静态资源显式返回 404，不访问本地执行器或外部服务。
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(dist + path.sep)) return route.abort();
    try { await route.fulfill({ path: file, body: await readFile(file) }); }
    catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await context.addInitScript(installFixture, Number(process.env.AWU_PERF_SESSIONS || 32));
  const page = await context.newPage();
  const desktop = process.argv.includes('--desktop');
  const cdp = desktop && await context.newCDPSession(page);
  if (cdp) await cdp.send('Performance.enable');
  await page.setViewportSize({ width: 1440, height: 900 });
  page.on('pageerror', error => console.error(error.message));
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  const side = page.locator('.awu-sidebar');
  const select = i => side.getByText('QA session ' + i, { exact: true }).click();
  const tab = i => page.getByRole('tab', { name: 'QA session ' + i, exact: true });
  const ready = i => page.getByText('History qa-' + i + ' row 0', { exact: true }).first().waitFor({ state: 'attached' });
  try { await select(0); }
  catch (error) { console.error((await page.locator('body').innerText()).slice(0, 1800)); throw error; }
  await ready(0);
  const firstSessionReadyMs = await page.evaluate(() => performance.now());
  const initialMetrics = cdp && (await cdp.send('Performance.getMetrics')).metrics
    .filter(m => ['ScriptDuration', 'LayoutDuration', 'TaskDuration'].includes(m.name));
  await select(1);
  await ready(1);
  await tab(0).click();
  const samples = [];
  for (let run = 0; run <= repetitions; run++) {
    const n = run === 0 ? 9 : 100;
    const sample = await page.evaluate(measureRound, { run, n });
    assert.deepEqual(await page.evaluate(() => window.replay.mutations), []);
    await tab(0).click();
    if (run) samples.push(sample);
  }
  let lifecycle;
  if (desktop) {
    const browserCdp = await browser.newBrowserCDPSession();
    const measure = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const wanted = ['JSHeapUsedSize', 'Nodes', 'JSEventListeners', 'LayoutDuration', 'ScriptDuration'];
      const snapshot = Object.fromEntries(metrics.filter(m => wanted.includes(m.name)).map(m => [m.name, m.value]));
      snapshot.historyCache = await page.evaluate(() => window.awuHistoryCount?.());
      if (process.platform === 'win32') {
        const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
        const processes = processInfo.filter(p => Number.isSafeInteger(p.id) && p.id > 0);
        // 只采样此次 Playwright 启动的浏览器进程树。
        const command = `Get-Process -Id ${processes.map(p => p.id).join(',')} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`;
        const usage = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true }));
        snapshot.processes = [usage].flat().map(p => ({ type: processes.find(q => q.id === p.Id).type,
          workingSet: p.WorkingSet64, privateBytes: p.PrivateMemorySize64 }));
      }
      return snapshot;
    };
    const phaseCounts = async () => {
      const counts = await page.evaluate(() => {
        if (!window.awuDesktopCounts) return {};
        const { sidebarMs, cacheWriteMs, ...counts } = window.awuDesktopCounts;
        return counts;
      });
      const { metrics } = await cdp.send('Performance.getMetrics');
      for (const { name, value } of metrics) {
        if (name === 'LayoutDuration' || name === 'LayoutCount') counts[name] = value;
      }
      return counts;
    };
    const phases = { foreground: await phaseCounts() };
    // 后台流继续完成，返回后检验正文。再测 30 个真实标签打开与关闭后的保留量。
    await tab(1).click();
    await page.evaluate(() => window.replay.painted());
    phases.hiddenStart = await phaseCounts();
    await page.evaluate(() => {
      window.replay.emit('qa-0', 'hidden', 'text_delta', { text: 'hidden final text' });
      window.replay.emit('qa-0', 'hidden', 'done');
    });
    await page.evaluate(() => window.replay.painted());
    phases.hidden = await phaseCounts();
    await tab(0).click();
    await page.getByText('hidden final text', { exact: true }).waitFor();
    assert.equal(await page.locator('.chat-textarea:visible').inputValue(), 'draft ' + repetitions);
    const receivedToPaintMs = await page.evaluate(async () => {
      const start = performance.now();
      const piece = 'z'.repeat(32);
      for (let i = 0; i < 29; i++) window.replay.emit('qa-0', 'transport', 'text_delta', { text: piece });
      window.replay.emit('qa-0', 'transport', 'done');
      await window.replay.painted();
      if (![...document.querySelectorAll('.message-bubble-wrapper')].some(el => el.offsetWidth && el.textContent.includes(piece.repeat(29)))) throw Error('传输突发正文不完整');
      return performance.now() - start;
    });
    const retained = [await measure()];
    const search = side.getByRole('textbox', { name: '搜索会话' });
    for (let i = 2; i < 32; i++) {
      await search.fill('QA session ' + i);
      await select(i);
      await ready(i);
      await page.getByRole('button', { name: '关闭QA session ' + i, exact: true }).click();
      await tab(i).waitFor({ state: 'detached' });
      if ((i - 1) % 10 === 0) retained.push(await measure());
    }
    await search.fill('');
    await tab(0).click();
    await page.getByRole('button', { name: '更多功能', exact: true }).click();
    await page.getByRole('menuitem', { name: /分屏布局/ }).click();
    await page.locator('.home-dashboard:visible').getByRole('heading', { name: '工作总览', exact: true }).click();
    await select(1);
    await page.evaluate(() => {
      for (const sid of ['qa-0', 'qa-1']) {
        window.replay.emit(sid, 'split-' + sid, 'text_delta', { text: 'Split pane ' + sid });
        window.replay.emit(sid, 'split-' + sid, 'done');
      }
    });
    for (const sid of ['qa-0', 'qa-1']) await page.getByText('Split pane ' + sid, { exact: true }).waitFor();
    phases.splitStart = await phaseCounts();
    const reading = await page.evaluate(async () => {
      const getPane = text => [...document.querySelectorAll('.message-bubble-wrapper')].find(el => el.offsetWidth && el.textContent.includes(text));
      let scroll = getPane('Split pane qa-1');
      while (scroll && !(scroll.scrollHeight > scroll.clientHeight && /auto|scroll/.test(getComputedStyle(scroll).overflowY))) scroll = scroll.parentElement;
      if (!scroll) throw Error('long history scroll container missing');
      for (const sid of ['qa-0', 'qa-1']) window.replay.emit(sid, 'reading-' + sid, 'text_delta', { text: 'reading ' });
      await window.replay.painted();
      scroll.scrollTop = 96;
      await window.replay.painted();
      const start = scroll.scrollTop;
      for (let i = 0; i < 12; i++) {
        for (const sid of ['qa-0', 'qa-1']) window.replay.emit(sid, 'reading-' + sid, 'text_delta', { text: 'row' + i + ' ' });
        await new Promise(resolve => setTimeout(resolve, 1000 / 30));
      }
      for (const sid of ['qa-0', 'qa-1']) window.replay.emit(sid, 'reading-' + sid, 'done');
      await window.replay.painted();
      if (!getPane('row11') || Math.abs(scroll.scrollTop - start) > 1) throw Error('stream moved the reading position');
      return { before: start, after: scroll.scrollTop };
    });
    phases.splitEnd = await phaseCounts();
    await search.fill('QA session 32');
    await select(32);
    const terminal = page.getByRole('button', { name: '终端区域', exact: true });
    await terminal.waitFor({ state: 'visible' });
    const openTerminalMs = await terminal.evaluate(async button => {
      const t = performance.now();
      button.click();
      await window.replay.painted();
      if (!document.querySelector('.xterm')) throw Error('xterm did not mount');
      return performance.now() - t;
    });
    const navigation = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const main = performance.getEntriesByType('resource').find(r => /\/main-[^/]+\.js$/.test(r.name));
      return { dclMs: nav.domContentLoadedEventEnd, loadMs: nav.loadEventEnd,
        mainResourceMs: main?.duration, firstPaintMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime };
    });
    const sideTimings = await page.evaluate(() => {
      const counts = window.awuDesktopCounts;
      return counts && { sidebarMs: counts.sidebarMs, cacheWriteMs: counts.cacheWriteMs };
    });
    lifecycle = { retained, splitPanes: 2, closedSessions: 30, openTerminalMs, navigation, initialMetrics,
      receivedToPaintMs, phases, reading, sideTimings };
  }
  const cacheWrites = await page.evaluate(() => window.replay.cacheWrites);
  console.log(JSON.stringify({ browser: browser.version(), firstSessionReadyMs, samples, lifecycle,
    listCache: { writes: cacheWrites.length, largest: cacheWrites.sort((a, b) => b.chars - a.chars)[0] } }));
}

try {
  if (sdk) await runWebView2();
  else await runChromium();
} finally {
  await browser?.close();
  host?.kill();
  if (profile && path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('awu-test-webview2-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
