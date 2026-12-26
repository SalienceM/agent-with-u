const { test } = require('node:test');
const assert = require('node:assert/strict');
const { javaReviewAttention } = require('../../.home-test-dist/utils/javaReviewAttention.js');
const { reviewProject } = require('../../.home-test-dist/utils/javaReviewOverview.js');
const { ATTENTION_CONTENT_LIMIT } = require('../../.home-test-dist/utils/attentionContext.js');

function snapshot(file, text, options = {}) {
  const side = { files: [file], methods: [], commit: 'a'.repeat(40) };
  const review = { reviewId: options.id || 'first', base: side, head: { ...side, ref: 'WORKTREE', id: 'b'.repeat(64) },
    entries: [], changedFiles: [file], unmappedFiles: [] };
  const point = { file, side: 'head', line: (options.selected || 0) + 1, method: '' };
  const data = { base: { text: text.base.join('\n') }, head: { text: text.head.join('\n') } };
  return javaReviewAttention({ point, review, project: reviewProject(review), path: [], flow: !options.aligned },
    { data, text, aligned: options.aligned || null, selected: options.selected || 0, same: false });
}

test('review threads follow one report across files and exclude source from persisted metadata', () => {
  const text = { base: ['previousVersion'], head: ['selectedVersion'] };
  const one = snapshot('demo/Price.java', text);
  assert.equal(one.key, snapshot('other/Price.java', text).key);
  assert.notEqual(one.key, snapshot('demo/Price.java', text, { id: 'other' }).key);
  assert.match(one.content, /工作区快照 bbbbbbbbbb/);
  assert.match(one.content, /L1 selectedVersion/);
  assert.doesNotMatch(one.content, /previousVersion/);
  const { content, ...stored } = one;
  assert.doesNotMatch(JSON.stringify(stored), /selectedVersion|previousVersion/);
});

test('bounded aligned context keeps the chosen row and nearby actual change, skipping intervening code', () => {
  const base = Array.from({ length: 1000 }, (_, i) => 'old' + i + ' hello'.repeat(160));
  const head = base.map((line, i) => i >= 600 ? line.replace('old', 'new') : line);
  const rows = base.map((_, i) => ({ left: i, right: i, kind: i >= 600 ? 'change' : 'equal' }));
  const { content } = snapshot('Price.java', { base, head }, { aligned: { rows, hunks: [600] }, selected: 202 });
  assert.match(content, /L203\/203 old202/);
  assert.match(content, /− L601 old600/);
  assert.match(content, /\+ L601 new600/);
  assert.doesNotMatch(content, /old350|new999/);
  assert.ok(content.length <= ATTENTION_CONTENT_LIMIT);
});

test('sensitive paths, obvious credentials and embedded data are withheld from the excerpt', () => {
  const text = { base: [], head: ['ordinary', 'password=fixture', '"api_key": "fixture"', 'data:image/png;base64,fixture'] };
  for (const path of ['.env.dev', 'dir/.ssh/config', 'token.json', 'local/client.PEM', 'target/Foo.java']) {
    assert.doesNotMatch(snapshot(path, text).content, /ordinary|fixture/);
  }
  const { content } = snapshot('app.properties', text);
  assert.match(content, /ordinary/);
  assert.doesNotMatch(content, /fixture/);
  assert.doesNotMatch(snapshot('Key.java', { base: [], head: ['-----BEGIN RSA PRIVATE KEY-----', 'fixture'] }).content, /fixture/);
  assert.doesNotMatch(snapshot('app.properties', { base: [], head: ['url=https://user:fixture@hostname'] }).content, /fixture/);
});
