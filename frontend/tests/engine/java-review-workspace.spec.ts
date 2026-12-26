import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Review, Side } from '../../src/utils/javaReview';
import { lineCounts } from '../../src/components/javaReview/lineCounts';
import type { AttentionContext } from '../../src/utils/attentionContext';

const sessions = [
  { id: 'flights', title: '航班服务', workingDir: '/projects/flight-service' },
  { id: 'payments', title: '支付接口', workingDir: '/projects/payments' },
  { id: 'private', title: '个人实验', workingDir: '/projects/private', isPrivate: true },
  { id: 'archived', title: '历史项目', workingDir: '/projects/old', isArchived: true },
  { id: 'ssh', title: '其他主机', workingDir: '/projects/ssh', codexConnectionMode: 'ssh' },
].map(row => ({ ownerId: 'local', backendId: 'fixture-api', sessionType: 'normal', isPrivate: false,
  privacyRevision: 0, updatedAt: 1710000000, ...row }));
const name = '走查 · 航班服务';
const file = 'demo/FareRules.java';
const tab = (page: Page, title: string) => page.getByRole('tab', { name: title, exact: true });
const panel = (page: Page, title = name) => page.getByRole('tabpanel', { name: title, exact: true });
const activity = (page: Page, label: string) => page.getByRole('navigation', { name: '功能栏' })
  .getByRole('button', { name: label, exact: true });
const directory = (page: Page) => page.getByRole('region', { name: '工程目录' });
const selector = (page: Page) => page.getByRole('combobox', { name: '关联会话' });
const head = (page: Page) => panel(page).getByRole('region', { name: '待审源码' });
const base = (page: Page) => panel(page).getByRole('region', { name: '基线源码' });
const thoughts = (page: Page) => page.getByRole('complementary', { name: '俺寻思注意力助手' });
const openThoughts = (page: Page) => page.getByRole('button', { name: '打开俺寻思注意力助手' }).click();

// 可选的离线分析报告提供真实目录。另加一份足够长的对比文件，以便测试切换标签后的浏览位置。
function example() {
  const fixtures = process.env.AWU_JAVA_REVIEW_FIXTURES;
  const root = join(__dirname, '../../../openspec/changes/add-java-review-workbench/proof/fixtures');
  const snapshot = (commit: string) => ({ id: commit, ref: commit, commit, methods: [], diagnostics: [] });
  const report: Review = fixtures ? JSON.parse(readFileSync(join(fixtures, 'report-128.json'), 'utf8')) : {
    reviewId: 'flight-sample', base: snapshot('a'.repeat(40)), head: snapshot('b'.repeat(40)),
    entries: [], changedFiles: [], unmappedFiles: [], diagnostics: [],
  };
  const source = new Map<string, string>();
  report.changedFiles.push(file, 'demo/LegacyPricing.java', 'config/pricing.properties');
  report.unmappedFiles.push('demo/LegacyPricing.java', 'config/pricing.properties');
  for (const side of ['base', 'head'] as const) {
    const snapshot = report[side];
    const paths = new Set(snapshot.methods.map(m => m.file));
    for (const path of paths) source.set(side + '/' + path, readFileSync(join(root, side, path), 'utf8'));
    snapshot.files = [...paths, file, 'config/pricing.properties'];
    source.set(side + '/config/pricing.properties', 'currency=' + (side === 'base' ? 'USD' : 'CNY'));
    if (side === 'base') {
      snapshot.files.push('demo/LegacyPricing.java');
      source.set('base/demo/LegacyPricing.java', 'class LegacyPricing {}');
    }
    const body = ['package demo;', '', 'final class FareRules {', ...Array.from({ length: 32 }, (_, index) => [
      '    static int fareZone' + (index + 1) + '(int miles) {',
      '        int minimum = ' + (side === 'head' && [0, 13, 27].includes(index) ? 80 : 60) + ';',
      '        return Math.max(minimum, miles / ' + (index + 2) + ');',
      '    }', '',
    ]).flat(), '}'];
    source.set(side + '/' + file, body.join('\n'));
    for (let i = 0; i < 32; ++i) {
      const name = 'fareZone' + (i + 1);
      snapshot.methods.push({ id: 'demo.FareRules#' + name + '(int)', owner: 'demo.FareRules', name, file,
        line: 4 + i * 5, end: 7 + i * 5, bodyHash: side, calls: [], steps: [], features: [] });
    }
  }
  report.lineStats = [];
  for (const path of report.changedFiles) {
    const counts = lineCounts(path, source.get('base/' + path) ?? null, source.get('head/' + path) ?? null);
    if (counts) report.lineStats.push([path, counts.added, counts.deleted]);
  }
  return { report, source };
}

