const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCodexRateLimits, mainRateWindows, remainingLabel, rateWindowLabel } =
  require('../../.home-test-dist/utils/codexRateLimits.js');

function read(windows) {
  return readCodexRateLimits({ status: 'ok', backendId: 'a', windows }, 'a');
}
const primary = { kind: 'primary', limitId: 'codex', usedPercent: 0, windowDurationMins: 300, resetsAt: 200 };

test('real zero, fully used, missing duration and reset boundaries remain distinct', () => {
  const result = read([primary, { kind: 'secondary', usedPercent: 100 }]);
  assert.equal(result.status, 'ok');
  const [first, second] = result.windows;
  assert.equal(rateWindowLabel(first), '5 小时');
  assert.equal(remainingLabel(first, 199999), '100%');
  assert.equal(remainingLabel(first, 200000), '待更新');
  assert.equal(rateWindowLabel(second), '次窗口');
  assert.equal(remainingLabel(second, 200000), '0%');
  assert.equal(second.resetsAt, null);
});

test('invalid, unauthorized or mismatched responses do not create quota numbers', () => {
  for (const usedPercent of [null, '0', -1, 101, Infinity, NaN]) {
    assert.deepEqual(read([{ ...primary, usedPercent }]), { status: 'error', code: 'empty' });
  }
  assert.equal(readCodexRateLimits({ status: 'ok', backendId: 'old', windows: [primary] }, 'a').status, 'error');
  assert.deepEqual(readCodexRateLimits({ status: 'error', code: 'forbidden', message: 'raw diagnostic' }, 'a'),
    { status: 'error', code: 'forbidden' });
});

test('additional metered services stay separate from the main Codex group', () => {
  const result = read([{ ...primary, limitId: 'review', limitName: 'Review' }, primary,
    { ...primary, kind: 'secondary', windowDurationMins: 10080, usedPercent: 15.5 }]);
  assert.equal(result.windows.length, 3);
  const main = mainRateWindows(result.windows);
  assert.deepEqual(main.map(rateWindowLabel), ['5 小时', '7 天']);
  assert.equal(remainingLabel(main[1], 1000), '84.5%');
});
