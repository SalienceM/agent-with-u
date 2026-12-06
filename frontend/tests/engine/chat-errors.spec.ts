import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><div id="root"></div>
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
    return route.continue();
  });
  await page.goto('/');
  await page.evaluate(async () => {
    const mod = await import('/tests/engine/chat-errors-harness.ts');
    const { React, createRoot, MessageBubble, processStreamDelta, buildStreamingMessage } = mod;
    mod.clearAllStreamStates();
    const root = createRoot(document.getElementById('root')!);
    (window as any).errorsFixture = { mod, render(message: any, props = {}) {
      root.render(React.createElement(MessageBubble, { message, renderMarkdown: true, ...props }));
    }, send(type: string, extra = {}) {
      const { state } = processStreamDelta('fixture', { sessionId: 'fixture', messageId: 'm', type, ...extra });
      const message = buildStreamingMessage(state, { id: 'm', role: 'assistant', content: '', timestamp: 1 });
      this.render(message); return message;
    } };
  });
});

test('partial Markdown cannot swallow error; done and saved reload preserve it', async ({ page }) => {
  const message = await page.evaluate(() => {
    const fixture = (window as any).errorsFixture;
    fixture.send('text_delta', { text: '```sql\nCANCE' });
    fixture.send('error', { error: 'Harness stream_gap：回复不完整。' });
    return fixture.send('done');
  });
  expect(message.content).toBe('```sql\nCANCE');
  expect(message.streaming).toBe(false);
  await expect(page.getByRole('alert')).toContainText('stream_gap');
  await expect(page.locator('.msg-content [role="alert"]')).toHaveCount(0);
  await page.evaluate(message => {
    const fixture = (window as any).errorsFixture;
    fixture.mod.clearAllStreamStates();
    fixture.render({ ...message, contentBlocks: undefined });
  }, message);
  await expect(page.getByRole('alert')).toContainText('回复不完整');
});

for (const count of [9, 100]) test(`lazy tool activity retains ${count} results and keyboard selection`, async ({ page }) => {
  const saved = await page.evaluate(n => {
    const f = (window as any).errorsFixture;
    for (let i = 0; i < n; i++) {
      const id = 'tool-' + i;
      f.send('tool_start', { toolCall: { id, name: 'PowerShell', input: 'input-' + i } });
      if (i < n - 1) f.send('tool_result', { toolCall: {
        id, status: i === 1 ? 'error' : 'done', output: 'output-' + i, duration: 42,
      } });
    }
    return f.send('tool_input', { toolCall: { id: 'tool-' + (n - 1), inputDelta: '-part' } });
  }, count);
  const group = page.locator('[data-tool-activity]');
  const summary = group.getByRole('button').first();
  await expect(group).toHaveCount(1);
  await expect(summary).toContainText(count + ' 次');
  const shortcut = group.getByRole('button', { name: '1 失败，查看第一条失败记录' });
  await expect(shortcut).toBeVisible();
  await expect(summary).toContainText('1 运行中');
  const toggles = group.locator('button[aria-expanded]');
  await expect(toggles).toHaveCount(1);
  await expect(group.locator('pre')).toHaveCount(0);
  await summary.focus();
  await summary.press('Enter');
  await expect(toggles).toHaveCount(count + 1);
  await expect(group.locator('pre')).toHaveCount(0);
  const failed = toggles.nth(2);
  await failed.press('Space');
  await expect(group.locator('pre')).toHaveText(['input-1', 'output-1']);
  await expect(failed).toBeFocused();
  const last = group.getByRole('button').last();
  await last.press('Enter');
  await expect(group.locator('pre')).toHaveText(['input-' + (count - 1) + '-part']);
  await page.evaluate(n => (window as any).errorsFixture.send('tool_input', {
    toolCall: { id: 'tool-' + (n - 1), inputDelta: '-more' },
  }), count);
  await expect(group.locator('pre')).toHaveText(['input-' + (count - 1) + '-part-more']);
  await summary.press('Enter');
  await expect(summary).toBeFocused();
  await expect(group.locator('pre')).toHaveCount(0);
  await shortcut.press('Enter');
  await expect(failed).toBeFocused();
  await expect(group.locator('pre')).toHaveText(['input-1', 'output-1']);
  await summary.click();
  const final = await page.evaluate(n => {
    const f = (window as any).errorsFixture;
    f.send('tool_result', { toolCall: { id: 'tool-' + (n - 1), output: 'last result', status: 'done' } });
    f.send('error', { error: '轮次错误' });
    return f.send('done');
  }, count);
  expect(final.toolCalls.map((tool: { id: string }) => tool.id)).toEqual(saved.toolCalls.map((tool: { id: string }) => tool.id));
  await expect(page.getByRole('alert')).toContainText('轮次错误');
  await expect(toggles).toHaveCount(1);
  await expect(summary).toContainText((count - 1) + ' 成功');
  await page.evaluate(message => {
    const f = (window as any).errorsFixture;
    f.mod.clearAllStreamStates();
    f.render({ ...message, contentBlocks: undefined });
  }, final);
  await expect(summary).toContainText(count + ' 次');
  await summary.click();
  await last.click();
  await expect(group.locator('pre').last()).toHaveText('last result');
  const exported = await page.evaluate(message => {
    const f = (window as any).errorsFixture;
    return { json: JSON.parse(f.mod.messagesToJson([message]))[0], markdown: f.mod.messagesToMarkdown([message]) };
  }, final);
  expect(exported.json.toolCalls).toEqual(final.toolCalls);
  expect(exported.json.contentBlocks).toEqual(final.contentBlocks);
  expect(exported.markdown).toContain('Assistant');
});