// 使用完整 App、真实会话路由、工作区身份与走查客户端。仅拦截传输，不连接已有的本地服务。
async function mount(page: Page, width = 1440) {
  const { report, source } = example();
  const total = new Set(report.changedFiles).size;
  const calls: string[] = [], violations: string[] = [];
  const questions: { session: string; question: string; attention: AttentionContext }[] = [];
  await page.setViewportSize({ width, height: 880 });
  await page.context().route('**/*', route => new URL(route.request().url()).origin === test.info().project.use.baseURL
    ? route.continue() : route.abort());
  await page.context().routeWebSocket(/.*/, ws => {
    const url = new URL(ws.url());
    if (url.port === new URL(test.info().project.use.baseURL!).port) { ws.send('{"type":"connected"}'); return; }
    ws.onMessage(raw => {
      const { method, params, id, workbench } = JSON.parse(String(raw));
      const session = sessions.find(item => item.id === params?.[0]);
      const identity = { ownerId: 'local', executorInstance: 'test-node', sessionId: session?.id,
        workingDir: session?.workingDir, workspaceRevision: '0'.repeat(64) };
      let result: unknown = null;
      switch (method) {
        case 'getAppConfig': result = {}; break;
        case 'getBackends': result = [{ id: 'fixture-api', type: 'openai-compatible', label: '测试' }]; break;
        case 'getSessionRunState': result = { status: 'ok', busy: false, activeCount: 0 }; break;
        case 'seqtaskGet': result = { status: 'ok', seqTasks: [], seqAuto: false }; break;
        case 'listSessions': result = sessions; break;
        case 'chatAsideList': result = { status: 'ok', asides: [] }; break;
        case 'chatAsk': {
          const attention: AttentionContext = JSON.parse(params[3]);
          questions.push({ session: params[0], question: params[1], attention });
          const turnId = 'turn' + questions.length;
          result = { status: 'ok', turnId };
          ws.send(JSON.stringify({ event: 'chatAsideUpdated', data: JSON.stringify({ sessionId: params[0],
            asides: questions.filter(q => q.session === params[0]).map((q, i) => ({
              id: 'turn' + (i + 1), question: q.question, answer: '测试回答 ' + (i + 1), status: 'done',
              contextKey: q.attention.key, contextKind: q.attention.kind, contextLabel: q.attention.label, contextDetail: q.attention.detail,
              inspection: q.attention.key.startsWith('java-review:') ? {
                phase: 'done', sequence: 2, reviewCoverage: i === 0
                  ? { total, provided: total - 2, partial: 1, missingPaths: ['demo/LegacyPricing.java'], partialPaths: [file] }
                  : { total, provided: total, partial: 0 },
              } : undefined,
            })) }) }));
          break;
        }
        case 'loadSessionMeta': result = session; break;
        case 'loadSession': result = { ...session, messages: [{ role: 'assistant', id: 'msg', content: '上次讨论的内容', timestamp: 1710000000 }] }; break;
        case 'sessionWorkbenchCapabilities':
          if (!session || params[1] !== session.workingDir) violations.push('wrong workspace');
          result = { status: 'ok', protocolVersion: 1, identity,
            capabilities: { viewMode: 1, windowHandoff: 1, documents: 1, languageServices: 1, terminal: 1, javaReview: 1 } };
          break;
        case 'workbenchWindow':
          result = { status: 'ok', workspace: identity, clientId: workbench.clientId, windowId: workbench.windowId,
            generation: 1, revision: 1, frozen: false, pending: null };
          break;
        case 'javaReview': {
          if (!session || params[1] !== JSON.stringify(identity)) violations.push('review workspace mismatch');
          const request = JSON.parse(params[2]);
          calls.push(session?.id + ':' + request.action);
          if (request.action === 'list') {
            result = { status: 'ok', reviews: session?.id === 'flights'
              ? [{ reviewId: report.reviewId, createdAt: 1710000000, base: report.base.commit, head: report.head.commit,
                  total: report.entries.length, affected: 1 }] : [] };
          } else if (session?.id !== 'flights' || request.reviewId !== report.reviewId) violations.push('wrong report');
          else if (request.action === 'get') result = { status: 'ok', review: report };
          else if (request.action === 'source') {
            const text = source.get((request.side as Side) + '/' + request.file);
            result = text === undefined ? { status: 'error', reasonCode: 'file_missing' } : { status: 'ok', text };
          } else violations.push('unexpected ' + request.action);
          break;
        }
        case 'createSession': case 'sendMessage': case 'composerSubmit': violations.push(method); break;
      }
      ws.send(JSON.stringify({ id, result: result == null ? null : JSON.stringify(result) }));
    });
  });
  await page.goto('/');
  if (width < 700) await page.getByRole('button', { name: '打开会话列表' }).click();
  await expect(activity(page, '走查')).toBeVisible({ timeout: 15000 });
  expect((await activity(page, '走查').boundingBox())!.y).toBeGreaterThan((await activity(page, '扩展').boundingBox())!.y);
  return { calls, violations, questions, reviewId: report.reviewId, total };
}

