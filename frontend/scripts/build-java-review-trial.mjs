// From the repository root: node frontend/scripts/build-java-review-trial.mjs
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const frontend = join(root, 'frontend');
function bundle(platform, entry) {
  const result = buildSync({
    absWorkingDir: frontend, bundle: true, platform, jsx: 'automatic', minify: true, write: false, metafile: true,
    stdin: { contents: "import { flightTrial } from './scripts/java-review-trial';\n" + entry, resolveDir: frontend },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  if (result.outputFiles.length !== 1 || Object.hasOwn(result.metafile.inputs, 'src/api.ts')) {
    throw Error('离线示例只能生成一个独立脚本，不能依赖 AWU 连接。');
  }
  return result.outputFiles[0].text;
}

// 只从受控的 #128 样例生成报告和双侧源码。sample 在临时目录中创建自己的 Git 仓库。
const fixture = execFileSync('python', ['-B', '-X', 'utf8', '-c', `
import json
from scripts.java_review_samples import sample, PROOF

files = {}
for side in ('base', 'head'):
    folder = PROOF / 'fixtures' / side
    files[side] = {}
    for path in sorted(folder.rglob('*.java')):
        if path.resolve() != path or not path.is_file():
            raise ValueError('Expected a regular Java fixture')
        files[side][path.relative_to(folder).as_posix()] = path.read_text(encoding='utf-8')
review = sample(128)
print(json.dumps(dict(review=review, files=files), ensure_ascii=False))
`], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 });

const input = JSON.stringify(JSON.parse(fixture)).replace(/</g, '\\u003c');
// 文件面板禁用脚本时也可以直接核对冻结的代码差异。
const prerender = bundle('node', `
  import { renderToStaticMarkup } from 'react-dom/server';
  process.stdout.write(renderToStaticMarkup(flightTrial(JSON.parse(${JSON.stringify(input)}), false)));
`);
const snapshot = execFileSync(process.execPath, ['-'], {
  cwd: frontend, input: prerender, encoding: 'utf8', windowsHide: true, timeout: 30_000,
});
const script = bundle('browser', `
  import { createRoot } from 'react-dom/client';
  const sample = JSON.parse(document.getElementById('fixture').textContent);
  createRoot(document.getElementById('root')).render(flightTrial(sample, true));
`).replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script');
const hash = createHash('sha256').update(script).digest('base64');
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">
<title>AWU · Java 走查 · 航班离线示例</title>
<style>
:root{color-scheme:dark;--theme-panel-solid:#111a28;--theme-sidebar-solid:#152133;--theme-text:#e4eafa;--theme-border:#324259;--theme-accent:#8ac5ff;--theme-accent-bg:#203c5a;--theme-bg:#111a28;--theme-bg-secondary:#152133;--ui-radius-sm:6px}
*{box-sizing:border-box;scrollbar-width:thin}
body{margin:0;background:var(--theme-bg);color:var(--theme-text);font:13px/1.55 "Segoe UI","Microsoft YaHei",sans-serif}
#root{display:flex;flex-direction:column;height:100vh;height:100dvh;min-height:320px}
#snapshot{display:flex;flex:1;min-height:0}
#snapshot button,#snapshot select{pointer-events:none;cursor:default!important}
@media(max-width:760px){
 #snapshot section[aria-label="工程目录"]{display:none!important}
 #snapshot section[aria-label="代码走查"]>div:last-child{flex-direction:column!important}
}
</style></head><body><div id="root">${snapshot}</div>
<script type="application/json" id="fixture">${input}</script>
<script>${script}</script></body></html>\n`;
if (Buffer.byteLength(html) > 8 * 1024 * 1024) throw Error('离线示例超过 8 MiB。');
const directory = join(root, 'trial-previews');
mkdirSync(directory, { recursive: true });
if (realpathSync(directory) !== directory) throw Error('输出目录不能指向工作区以外的位置。');
const target = join(directory, 'java-review.awu-trial.html');
const temporary = join(directory, randomUUID() + '.tmp');
writeFileSync(temporary, html, { flag: 'wx' });
renameSync(temporary, target);
console.log(`${target} (${Buffer.byteLength(html)} bytes)`);