test('error-only reply remains visible and recoverable error does not end the stream', async ({ page }) => {
  const active = await page.evaluate(() => (window as any).errorsFixture.send('error', { error: '<img src=x onerror=alert(1)>' }));
  expect(active.streaming).toBe(true);
  await expect(page.getByRole('alert')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.getByRole('alert').locator('img')).toHaveCount(0);
  await page.evaluate(() => (window as any).errorsFixture.send('done'));
  await expect(page.getByRole('alert')).toBeVisible();
});

test('one appended text block triggers one parse, legacy history uses the last text slot', async ({ page }) => {
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    const parse = f.mod.marked.parse;
    f.parsed = [];
    f.mod.marked.parse = (source: string, ...args: unknown[]) => {
      f.parsed.push(source);
      return parse.call(f.mod.marked, source, ...args);
    };
    f.parts = ['first', 'second', 'third'];
    f.renderParts = () => f.render({ id: 'm', role: 'assistant', content: f.parts.join(''), streaming: true,
      contentBlocks: f.parts.map((text: string) => ({ type: 'text', text })) });
    f.renderParts();
  });
  await expect(page.locator('.msg-content')).toHaveText(['first', 'second', 'third']);
  expect(await page.evaluate(() => (window as any).errorsFixture.parsed)).toEqual(['first', 'second', 'third']);
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.parsed = []; f.parts[2] += ' tail'; f.renderParts();
  });
  await expect(page.locator('.msg-content').last()).toHaveText('third tail');
  expect(await page.evaluate(() => (window as any).errorsFixture.parsed)).toEqual(['third tail']);
  await page.evaluate(() => (window as any).errorsFixture.render({ id: 'old', role: 'assistant', content: 'legacy content',
    contentBlocks: [{ type: 'text' }, { type: 'text' }] }));
  await expect(page.locator('.msg-content')).toHaveText(['legacy content']);
});

test('new calls preserve selection while text and identity delimit tool groups', async ({ page }) => {
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.send('tool_start', { toolCall: { id: 'one', name: 'Read', input: 'first input' } });
    f.send('tool_result', { toolCall: { id: 'one', output: 'first output' } });
  });
  const groups = page.locator('[data-tool-activity]');
  await groups.first().getByRole('button').click();
  const firstRow = groups.first().getByRole('button').nth(1);
  await expect(firstRow).toHaveAttribute('aria-expanded', 'true');
  await expect(groups.first().locator('pre')).toHaveText(['first input', 'first output']);
  await firstRow.focus();
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.send('tool_start', { toolCall: { id: 'two', name: 'Write' } });
    f.send('text_delta', { text: 'separate groups' });
    f.send('tool_start', { toolCall: { id: 'three', name: 'Read' } });
    f.snapshot = f.send('done');
  });
  await expect(groups).toHaveCount(2);
  await expect(firstRow).toBeFocused();
  await expect(groups.first()).toContainText('工具活动');
  await expect(groups.first().locator('pre')).toHaveText(['first input', 'first output']);
  await expect(groups.last().getByRole('button')).toHaveCount(1);
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.render(f.snapshot, { executor: 'new-node' });
  });
  await expect(groups.first().getByRole('button')).toHaveCount(1);
});