test.afterEach(async ({ page }) => {
  expect((await page.pageErrors()).map(error => error.message)).toEqual([]);
});

test('a relay joining during a shared local listing supplies its sessions for review', async ({ page }) => {
  const calls: string[] = [];
  let connect: (() => void) | undefined, finish: (() => void) | undefined;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== test.info().project.use.baseURL) return route.abort();
    return url.pathname === '/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }) : route.continue();
  });
  await page.routeWebSocket(/.*/, ws => {
    const relay = new URL(ws.url()).hostname === 'relay.invalid';
    ws.onMessage(raw => {
      const { t, method, id } = JSON.parse(String(raw));
      if (t === 'hello') {
        connect = () => ws.send(JSON.stringify({ t: 'ready' }));
      } else if (method === 'listSessions') {
        calls.push(relay ? 'relay' : 'local');
        if (relay) ws.send(JSON.stringify({ id, result: JSON.stringify([{ ...sessions[0], ownerId: 'tester' }]) }));
        else finish = () => ws.send(JSON.stringify({ id, result: '[]' }));
      } else ws.send(JSON.stringify({ id, result: null }));
    });
  });
  await page.goto('/');
  await page.evaluate(async () => {
    localStorage.setItem('awu.connectionTarget', JSON.stringify({ mode: 'relay', url: 'ws://relay.invalid/session',
      deviceId: 'project-node', token: 'fixture-only', user: { userId: 'tester', username: 'tester', managed: true } }));
    (window as any).routing = await import('/src/api.ts');
  });
  await page.waitForFunction(() => (window as any).routing.getExecutors().some((c: any) => c.connected && c.mode === 'local'));
  await page.evaluate(() => { (window as any).first = (window as any).routing.api.listSessions(); });
  await expect.poll(() => !!connect && !!finish).toBe(true);
  connect!();
  await page.waitForFunction(() => (window as any).routing.getExecutors().some((c: any) => c.connected && c.mode === 'relay'));
  await page.evaluate(() => { (window as any).second = (window as any).routing.api.listSessions(); });
  finish!();
  const lists = await page.evaluate(async () => {
    const { first, second, routing } = window as any;
    const results = await Promise.all([first, second]);
    return results.map(rows => rows.map((row: any) => [row.id, row.execMode, routing.getSessionExecKey(row.id) === row.execKey]));
  });
  expect(lists).toEqual([[['flights', 'relay', true]], [['flights', 'relay', true]]]);
  expect(calls).toEqual(['local', 'relay']);
});

