const test = require('node:test');
const assert = require('node:assert/strict');
const { trialDelivery, fileRequest } = require('../../.home-test-dist/utils/developmentTrial.js');

const review = '[试用新版](#awu-trial/java-review)';
const desktop = '[试用新版](#awu-trial/desktop)';
const file = 'trial-previews/新.awu-trial.html', old = 'trial-previews/before.awu-trial.html';
const link = '[试用新版](' + file + ')';

test('the final assistant delivery selects only a known view or checked local files', () => {
  assert.deepEqual(trialDelivery('已完成。\n\n' + desktop), { body: '已完成。', request: { kind: 'desktop' } });
  assert.deepEqual(trialDelivery(review), { body: '', request: { kind: 'java-review' } });
  assert.deepEqual(trialDelivery('这次改了概览。\r\n\r\n' + review + '  \n'), {
    body: '这次改了概览。', request: { kind: 'java-review' },
  });
  assert.deepEqual(trialDelivery('试用页\n' + link), { body: '试用页', request: { kind: 'file', path: file } });
  assert.deepEqual(trialDelivery(link + ' [对比原版](' + old + ')')?.request,
    { kind: 'file', path: file, previousPath: old });
  assert.ok(trialDelivery('~~~\n' + review + '\n~~~\n\n' + link));
});

test('examples, unrelated links, addressing and malformed comparisons stay ordinary Markdown', () => {
  for (const text of ['普通消息', '看这里 ' + link, '    ' + link, link + '\n后文',
    '> ' + review, '~~~ts\n' + review, '```\n' + review, '<pre>\n' + review, '<!--\n' + review,
    '[试用新版](#awu-trial/java-review?session=other)', '[试用新版](#awu-trial/settings)',
    '[试用新版](#awu-trial/desktop?root=C:/code)', '[试用新版](#awu-trial/desktop/start)',
    '[试用新版](#awu-trial/Desktop)', '[试用新版](#awu-trial/desktop#stop)', desktop + ' [对比原版](' + old + ')',
    '说明 ' + desktop, '~~~\n' + desktop, desktop + '\n还有后文',
    '[试用新版](https://example.org/a.awu-trial.html)', review + ' [对比原版](' + old + ')',
    link + ' [对比原版](' + file + ')', link + ' [对比原版](../' + old + ')', link + ' [对比原版]()',
    'x'.repeat(256 * 1024) + '\n' + link]) {
    assert.equal(trialDelivery(text), null, text.slice(0, 150));
  }
  assert.equal(fileRequest(file, ''), null);
  assert.equal(fileRequest(old, old), null);
});