test('diagnostics survive stream handoff but cannot leak to another node or new reply', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { mod } = (window as any).errorsFixture;
    mod.configureStreamIdentity((session: string, executor = 'local') => `${executor}:${session}`);
    const state = mod.processStreamDelta('s', { executor: 'node-a', messageId: 'm', type: 'error', error: 'DSH failure' }).state;
    const saved = JSON.parse(JSON.stringify(state));
    mod.clearAllStreamStates();
    mod.restoreStreamState('s', saved, 'node-a');
    const restored = mod.getStreamState('s', 'node-a').error;
    const other = mod.getStreamState('s', 'node-b').error;
    const next = mod.processStreamDelta('s', { executor: 'node-a', messageId: 'new', type: 'text_delta', text: 'next reply' }).state.error;
    return { restored, other, next };
  });
  expect(result).toEqual({ restored: 'DSH failure', other: '', next: '' });
});

test('Codex dispatch and children retain their own status through root output and history', async ({ page }) => {
  const live = await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.send('tool_start', { toolCall: { id: 's', name: 'spawnAgent', subagent: { codexRole: 'action' } } });
    f.send('subagent_start', { subagent: { parentToolUseId: 'a', codexRole: 'agent', taskId: 'alpha', status: 'running' } });
    f.send('tool_result', { toolCall: { id: 's', status: 'done', output: 'alpha' } });
    f.send('text_delta', { text: 'First' });
    f.send('subagent_start', { subagent: { parentToolUseId: 'b', codexRole: 'agent', taskId: 'beta', status: 'pendingInit' } });
    f.send('text_delta', { text: ' paragraph' });
    f.send('tool_start', { toolCall: { id: 'w', name: 'wait', input: 'alpha, beta', subagent: { codexRole: 'action' } } });
    f.send('tool_start', { toolCall: { id: 'c', name: 'commandExecution' } });
    f.send('tool_result', { toolCall: { id: 'c', status: 'done' } });
    return f.send('tool_result', { toolCall: { id: 'unmatched', status: 'done' } });
  });
  expect(live.contentBlocks.filter((b: any) => b.type === 'text')).toEqual([{ type: 'text', text: 'First paragraph' }]);
  await expect(page.locator('summary').filter({ hasText: '派发子代理' })).toContainText('已完成');
  await expect(page.locator('summary').filter({ hasText: 'alpha' })).toContainText('运行中');
  await expect(page.locator('summary').filter({ hasText: '等待子代理' })).toContainText('进行中');
  const saved = await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.send('tool_result', { toolCall: { id: 'w', status: 'interrupted' } });
    const terminal = { parentToolUseId: 'a', codexRole: 'agent', taskId: 'alpha', status: 'errored' };
    f.send('subagent_done', { subagent: terminal });
    f.send('subagent_done', { subagent: terminal });
    return f.send('done');
  });
  expect(saved.toolCalls.map((tc: any) => tc.status)).toEqual(['done', 'errored', 'pendingInit', 'interrupted', 'done']);
  await expect(page.locator('summary').filter({ hasText: '等待子代理' })).toContainText('已中断');
  await expect(page.locator('summary').filter({ hasText: 'alpha' })).toContainText('失败');
  await page.evaluate(message => {
    const f = (window as any).errorsFixture;
    f.mod.clearAllStreamStates();
    f.render({ ...message, contentBlocks: undefined });
  }, saved);
  await expect(page.locator('summary').filter({ hasText: 'beta' })).toContainText('最后观测为等待启动');
});

test('old Codex activity cards show the recorded native outcome', async ({ page }) => {
  await page.evaluate(() => (window as any).errorsFixture.render({ id: 'old', role: 'assistant', content: '', timestamp: 1,
    toolCalls: [{ name: '子代理活动', status: 'done',
      output: JSON.stringify({ agentThreadId: 'alpha', agentPath: '/root/alpha', kind: 'interrupted' }) },
    { name: '子代理活动', status: 'done', output: JSON.stringify({
      tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['beta'], agentsStates: { beta: { status: 'running' } },
    }) }] }));
  await expect(page.locator('summary').filter({ hasText: '/root/alpha' })).toContainText('已中断');
  const spawn = page.locator('details').filter({ hasText: '派发子代理' });
  await expect(spawn.locator('summary')).toContainText('已完成');
  await spawn.locator('summary').click();
  await expect(spawn).toContainText('beta · 运行中');
});