test('review and session tabs stay separate and preserve the draft and diff position', async ({ page }, info) => {
  const { calls, violations } = await mount(page);
  await page.locator('.awu-sidebar').getByText('航班服务', { exact: true }).click();
  const composer = page.locator('.chat-textarea:visible');
  await expect(page.getByText('上次讨论的内容', { exact: true })).toBeVisible();
  await composer.fill('待确认的票价规则');
  await activity(page, '走查').click();
  await expect(selector(page)).toHaveValue('flights');
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '航班服务')).toHaveCount(0);
  await expect(tab(page, '工作总览')).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selector(page).locator('option')).toHaveCount(3);
  await panel(page).getByRole('button', { name: '最近一次走查' }).click();
  await expect(page.locator('.awu-sidebar').getByRole('region', { name: '工程目录' })).toBeVisible();
  const list = directory(page).getByRole('button', { name: /^变更文件 \d+$/ });
  await expect(list).toHaveAttribute('aria-pressed', 'true');
  await expect(directory(page).getByTitle('demo/LegacyPricing.java')).toContainText('删除');
  await expect(directory(page).getByTitle('config/pricing.properties')).toContainText('修改');
  await expect(directory(page).getByTitle(file, { exact: true }).getByTitle('新增 3 行')).toHaveText('+3');
  await expect(directory(page).getByTitle('demo/LegacyPricing.java').getByTitle('删除 1 行')).toHaveText('−1');
  await expect(directory(page).getByTitle('demo/ExportApi.java')).toHaveCount(0);
  await directory(page).getByTitle('demo/LegacyPricing.java').click();
  await expect(base(page)).toContainText('class LegacyPricing');
  await expect(head(page)).toContainText('没有此文件');
  await directory(page).getByTitle(file, { exact: true }).click();
  const changes = panel(page).getByRole('navigation', { name: '当前文件改动' });
  await expect(changes).toContainText('3 处改动');
  await changes.getByRole('button', { name: '下一处改动' }).click();
  await changes.getByRole('button', { name: '下一处改动' }).click();
  await expect(changes).toContainText('2 / 3');
  await page.screenshot({ path: info.outputPath('review-panel.png') });
  await changes.getByRole('button', { name: '上一处改动' }).click();
  await expect(changes).toContainText('1 / 3');
  await head(page).evaluate(el => { el.scrollTop = 1150; });
  await expect.poll(() => base(page).evaluate(el => el.scrollTop)).toBe(1150);
  const reads = [...calls];
  await directory(page).getByRole('button', { name: '工程目录' }).click();
  await expect(directory(page).getByTitle(file, { exact: true })).toHaveAttribute('aria-current', 'page');
  await list.click();
  await expect(directory(page).getByTitle(file, { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1150);
  await page.getByTitle('收起侧栏', { exact: true }).click();
  await expect(directory(page)).toHaveCount(0);
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1150);
  await activity(page, '走查').click();
  await expect(directory(page).getByTitle(file, { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1150);
  await activity(page, 'Session 会话').click();
  await expect(tab(page, '航班服务')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, name)).toHaveCount(0);
  await expect(tab(page, '工作总览')).toBeVisible();
  await expect(directory(page)).toHaveCount(0);
  await expect(panel(page)).toBeHidden();
  await expect(composer).toHaveValue('待确认的票价规则');
  await activity(page, '走查').click();
  await expect(directory(page).getByTitle(file, { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1150);
  expect(calls).toEqual(reads);
  await selector(page).selectOption('payments');
  await expect(panel(page, '走查 · 支付接口')).toBeVisible();
  await expect(selector(page)).toHaveValue('payments');
  await expect(directory(page)).toHaveCount(0);
  await expect(panel(page, '走查 · 支付接口').getByRole('button', { name: '开始分析' })).toBeEnabled();
  await expect(page.getByRole('tablist', { name: '走查标签页' }).getByRole('tab')).toHaveCount(2);
  await activity(page, 'Session 会话').click();
  await expect(tab(page, '航班服务')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '支付接口')).toHaveCount(0);
  await expect(composer).toHaveValue('待确认的票价规则');
  await activity(page, '走查').click();
  await expect(selector(page)).toHaveValue('payments');
  await tab(page, '走查 · 支付接口').press('ArrowRight');
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, name)).toHaveCount(1);
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1150);
  expect(calls).toEqual([...reads, 'payments:list']);
  await page.screenshot({ path: info.outputPath('review-tabs.png') });
  await page.getByRole('button', { name: '关闭' + name }).click();
  await expect(tab(page, '走查 · 支付接口')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '航班服务')).toHaveCount(0);
  await page.getByRole('button', { name: '关闭走查 · 支付接口' }).click();
  await expect(tab(page, '航班服务')).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveValue('待确认的票价规则');
  await expect(tab(page, name)).toHaveCount(0);
  expect(violations).toEqual([]);
});

