const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isTrialFilePath, trialSnapshot, trialFrame, staticTrialFrame } = require('../../.home-test-dist/utils/developmentFileTrial.js');

test('a static first screen grants no script permission, even with forged preview markup', () => {
  assert.equal(staticTrialFrame('<h1>ordinary trial</h1>'), '');
  assert.equal(staticTrialFrame('<main id="snapshot">missing end'), '');
  const result = staticTrialFrame('<main id="snapshot">正文<script>test()</script></main><script>later()</script>');
  assert.match(result, /正文/);
  assert.match(result, /script-src 'none'/);
  assert.match(result, /sandbox=""/);
  assert.doesNotMatch(result, /<script|allow-scripts|later\(/);
});

test('trial links only name explicit workspace-relative single-file demos', () => {
  for (const path of ['hello.awu-trial.html', 'trials/走查-v2.awu-trial.html', 'v1.2/demo_1.awu-trial.html']) {
    assert.equal(isTrialFilePath(path), true, path);
  }
  for (const path of [null, '', '.awu-trial.html', 'a.html', 'demo.awu-trial.HTML', 'demo.awu-trial.html#id',
    'demo.awu-trial.html ', 'demo.awu-trial.html\n', 'com1.foo.awu-trial.html', 'trials/Ａ.awu-trial.html',
    ...['../', './', '/', '//remote/', 'C:/', 'C:\\', '\\\\host\\', 'file:///', 'https://host/', 'x//',
      'dir/../', '.hidden/', 'AUX/', 'folder./', 'foo%2f', 'x\u200b/', 'x\n/', 'x'.repeat(256) + '/', 'a/'.repeat(513)]
      .map(prefix => prefix + 'demo.awu-trial.html')]) {
    assert.equal(isTrialFilePath(path), false, String(path));
  }
});

test('file trial verifies the full executor byte snapshot including the original BOM and line endings', () => {
  const text = '<h1>你好</h1>\n<p>demo</p>';
  const bytes = Buffer.from('\ufeff' + text.replace('\n', '\r\n'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const version = { exists: true, byteLength: bytes.length, sha256 };
  const read = { document: { source: 'executor' }, text, encoding: 'utf-8', bom: 'utf8', eol: 'crlf',
    complete: true, reasonCode: '', readByteLength: bytes.length, byteLength: bytes.length, version };
  assert.deepEqual(trialSnapshot(read), { html: text, hash: sha256 });
  const large = 8 * 1024 * 1024 + 1;
  for (const patch of [{ complete: false }, { readByteLength: 1 }, { readByteLength: large, byteLength: large },
    { document: { source: 'local' } }, { reasonCode: 'binary' }, { version: null }, { version: { ...version, exists: false } },
    { version: { ...version, byteLength: 0 } }, { version: { ...version, sha256: 'a'.repeat(64) } },
    { text: text.replace('demo', 'edit') }, { text: '' }, { bom: '' }, { eol: 'lf' }]) {
    assert.throws(() => trialSnapshot({ ...read, ...patch }));
  }
});

test('only the inner sandbox receives trial markup, without escaping the enclosing CSP', () => {
  const page = trialFrame('"></iframe><script>alert("&quot;")</script>');
  assert.equal(page.match(/<iframe\b/g)?.length, 1);
  assert.equal(page.match(/<\/iframe>/g)?.length, 1);
  assert.doesNotMatch(page, /<script|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/);
  assert.match(page, /sandbox="allow-scripts" referrerpolicy="no-referrer"/);
  assert.match(page, /srcdoc="&quot;&gt;&lt;\/iframe&gt;&lt;script&gt;alert\(&quot;&amp;quot;&quot;\)&lt;\/script&gt;"/);
  for (const key of ['default-src', 'frame-src', 'connect-src', 'object-src', 'form-action', 'base-uri', 'worker-src']) {
    assert.ok(page.includes(key + " 'none'"), key);
  }
});