test('child drawer switches target, keeps drafts and distinguishes parent relay from interrupt', async ({ page }) => {
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.writes = [];
    f.mod.api.codexChildPanel = async (session: string, node: string, msg: string, root: string, child: string, control: any) => {
      if (control) {
        f.writes.push({ session, node, msg, root, child, ...control });
        return { status: 'ok' };
      }
      return { status: 'ok', task: 'Review ' + child, timeline: [{ id: 'tool', name: 'commandExecution', detail: 'check ' + child }],
        result: 'Result ' + child, controlTurn: 'turn-' + child, canInterrupt: true, canSend: child === 'a',
        relayPath: child === 'b' ? '/root/b' : '' };
    };
    f.message = { id: 'm', role: 'assistant', content: 'Main answer', timestamp: 1, streaming: true,
      toolCalls: ['a', 'b'].map(id => ({ id: 'codex-agent:r:' + id, name: '子代理', status: 'running',
        subagent: { codexRole: 'agent', taskId: id, agentPath: '/root/' + id } })) };
    f.props = { sessionId: 'session', executor: 'node' };
    f.render(f.message, f.props);
  });
  await page.getByRole('button', { name: /子代理 · \/root\/b/ }).click();
  const dialog = page.getByRole('dialog', { name: '本轮子代理' });
  await expect(dialog).toContainText('Review b');
  await dialog.locator('summary').filter({ hasText: '执行命令' }).click();
  await expect(dialog).toContainText('check b');
  await dialog.getByRole('textbox').fill('draft b');
  await dialog.getByRole('button', { name: /\/root\/a/ }).click();
  await expect(dialog).toContainText('Review a');
  await expect(dialog).not.toContainText('Result b');
  await expect(dialog.getByRole('textbox')).toHaveValue('');
  await dialog.getByRole('button', { name: '中断此代理' }).click();
  await expect(dialog).toContainText('已受理中断');
  await dialog.getByRole('button', { name: /\/root\/b/ }).click();
  await expect(dialog.getByRole('textbox')).toHaveValue('draft b');
  await dialog.getByRole('button', { name: '请主代理转发' }).click();
  await expect(dialog).toContainText('主代理已接收转发请求，子代理收件待确认');
  const writes = await page.evaluate(() => (window as any).errorsFixture.writes);
  expect(writes.map((w: any) => [w.node, w.root, w.child, w.turn, w.action, w.text])).toEqual([
    ['node', 'r', 'a', 'turn-a', 'interrupt', ''], ['node', 'r', 'b', 'turn-b', 'relay', 'draft b'],
  ]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.render({ ...f.message, streaming: false }, f.props);
  });
  await page.getByRole('button', { name: '本轮子代理 ›' }).click();
  await expect(dialog).toContainText('历史记录 · 只读');
  await expect(dialog.getByRole('button', { name: '中断此代理' })).toHaveCount(0);
  await expect(page.locator('.message-bubble-wrapper')).not.toContainText('Result b');
});

test('child results and progress display file citations while command output and assignments stay verbatim', async ({ page }) => {
  const path = 'C:/示例/' + '很长的合成目录/'.repeat(35) + '营收分析.xlsx';
  const source = `:codex-file-citation{path="${path}" artifact_kind="workbook" purpose="source" sheet="1" range="A9:G9"}`;
  const output = ':codex-file-citation{path="C:/示例/核对结果.xlsx" purpose="output"}';
  await page.evaluate(({ source, output }) => {
    const fixture = (window as any).errorsFixture;
    fixture.mod.api.codexChildPanel = async () => ({
      status: 'ok', task: '请检查 ' + output, result: '证据见 ' + source + '，已核对。',
      timeline: [
        { id: 'progress', name: 'agentMessage', detail: '**已写入** ' + output },
        { id: 'tool', name: 'commandExecution', detail: output },
      ],
    });
    fixture.render({ id: 'm', role: 'assistant', content: '主代理答复', timestamp: 1,
      toolCalls: [{ id: 'codex-agent:turn:child', name: '子代理', status: 'completed',
        subagent: { codexRole: 'agent', taskId: 'child' } }] }, { sessionId: 'session', executor: 'node' });
  }, { source, output });
  await page.getByRole('button', { name: '本轮子代理 ›' }).click();
  const dialog = page.getByRole('dialog', { name: '本轮子代理' });
  const result = dialog.locator('section').filter({ has: page.getByRole('heading', { name: '结果', exact: true }) });
  await expect(result).toContainText('营收分析.xlsx');
  await expect(result).toContainText('A9:G9');
  await expect(result).toContainText('，已核对。');
  await expect(result).not.toContainText(':codex-file-citation');
  await expect(dialog.getByText('请检查 ' + output, { exact: true })).toBeVisible();
  const progress = dialog.locator('details').filter({ has: page.getByText('进度消息', { exact: true }) });
  await progress.locator('summary').click();
  await expect(progress.locator('pre')).toContainText('**已写入**');
  await expect(progress.locator('pre')).toContainText('核对结果.xlsx');
  await expect(progress.locator('pre')).not.toContainText(':codex-file-citation');
  const command = dialog.locator('details').filter({ has: page.getByText('执行命令', { exact: true }) });
  await command.locator('summary').click();
  await expect(command.locator('pre')).toHaveText(output);
  await expect(dialog.getByRole('link')).toHaveCount(0);
});