test('one global Thoughts thread follows the report across files, respects pinning, and leaves chat separate', async ({ page }, info) => {
  const { calls, violations, questions, reviewId, total } = await mount(page, 1640);
  await page.locator('.awu-sidebar').getByText('航班服务', { exact: true }).click();
  await activity(page, '走查').click();
  await panel(page).getByRole('button', { name: '最近一次走查' }).click();
  await directory(page).getByTitle(file, { exact: true }).click();
  await panel(page).getByRole('button', { name: '下一处改动' }).click();
  const reads = [...calls];
  await openThoughts(page);
  const side = thoughts(page);
  await expect(side).toHaveCount(1);
  await expect(side).toContainText('Diff · 改动后 L5 · FareRules.fareZone1');
  await side.getByTitle('停靠到右侧分屏').click();
  await side.getByText(/查看走查片段/).click();
  await expect(side.locator('pre')).toContainText('minimum = 80;');
  await side.getByText(/查看走查片段/).click();
  await side.getByRole('textbox').fill('最低票价改了吗？');
  await panel(page).getByRole('button', { name: '下一处改动' }).click();
  await expect(side).toContainText('Diff · 改动后 L70 · FareRules.fareZone14');
  await expect(side.getByRole('textbox')).toHaveValue('最低票价改了吗？');
  await side.getByRole('button', { name: '固定注意力' }).click();
  await panel(page).getByRole('button', { name: '上一处改动' }).click();
  expect(questions).toHaveLength(0);
  expect(calls).toEqual(reads);
  await side.getByRole('button', { name: '发送', exact: true }).click();
  await expect(side).toContainText('测试回答 1');
  const coverage = side.getByText(`已提供 ${total - 2}/${total} 个文件的差异 · 其中 1 个为节选 · 2 个未提供`);
  await coverage.click();
  await expect(side.getByText('demo/LegacyPricing.java', { exact: true })).toBeVisible();
  await expect(side.getByText('另有 1 个文件未列出')).toBeVisible();
  await expect(side.getByText(`完整差异 ${total - 3} 个`)).toBeVisible();
  await expect(side).not.toContainText('查询来源 · 未记录');
  await coverage.click();
  expect(questions).toHaveLength(1);
  expect(questions[0]).toMatchObject({ session: 'flights', question: '最低票价改了吗？',
    attention: { key: 'java-review:' + reviewId, sessionId: 'flights', workingDir: sessions[0].workingDir,
      kind: 'file', detail: expect.stringContaining('改动后 L70') } });
  expect(questions[0].attention.content).toContain('− L70         int minimum = 60;');
  expect(questions[0].attention.content).toContain('+ L70         int minimum = 80;');
  await side.getByRole('button', { name: '解除固定' }).click();
  await expect(side).toContainText('Diff · 改动后 L5 · FareRules.fareZone1');
  await page.screenshot({ path: info.outputPath('review-thoughts.png') });
  await directory(page).getByTitle('config/pricing.properties').click();
  await expect(side).toContainText('走查 · pricing.properties');
  await expect(side.locator('pre')).toContainText('currency=CNY');
  await expect(side).toContainText('测试回答 1');
  await side.getByRole('textbox').fill('币种呢？');
  await side.getByRole('textbox').press('Enter');
  await expect(side).toContainText('测试回答 2');
  await expect(side.getByText(`已提供 ${total}/${total} 个文件的差异`, { exact: true })).toBeVisible();
  expect(questions[1].attention.key).toBe(questions[0].attention.key);
  expect(questions[1].attention.content).not.toContain('minimum');
  await activity(page, 'Session 会话').click();
  await expect(side.getByLabel('切换俺寻思的注意力线程')).toHaveValue('session');
  await expect(side.locator('pre')).toHaveCount(0);
  await expect(side).not.toContainText('测试回答 1');
  await activity(page, '走查').click();
  await expect(side).toContainText('测试回答 2');
  await selector(page).selectOption('payments');
  await expect(side.getByLabel('切换俺寻思的注意力线程')).toHaveValue('review:payments');
  await expect(side.locator('pre')).toHaveCount(0);
  await expect(side).not.toContainText('测试回答 2');
  expect(calls).not.toContain('flights:assistant');
  expect(questions).toHaveLength(2);
  expect(violations).toEqual([]);
});

