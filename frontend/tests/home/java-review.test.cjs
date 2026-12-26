const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JavaReviewClient, featureChange, groupEntries, indexMethods, reachable } = require('../../.home-test-dist/utils/javaReview.js');
const { needsWindowLease } = require('../../.home-test-dist/utils/workbenchWindows.js');

const target = { user: 'owner', session: 'session', executor: 'remote', workingDir: '/project' };
const identity = { ownerId: target.user, executorInstance: 'instance', sessionId: target.session, workingDir: target.workingDir,
  workspaceRevision: '0'.repeat(64) };
const capabilities = { viewMode: 1, documents: 1, terminal: 1, languageServices: 1, windowHandoff: 1, javaReview: 1 };

function connect(handle, current = () => true, caps = capabilities) {
  return JavaReviewClient.connect(target, async (executor, method, params) => {
    assert.equal(executor, 'remote');
    if (method === 'sessionWorkbenchCapabilities') {
      assert.deepEqual(params, [target.session, target.workingDir]);
      return JSON.stringify({ status: 'ok', protocolVersion: 1, identity, capabilities: caps });
    }
    assert.equal(method, 'javaReview');
    assert.equal(params[0], 'session');
    assert.deepEqual(JSON.parse(params[1]), identity);
    return JSON.stringify({ status: 'ok', ...handle(JSON.parse(params[2])) });
  }, current);
}

test('javaReview routes to the owning executor only, with a window lease for mutations', async () => {
  for (const action of ['start', 'cancel', 'comment', 'future']) assert.ok(needsWindowLease('javaReview', ['', '', JSON.stringify({ action })]));
  for (const action of ['list', 'get', 'status', 'source', 'comments']) assert.equal(needsWindowLease('javaReview', ['', '', JSON.stringify({ action })]), false);
  await assert.rejects(connect(assert.fail, undefined, { ...capabilities, javaReview: 2 }), /未启用/);
  let current = true;
  const client = await connect(() => { current = false; return { reviews: [] }; }, () => current);
  await assert.rejects(client.list(), /忽略/);
  await assert.rejects(client.job('cancel', 'known'), /切换/);
});

test('review stats and the opened file share only concurrent reads of the same snapshot', async () => {
  const calls = [];
  const client = await connect(payload => {
    calls.push(payload);
    return { text: payload.reviewId + '/' + payload.side + '/' + payload.file };
  });
  const read = () => client.source('r', 'base', 'Api.java');
  assert.deepEqual(await Promise.all([read(), read(), client.source('r', 'head', 'Api.java'),
    client.source('other', 'base', 'Api.java'), client.source('r', 'base', 'Other.java')]),
    ['r/base/Api.java', 'r/base/Api.java', 'r/head/Api.java', 'other/base/Api.java', 'r/base/Other.java']);
  assert.equal(calls.length, 4);
  await read();
  assert.equal(calls.length, 5);
});

test('javaReview never retries writes or accepts another job as a success', async () => {
  const calls = [];
  const client = await connect(payload => {
    calls.push(payload);
    if (payload.action === 'start') throw new Error('unknown');
    return { requestId: 'other', state: 'succeeded', reviewId: 'other' };
  });
  await assert.rejects(client.start({ requestId: 'run' }), /unknown/);
  await assert.rejects(client.job('status', 'run'), /不符/);
  assert.deepEqual(calls, [{ action: 'start', requestId: 'run' }, { action: 'status', requestId: 'run' }]);
});

