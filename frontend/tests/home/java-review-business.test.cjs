const { test } = require('node:test');
const assert = require('node:assert/strict');
const { businessIndex, causeSummary, components, impactedModules, outOfScope, sharedResources, spine } = require('../../.home-test-dist/utils/javaReviewBusiness.js');
const { indexMethods } = require('../../.home-test-dist/utils/javaReview.js');
const { needsWindowLease } = require('../../.home-test-dist/utils/workbenchWindows.js');
const { signaturePair } = require('../../.home-test-dist/utils/javaReviewBusiness.js');
const { reviewFocus, featureChange } = require('../../.home-test-dist/utils/javaReview.js');

test('a changed HTTP signature stays unknown and surfaces both sides without combining overloads', () => {
  const label = 'PUT /pets/{id}';
  const entry = id => ({ id, label, status: 'unknown', changes: [id] });
  const base = entry('Pet#save(Request)'), head = entry('Pet#save(Request,int)');
  const unrelated = { ...entry('Other#read()'), changes: [] };
  const side = e => indexMethods({ methods: [{ id: e.id, entry: label, calls: [] }] });
  const graph = { base: side(base), head: side(head) };
  const entries = [unrelated, base, head];
  assert.equal(reviewFocus(entries), base);
  assert.equal(featureChange(base, 'pendingChange'), true);
  assert.equal(featureChange(base, 'changed'), false);
  assert.deepEqual(signaturePair(head, entries, graph), { base, head });
  assert.equal(signaturePair(base, [...entries, entry('Pet#save(int)')], graph), undefined);
  graph.head.methods.set(base.id, graph.base.methods.get(base.id));
  assert.equal(signaturePair(base, entries, graph), undefined);
});

const index = rows => indexMethods({ methods: Object.entries(rows).map(([id, targets]) => ({
  id, entry: id === 'Start' ? 'GET /' : '', features: [], steps: [], calls: targets.map(target => ({ target })),
})) });

test('collapse only actual recursive components and preserve manual module transitions on each side', () => {
  const data = { modules: [{ name: '调度', members: ['A', 'B'] }, { name: '入库', members: ['D'] }] };
  const left = businessIndex(index({ Start: ['A'], A: ['B'], B: ['A', 'D'], D: [] }), data);
  const right = businessIndex(index({ Start: ['A'], A: ['B'], B: ['C'], C: ['D'], D: [] }), data);
  const entry = { id: 'Start', before: ['Start', 'A', 'B', 'D'], after: ['Start', 'A', 'B', 'C', 'D'] };
  const a = spine(left, entry, 'base'), b = spine(right, entry, 'head');
  assert.deepEqual(a.map(v => v.label), ['GET /', '调度', '入库']);
  assert.equal(a[1].recursive, true);
  assert.deepEqual(b.map(v => v.label), ['GET /', '调度', 'C', '入库']);
  assert.equal(b[1].recursive, false);
  assert.deepEqual(b[1].ids, ['A', 'B']);
  assert.equal(spine(left, entry, 'head').some(s => s.ids.includes('C')), false);
});

test('scope reminders and cause totals are deduplicated without removing any entry', () => {
  const rows = [{ id: 'query', changes: ['load', 'load'], status: 'changed' }, { id: 'export', changes: ['load'], status: 'changed' },
    { id: 'job', changes: [], status: 'unchanged' }];
  assert.deepEqual(outOfScope(rows, { primary: ['query'] }), [rows[1]]);
  assert.deepEqual(causeSummary(rows), [['load', [rows[0], rows[1]]]]);
  assert.deepEqual(impactedModules(rows, { modules: [{ name: '缓存', members: ['load', 'check'] }] }),
    [{ name: '缓存', methods: ['load'], roots: rows.slice(0, 2) }]);
  assert.equal(rows.length, 3);
});

test('a deep chain is indexed without recursive calls', () => {
  const data = Object.fromEntries(Array.from({ length: 18000 }, (_, i) => [String(i), i ? [String(i - 1)] : []]));
  data['0'] = ['17999'];
  assert.equal(components(index(data)).get('0').length, 18000);
});

test('an edit at the entry can still show a shared processing step past an exception constructor', () => {
  const model = businessIndex(index({ Start: ['Exception#<init>()', 'Save'], Other: ['Save'],
    'Exception#<init>()': [], Save: ['SetName'], SetName: [] }));
  const steps = spine(model, { id: 'Start', after: ['Start'] }, 'head');
  assert.deepEqual(steps.flatMap(s => s.ids), ['Start', 'Save']);
});

test('only known reads bypass window registration', () => {
  for (const [action, read] of [['features', 'project'], ['assistant', 'preview'], ['governance', 'get']]) {
    const check = op => needsWindowLease('javaReview', ['', '', JSON.stringify({ action, op })]);
    assert.equal(check(read), false);
    assert.equal(check('publish'), true);
    assert.equal(check('future'), true);
  }
});

test('independent schedule triggers may share a status table without a synchronous call or a cross-version edge', () => {
  const producer = { id: 'Receive', writesBefore: ['queue'], readsBefore: ['queue'], writesAfter: ['queue'], readsAfter: [] };
  const consumer = { id: 'Dispatch', writesBefore: [], readsBefore: [], writesAfter: [], readsAfter: ['queue'] };
  const entries = [producer, consumer];
  assert.deepEqual(sharedResources(entries, 'base'), []);
  assert.deepEqual(sharedResources(entries, 'head'), [['queue', { write: [producer], read: [consumer] }]]);
  assert.equal(producer.calls, undefined);
});