test('detached Thoughts follows the selected review and drops the excerpt on session change', async ({ page }) => {
  const { questions, violations } = await mount(page);
  await activity(page, '走查').click();
  await selector(page).selectOption('flights');
  await panel(page).getByRole('button', { name: '最近一次走查' }).click();
  await directory(page).getByTitle(file, { exact: true }).click();
  await openThoughts(page);
  const popup = page.waitForEvent('popup');
  await thoughts(page).getByRole('button', { name: /分离/ }).click();
  const child = await popup;
  const side = thoughts(child);
  await expect(thoughts(page)).toHaveCount(0);
  await expect(side).toContainText('走查 · FareRules.java');
  await expect(side.getByRole('textbox')).toBeEnabled();
  await panel(page).getByRole('button', { name: '下一处改动' }).click();
  await expect(side).toContainText('Diff · 改动后 L5');
  await panel(page).getByRole('button', { name: '处理流' }).click();
  await expect(side).toContainText('处理流 · 改动后 L5');
  await expect(side.locator('pre')).toContainText('L5         int minimum = 80;');
  await expect(side.locator('pre')).not.toContainText('L5         int minimum = 60;');
  await directory(page).getByTitle('demo/LegacyPricing.java', { exact: true }).click();
  await expect(side).toContainText('走查 · LegacyPricing.java');
  await panel(page).getByRole('button', { name: '改动前' }).click();
  await expect(side.locator('pre')).toContainText('class LegacyPricing');
  await selector(page).selectOption('payments');
  await expect(side).toContainText('Session · 支付接口');
  await expect(side.locator('pre')).toHaveCount(0);
  await expect(side).not.toContainText('LegacyPricing');
  expect(await child.pageErrors()).toEqual([]);
  await child.close();
  expect(questions).toEqual([]);
  expect(violations).toEqual([]);
});

