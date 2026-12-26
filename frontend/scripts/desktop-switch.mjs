// 由主窗口在可信源码目录中调用。只通过管道返回前端资源，不开端口、不改正式版 dist。
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = '\0awu-session-switch.js';
const MiB = 1024 * 1024;

async function send(record) {
  const line = JSON.stringify(record) + '\n';
  if (line.length >= 64 * MiB) throw Error('开发版单个资源过大');
  if (!process.stdout.write(line)) await once(process.stdout, 'drain');
}

async function buildDesktop() {
  // 走正常登录和工作台恢复流程。不要继承隔离试用标记、端口或本机 .env。
  process.env.NODE_ENV = 'production';
  const { output } = await build({
    root,
    base: './',
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'silent',
    define: { 'import.meta.env.VITE_AWU_SESSION_SWITCH': JSON.stringify('1') },
    plugins: [
      react(),
      {
        // 和正式入口一样动态加载 main，让 Vite 一并解析并等待它依赖的样式表。
        name: 'awu-session-switch',
        resolveId(id) { if (id === entry) return entry; },
        load(id) {
          if (id === entry) return 'const main = await import("/src/main.tsx"); export const mount = main.mount;';
        },
      },
    ],
    build: {
      write: false,
      target: 'es2022',
      reportCompressedSize: false,
      rollupOptions: {
        input: entry,
        preserveEntrySignatures: 'strict',
        output: { entryFileNames: 'assets/main.js' },
      },
    },
  });

  const seen = new Set();
  let total = 0;
  for (const file of output) {
    const path = file.fileName;
    // 与桌面端 desktop_assets::valid_path 的资源白名单一致。
    if (!/^assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:m?js|css)$/.test(path)
      || path.length > 'assets/'.length + 255 || path.includes('..') || seen.has(path)) {
      throw Error('开发版资源路径不合法');
    }
    seen.add(path);
    const data = Buffer.from(file.type === 'chunk' ? file.code : file.source);
    total += data.length;
    if (total > 80 * MiB) throw Error('开发版资源过大');
    await send({ path, base64: data.toString('base64') });
  }
  if (!seen.has('assets/main.js')) throw Error('缺少开发版入口');
  await send({ ready: true });
}

buildDesktop().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