test('child drawer inherits the chat theme and fits long agent names and tasks on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => {
    const host = document.getElementById('root')!;
    host.className = 'app-root';
    host.style.setProperty('--theme-input-bg', '#202633');
    host.style.setProperty('--theme-text', '#e1e7ef');
    const fixture = (window as any).errorsFixture;
    fixture.mod.api.codexChildPanel = async () => ({
      status: 'ok', task: 'a'.repeat(2000) + ' END', relayPath: '/root/reviewer', controlTurn: 'turn',
    });
    fixture.render({ id: 'm', role: 'assistant', content: 'Main answer', timestamp: 1, streaming: true,
      toolCalls: ['a', 'b', 'c'].map(id => ({ id: 'codex-agent:r:' + id, name: '子代理', status: 'running',
        subagent: { codexRole: 'agent', taskId: id, agentPath: '/root/' + 'long-agent-name-'.repeat(4) + id } })) },
    { sessionId: 'session', executor: 'node' });
  });
  const trigger = page.getByRole('button', { name: '本轮子代理 ›' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '本轮子代理' });
  const nav = dialog.getByRole('navigation', { name: '切换子代理' });
  expect(await nav.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const editor = dialog.getByRole('textbox');
  await expect(editor).toHaveCSS('background-color', 'rgb(32, 38, 51)');
  await expect(editor).toHaveCSS('color', 'rgb(225, 231, 239)');
  await page.locator('.app-root').evaluate(el => el.style.setProperty('--theme-input-bg', '#fafbfc'));
  await expect(editor).toHaveCSS('background-color', 'rgb(250, 251, 252)');
  await expect(dialog).not.toContainText('当前没有可控制的子轮');
  await expect(dialog).not.toContainText(' END');
  await dialog.getByRole('button', { name: '查看全文' }).click();
  await expect(dialog).toContainText(' END');
  await expect(editor).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: '请主代理转发' })).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('late child reads, uncertain controls and legacy cards stay scoped', async ({ page }) => {
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.attempts = [];
    f.mod.api.codexChildPanel = async (...args: any[]) => {
      if (args[5]) { f.attempts.push(args[5].requestId); throw Error('lost'); }
      if (args[4] === 'a') return await new Promise(resolve => { f.finish = resolve; });
      return { status: 'ok', task: 'Task B', canSend: true, controlTurn: 'B' };
    };
    f.props = { sessionId: 's', executor: 'node' };
    f.render({ id: 'm', role: 'assistant', content: 'answer', timestamp: 1, streaming: true,
      toolCalls: ['a', 'b'].map(id => ({ id: 'codex-agent:turn:' + id, name: '子代理', status: 'running',
        subagent: { codexRole: 'agent', taskId: id } })) }, f.props);
  });
  await page.getByRole('button', { name: /子代理 · a/ }).click();
  const dialog = page.getByRole('dialog', { name: '本轮子代理' });
  await dialog.getByRole('button', { name: 'b · 运行中' }).click();
  await expect(dialog).toContainText('Task B');
  await page.evaluate(() => (window as any).errorsFixture.finish({ status: 'ok', task: 'wrong target' }));
  await expect(dialog).not.toContainText('wrong target');
  await dialog.getByRole('textbox').fill('keep this');
  await dialog.getByRole('button', { name: '发送消息' }).click();
  await expect(dialog).toContainText('回执未确认');
  await expect(dialog.getByRole('textbox')).toHaveValue('keep this');
  expect(await page.evaluate(() => (window as any).errorsFixture.attempts.length)).toBe(1);
  await dialog.getByRole('button', { name: '发送消息' }).click();
  const attempts = await page.evaluate(() => (window as any).errorsFixture.attempts);
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  await page.evaluate(() => {
    const f = (window as any).errorsFixture;
    f.render({ id: 'old', role: 'assistant', content: '', timestamp: 1, toolCalls: [{ name: '子代理活动',
      status: 'done', output: JSON.stringify({ agentThreadId: 'oldchild', kind: 'completed' }) }] }, f.props);
  });
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: /子代理 · oldchild/ }).click();
  await expect(dialog).toContainText('旧记录仅保存了状态卡片');
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
});
