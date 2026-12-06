import { expect, test } from '@playwright/test';

for (const composer of ['chat', 'advanced']) test(`${composer}: 引用执行节点的原生 Codex 会话`, async ({ page }) => {
  const id = '12345678-1111-2222-3333-444444444444';
  await page.routeWebSocket(/.*/, socket => socket.onMessage(msg =>
    socket.send(JSON.stringify({ id: JSON.parse(String(msg)).id, result: null }))));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<div id="root"></div><script>window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' });
    return route.continue();
  });
  await page.goto('/');
  await page.evaluate(async ({ composer, id }) => {
    const { api } = await import('/src/api.ts');
    if (composer === 'chat') {
      const { mountPrivacyFixture } = await import('/tests/engine/session-privacy-harness.tsx');
      mountPrivacyFixture();
    } else {
      const { React, createRoot } = await import('/tests/engine/react-harness.ts');
      const { AdvancedPromptTextarea } = await import('/src/components/AdvancedPromptTextarea.tsx');
      function Prompt() {
        const [value, set] = React.useState('');
        return React.createElement(AdvancedPromptTextarea, { value, onValueChange: set, sessionId: 'b', execKey: 'node-b' });
      }
      createRoot(document.getElementById('root')!).render(React.createElement(Prompt));
    }
    api.listDirectory = async () => [];
    api.listCodexSessionRefs = async (sid, node, query) => {
      if (sid !== 'b' || node !== 'node-b') throw Error('错误的节点或会话');
      if (query === '离线') throw Error('offline');
      return !query || '设计'.includes(query) ? [{ id, title: '设计记录', cwd: '/work' }] : [];
    };
  }, { composer, id });
  if (composer === 'chat') await page.locator('[aria-haspopup="menu"]').getByText('公开 B', { exact: true }).click();
  const input = composer === 'chat' ? page.locator('.chat-textarea:visible') : page.getByRole('textbox');
  const picker = page.getByRole(composer === 'chat' ? 'dialog' : 'listbox', { name: '引用本机 Codex 会话' });
  await input.fill('核对 @');
  await page.getByRole('button', { name: 'Codex 会话', exact: true }).click();
  await expect(input).toHaveValue('核对 @CODEXSESSION:');
  await expect(picker).toContainText('设计记录');
  await input.fill('核对 @codexsession:设计');
  await expect(picker).toContainText('设计记录');
  await input.press('Enter');
  await expect(input).toHaveValue(`核对 @CODEXSESSION:${id} `);
  await expect(picker).toBeHidden();
  await input.fill('@CODEXSESSION:离线');
  await expect(picker).toContainText('没有可引用的匹配 Codex 会话');
  await input.press('Escape');
  await expect(picker).toBeHidden();
  await expect(input).toHaveValue('@CODEXSESSION:离线');
});
