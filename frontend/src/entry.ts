import { desktopId, desktopTicketKey } from './utils/desktopSwitch';

interface Boot { revision: string; drafts: string; recovery: boolean }

// 进入前只加载一套主程序。提前导入 api 会创建第二个连接池，并干扰窗口租约。
async function startMain() {
  let ticket: string | null = null;
  if ('__TAURI_INTERNALS__' in window) {
    try { ticket = sessionStorage.getItem(desktopTicketKey); } catch { /* 正常启动 */ }
  }
  if (!desktopId(ticket)) {
    (await import('./main')).mount();
    return;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  const boot = await invoke<Boot>('desktop_trial_boot', { ticket }).catch(() => null);
  if (boot && desktopId(boot.revision)) {
    // 只有本次原生构建结果能决定加载哪个版本。启动失败时重载一次，内置界面再取回草稿。
    const fallback = window.setTimeout(() => location.reload(), 30000);
    try {
      const src = '/__awu_trial/' + boot.revision + '/assets/main.js';
      const app: typeof import('./main') = await import(/* @vite-ignore */ src);
      // 等 React 真正提交首屏再丢弃备用草稿，渲染失败同样能回退。
      await new Promise<void>((ready, failed) => app.mount(boot.drafts, '', { ready, failed }));
      sessionStorage.removeItem(desktopTicketKey);
      void invoke('desktop_trial_done', { ticket }).catch(() => {});
    } catch {
      location.reload();
    } finally {
      clearTimeout(fallback);
    }
    return;
  }

  sessionStorage.removeItem(desktopTicketKey);
  const stable = await import('./main');
  if (!boot || boot.revision !== '') {
    stable.mount('', '切换凭据已失效，已返回正式版。');
    return;
  }
  try {
    stable.mount(boot.drafts, boot.recovery ? '开发版加载失败，已返回正式版。' : '');
  } catch {
    stable.mount('', '未能核对账号或草稿，已返回正式版，未恢复草稿。');
  }
}

// 浏览器子窗口只接收原窗口的画面和回执，不初始化工作台连接池。
if (new URLSearchParams(location.search).has('sessionBrowserWindow')) {
  void import('./components/SessionBrowserWindow');
} else {
  void startMain();
}