test('read-only trials reuse the review tab and leave the full review at its previous location', async ({ page }) => {
  const { calls, violations } = await mount(page);
  const review = panel(page);
  const trial = async () => {
    await page.getByRole('button', { name: '更多输入工具', exact: true }).click();
    await page.getByRole('dialog', { name: '更多输入工具' }).getByRole('button', { name: '试用新版' }).click();
    await page.getByRole('dialog', { name: '开发版试用' }).getByRole('button', { name: '只读试用走查' }).click();
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(review.getByRole('heading', { name: /Java 走查.*只读/ })).toBeVisible();
    await expect(review.getByRole('button', { name: '开始分析' })).toHaveCount(0);
    await review.getByRole('button', { name: '查看最近一次走查' }).click();
    await expect(review.getByRole('button', { name: '切换报告' })).toBeVisible();
    await expect(review.getByRole('button', { name: /版本与历史|开始分析|问 AI/ })).toHaveCount(0);
    await openThoughts(page);
    await expect(thoughts(page).getByLabel('切换俺寻思的注意力线程')).toHaveValue('review:flights');
    await expect(thoughts(page).locator('pre')).toHaveCount(0);
    await thoughts(page).getByTitle('收起俺寻思').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(directory(page)).toHaveCount(1);
  };
  await page.locator('.awu-sidebar').getByText('航班服务', { exact: true }).click();
  await trial();
  expect(calls.filter(action => action === 'flights:list')).toHaveLength(1);
  await activity(page, '走查').click();
  await expect(review.getByRole('button', { name: '开始分析' })).toBeEnabled();
  await review.getByRole('button', { name: '最近一次走查' }).click();
  await directory(page).getByTitle(file, { exact: true }).click();
  await expect(review.getByRole('button', { name: '问 AI' })).toHaveCount(0);
  await expect(head(page)).toContainText('fareZone1');
  await head(page).evaluate(el => { el.scrollTop = 1350; });
  await expect.poll(() => base(page).evaluate(el => el.scrollTop)).toBe(1350);
  await activity(page, 'Session 会话').click();
  await trial();
  await directory(page).getByTitle(file, { exact: true }).click();
  await expect(head(page)).toBeVisible();
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBeLessThan(1350);
  const reads = [...calls];
  await activity(page, '走查').click();
  await expect(review.getByRole('button', { name: '版本与历史' })).toBeVisible();
  await expect(tab(page, name)).toHaveCount(1);
  await expect(directory(page).getByTitle(file, { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => head(page).evaluate(el => el.scrollTop)).toBe(1350);
  expect(calls).toEqual(reads);
  expect(violations).toEqual([]);
});

test('revealing private reviews keeps the chat focused until explicitly entering review', async ({ page }) => {
  const { calls, violations } = await mount(page);
  const privacy = page.getByRole('switch', { name: '显示私密 Session' });
  await privacy.click();
  await page.locator('.awu-sidebar').getByText('个人实验', { exact: true }).click();
  await activity(page, '走查').click();
  await expect(panel(page, '走查 · 个人实验')).toBeVisible();
  await activity(page, 'Session 会话').click();
  await privacy.click();
  await expect(tab(page, '走查 · 个人实验')).toHaveCount(0);
  await expect(panel(page, '走查 · 个人实验')).toBeHidden();
  await privacy.click();
  await expect(tab(page, '走查 · 个人实验')).toHaveCount(0);
  await expect(tab(page, '工作总览')).toHaveAttribute('aria-selected', 'true');
  await activity(page, '走查').click();
  await expect(tab(page, '走查 · 个人实验')).toHaveAttribute('aria-selected', 'true');
  await expect(selector(page)).toHaveValue('private');
  await expect.poll(() => calls).toEqual(['private:list']);
  expect(violations).toEqual([]);
});

test('a restored review loads only the active session and never starts a new analysis', async ({ page }) => {
  const { calls, violations } = await mount(page);
  await activity(page, '走查').click();
  await selector(page).selectOption('payments');
  await expect(panel(page, '走查 · 支付接口').getByRole('button', { name: '开始分析' })).toBeEnabled();
  await selector(page).selectOption('flights');
  await expect(panel(page).getByRole('button', { name: '最近一次走查' })).toBeVisible();
  calls.length = 0;
  await page.reload();
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
  await expect(selector(page)).toHaveValue('flights');
  await expect(panel(page).getByRole('button', { name: '最近一次走查' })).toBeVisible();
  await expect(tab(page, '走查 · 支付接口')).toHaveAttribute('aria-selected', 'false');
  expect(calls).toEqual(['flights:list']);
  await tab(page, '走查 · 支付接口').click();
  await activity(page, 'Session 会话').click();
  await expect(tab(page, '工作总览')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, name)).toHaveCount(0);
  await page.reload();
  await expect(tab(page, '工作总览')).toHaveAttribute('aria-selected', 'true');
  await activity(page, '走查').click();
  await expect(selector(page)).toHaveValue('payments');
  expect(violations).toEqual([]);
});

test('narrow windows can open a review without a preselected chat', async ({ page }) => {
  const { violations } = await mount(page, 390);
  await activity(page, '走查').click();
  await expect(tab(page, '工作总览')).toHaveCount(0);
  await selector(page).selectOption('flights');
  await panel(page).getByRole('button', { name: '最近一次走查' }).click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await panel(page).getByRole('button', { name: /^变更 \d+$/ }).click();
  await expect(directory(page)).toBeVisible();
  await expect(directory(page).getByRole('button', { name: /^变更文件 \d+$/ })).toHaveAttribute('aria-pressed', 'true');
  await directory(page).getByTitle(file, { exact: true }).click();
  await expect(directory(page)).toBeHidden();
  await expect(head(page)).toBeVisible();
  expect(await panel(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await openThoughts(page);
  await expect(thoughts(page)).toContainText('走查 · FareRules.java');
  await expect(thoughts(page).getByRole('textbox')).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('narrow-thoughts.png') });
  expect(violations).toEqual([]);
});
