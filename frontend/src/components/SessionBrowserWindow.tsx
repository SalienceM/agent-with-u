import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browserWindowId, closeBrowserWindow, connectBrowserWindow } from '../utils/sessionBrowserWindow';
import { SessionBrowserPanel } from './SessionBrowserPanel';
import { WorkflowButton } from './WorkflowControls';
import { PREVIEW_IDENTITY_EPOCH_KEY } from '../utils/previewLifecycle';

export const SessionBrowserWindow: React.FC = () => {
  const [client, setClient] = useState<ReturnType<typeof connectBrowserWindow> | null>(null);
  const [privatePage, setPrivatePage] = useState(false), [message, setMessage] = useState('正在连接原会话…');
  const [theme, setTheme] = useState<React.CSSProperties>({});
  useEffect(() => {
    document.title = '会话浏览器 · AgentWithU';
    if (!browserWindowId || !/^[a-zA-Z0-9-]{16,80}$/.test(browserWindowId)) { setMessage('浏览器窗口标识无效'); return; }
    const connection = connectBrowserWindow(browserWindowId, (requiresReveal, colors) => {
      setPrivatePage(requiresReveal); setTheme(colors as React.CSSProperties); setClient(connection);
      if (!requiresReveal) connection.show();
    }, reason => { setClient(null); setMessage(reason); });
    const changed = (event: StorageEvent) => {
      if (event.key === PREVIEW_IDENTITY_EPOCH_KEY || event.key === null) connection.leave();
    };
    window.addEventListener('storage', changed);
    return () => { window.removeEventListener('storage', changed); connection.leave(); };
  }, []);
  return <main style={{ display: 'flex', height: '100dvh', minWidth: 0, background: 'var(--theme-bg, #20232b)',
    color: 'var(--theme-text, #eee)', ...theme }}>
    {client && !privatePage ? <SessionBrowserPanel browser={client.surface} onClose={async () => {
      client.leave(); await closeBrowserWindow();
    }} /> : client ? <WorkflowButton style={{ margin: 'auto' }} onClick={() => {
      client.show(); setPrivatePage(false);
    }}>显示此私密会话的网页</WorkflowButton> : <p role="status" style={{ margin: 'auto' }}>{message}</p>}
  </main>;
};

document.body.style.cssText = 'margin:0;overflow:hidden;font:14px system-ui,sans-serif';
createRoot(document.getElementById('root')!).render(<SessionBrowserWindow />);
