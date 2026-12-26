// 只有指定端口上的这个 Vite 实例成功监听后，启动器才允许创建有原生权限的窗口。
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.env.VITE_AWU_DESKTOP_TRIAL !== '1') throw Error('请从 AWU 开发版启动器运行');
const server = await createServer({
  root,
  cacheDir: 'node_modules/.vite-desktop-trial',
  server: {
    host: '127.0.0.1', port: 45173, strictPort: true, cors: false,
    fs: { strict: true, allow: [root] },
  },
});
await server.listen();
const address = server.httpServer.address();
if (!address || address.address !== '127.0.0.1' || address.port !== 45173) {
  await server.close();
  throw Error('开发版前端地址不匹配');
}
console.log('AWU_TRIAL_READY');