test('javaReview combines pages for one report only and rejects non-advancing offsets', async () => {
  let mix = false;
  const client = await connect(({ action, offset }) => {
    if (action === 'list') return { reviews: [], nextOffset: 1 };
    const review = { reviewId: 'review', base: { id: 'base', methods: [] }, formatOnly: [offset + '.java'],
      lineStats: [['src/' + offset + '.java', offset, 1]],
      head: { id: mix && offset ? 'other' : 'head', methods: [{ id: offset }], files: [offset + '.java'] } };
    return offset ? { review } : { review: { ...review, entries: [], changedFiles: [], unmappedFiles: [], diagnostics: [] }, nextOffset: 1 };
  });
  const report = await client.get('review', () => true);
  assert.deepEqual(report.head.methods, [{ id: 0 }, { id: 1 }]);
  assert.deepEqual(report.head.files, ['0.java', '1.java']);
  assert.deepEqual(report.formatOnly, ['0.java', '1.java']);
  assert.deepEqual(report.lineStats, [['src/0.java', 0, 1], ['src/1.java', 1, 1]]);
  assert.equal(report.base.files, undefined);
  await assert.rejects(client.get('other', () => true), /不符/);
  await assert.rejects(client.get('review', () => false), /版本已切换/);
  mix = true;
  await assert.rejects(client.get('review', () => true), /不符/);
  await assert.rejects(client.list(), /不符/);
});

test('invalid per-file insertion and deletion counts are rejected', async () => {
  for (const row of [['a', 1], ['a', -1, 0], ['a', 1, null], ['a', 1.5, 0], ['', 0, 1]]) {
    const client = await connect(() => ({ review: { reviewId: 'review', base: { methods: [] }, head: { methods: [] },
      lineStats: [row], entries: [], changedFiles: [], unmappedFiles: [], diagnostics: [] } }));
    await assert.rejects(client.get('review', () => true), /不完整/);
  }
});

test('javaReview comment paging uses only read requests after one explicit save', async () => {
  const calls = [];
  const client = await connect(row => {
    calls.push(row);
    return row.offset ? { comments: ['b'] } : { comments: ['a'], nextOffset: 1 };
  });
  const note = { requestId: 'save', side: 'head', file: 'Api.java', line: 9, text: 'test' };
  assert.deepEqual(await client.comments('review', note), ['a', 'b']);
  assert.deepEqual(calls, [{ action: 'comment', reviewId: 'review', ...note }, { action: 'comments', reviewId: 'review', offset: 1 }]);
});

test('reverse callers keep repeated call sites, traversal terminates on cycles and preserves unchanged branches', () => {
  const method = (id, ...targets) => ({ id, calls: targets.map((target, i) => ({ target, line: i + 1 })) });
  const index = indexMethods({ methods: [method('a', 'x', 'x'), method('b', 'x'), method('c', 'z'), method('x', 'y'), method('y', 'x')] });
  assert.deepEqual(index.callers.get('x'), [{ id: 'a', line: 1 }, { id: 'a', line: 2 }, { id: 'b', line: 1 }, { id: 'y', line: 1 }]);
  assert.deepEqual([...reachable(index, 'x', true)].sort(), ['a', 'b', 'x', 'y']);
  assert.deepEqual([...reachable(index, 'a')].sort(), ['a', 'x', 'y']);
  const groups = groupEntries(['c', 'a', 'b'].map(id => ({ id, status: id === 'a' ? 'changed' : 'unchanged' })), { base: index, head: index });
  assert.deepEqual(groups.map(g => g.entries.map(e => e.id)), [['a', 'b'], ['c']]);
});

test('coverage gaps never imply a new write or lock removal from resource sets alone', () => {
  const entry = { status: 'changed', coverageUnknown: true, featuresBefore: ['LOCK'], featuresAfter: ['WRITE'], writesBefore: [],
    writesAfter: ['cache'], reasons: [], featuresAdded: [], featuresRemoved: [] };
  assert.ok(featureChange(entry, 'unknown'));
  assert.equal(featureChange(entry, 'writes'), false);
  assert.equal(featureChange(entry, 'unlock'), false);
  assert.equal(featureChange({ ...entry, coverageUnknown: false, addedWrites: [] }, 'writes'), false);
  assert.ok(featureChange({ ...entry, coverageUnknown: false }, 'writes'));
  assert.ok(featureChange({ ...entry, addedWrites: ['cache'] }, 'writes'));
  assert.ok(featureChange({ ...entry, featuresRemoved: ['LOCK'] }, 'unlock'));
});
