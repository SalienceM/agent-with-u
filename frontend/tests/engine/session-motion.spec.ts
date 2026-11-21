import { expect, test } from '@playwright/test';

for (const motion of ['reduce', 'no-preference'] as const) {
  test(`running tool and sidebar indicators advance until completion (${motion})`, async ({ page, baseURL }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await page.routeWebSocket(/.*/, socket => socket.onMessage(message => {
      const { id } = JSON.parse(String(message));
      socket.send(JSON.stringify({ id, result: null }));
    }));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><div id="root"></div>
        <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>` });
      return route.continue();
    });
    await page.goto('/');
    await page.evaluate(async () => {
      const { mountPrivacyFixture } = await import('/tests/engine/session-privacy-harness.tsx');
      const { api } = await import('/src/api.ts');
      const { processStreamDelta } = await import('/src/hooks/useStreamState.ts');
      api.loadSession = async () => ({ id: 'a', messages: [], totalMessages: 0 });
      api.getSessionRunState = async () => ({ status: 'ok', busy: false });
      mountPrivacyFixture();
      (window as any).sendMotionEvent = (type: string, toolCall?: object) => {
        const delta = { sessionId: 'a', messageId: 'm', type, toolCall };
        processStreamDelta('a', delta);
        (window as any).privacyFixture.streams.forEach((cb: Function) => cb(delta));
      };
    });
    await page.locator('.awu-sidebar').getByText('公开 A', { exact: true }).click();
    await expect(page.locator('.awu-chat-pane:visible')).toHaveCount(1);
    await page.evaluate(() => (window as any).sendMotionEvent('tool_start', { id: 'run', name: 'PowerShell' }));
    const spinner = page.locator('.message-bubble-wrapper .awu-status-spin');
    const lamp = page.getByRole('img', { name: '会话运行中' });
    await expect(spinner).toBeVisible();
    await expect(lamp).toBeVisible();
    const sample = await page.evaluate(async () => {
      const ring = document.querySelector('.message-bubble-wrapper .awu-status-spin')!;
      const row = document.querySelector('.session-streaming-item')!;
      const dot = row.querySelector('.awu-status-pulse')!;
      const rotations = new Set<string>(), brightness = new Set<string>();
      const edgeFrames = new Set<string>();
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        rotations.add(getComputedStyle(ring).transform);
        brightness.add(getComputedStyle(dot).opacity);
        const edge = getComputedStyle(row, '::before');
        edgeFrames.add(edge.transform + edge.opacity);
      }
      return { ringFrames: rotations.size, dotFrames: brightness.size, edgeFrames: edgeFrames.size, dotTransform: getComputedStyle(dot).transform,
        infinite: [getComputedStyle(ring), getComputedStyle(dot), getComputedStyle(row, '::before')]
          .every(style => style.animationIterationCount === 'infinite'),
        paneTransition: parseFloat(getComputedStyle(document.querySelector('.awu-chat-pane')!).transitionDuration) };
    });
    expect(sample.ringFrames).toBeGreaterThan(1);
    expect(sample.dotFrames).toBeGreaterThan(1);
    expect(sample.edgeFrames).toBeGreaterThan(1);
    expect(sample.infinite).toBe(true);
    if (motion === 'reduce') {
      expect(sample.dotTransform).toBe('none');
      expect(sample.paneTransition).toBeLessThan(0.001);
    }
    await page.evaluate(() => (window as any).sendMotionEvent('tool_result', { id: 'run', status: 'done' }));
    await expect(spinner).toHaveCount(0);
    await expect(lamp).toBeVisible();
    await page.evaluate(() => (window as any).sendMotionEvent('done'));
    await expect(lamp).toHaveCount(0);
  });
}
