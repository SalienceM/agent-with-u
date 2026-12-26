const { test } = require('node:test');
const assert = require('node:assert/strict');
const { indexChanges, reviewMap } = require('../../.home-test-dist/utils/javaReviewMap.js');
const { indexMethods } = require('../../.home-test-dist/utils/javaReview.js');

const index = rows => indexMethods({ methods: Object.entries(rows).map(([id, targets]) => ({
  id, calls: targets.map((target, i) => ({ target, line: i + 1 })),
})) });
const roots = [{ id: 'A' }, { id: 'B' }];
const diff = (added = [], removed = [], unknown = []) => indexChanges({ added, removed, unknown });
const kinds = view => [...view.arcs, ...view.back].map(e => [e.caller, e.target, e.kind].join(' ')).sort();

test('a shared service shows the former shortcut together with the new cache branches', () => {
  const base = index({ A: ['S'], B: ['S'], S: ['D'], D: [], W: [] });
  const head = index({ A: ['S'], B: ['S'], S: ['C'], C: ['D', 'W'], D: [], W: [] });
  const view = reviewMap({ base, head }, roots, 'both', diff());
  assert.deepEqual(view.layers, [['A', 'B'], ['S'], ['C'], ['D', 'W']]);
  assert.deepEqual(kinds(view), ['A S same', 'B S same', 'C D added', 'C W added', 'S C added', 'S D removed']);
  assert.deepEqual(kinds(reviewMap({ base, head }, roots, 'base', diff())), ['A S same', 'B S same', 'S D same']);
});

test('overlay does not follow an old-only edge into a head-only destination', () => {
  const base = index({ A: ['S'], S: [] });
  const head = index({ A: [], S: ['W'], W: [] });
  const view = reviewMap({ base, head }, roots.slice(0, 1), 'both', diff([], [], [{ caller: 'A', target: 'S' }]));
  assert.deepEqual(kinds(view), ['A S unknown']);
  assert.deepEqual(view.layers, [['A'], ['S']]);
});

test('retained calls, duplicate sites and recursion remain distinct from deleted calls', () => {
  const base = index({ A: ['D'], D: ['D'] });
  const head = index({ A: ['D', 'D', 'C'], C: ['D'], D: ['D'] });
  const view = reviewMap({ base, head }, roots, 'both', diff());
  assert.deepEqual(kinds(view), ['A C added', 'A D changed', 'C D added', 'D D same']);
  assert.equal(view.back.length, 2);
  assert.equal(view.arcs.find(a => a.target === 'D').after, 2);
});

test('collapsed neighbors are visible as omissions and can be expanded without changing analysis', () => {
  const graph = { base: index({}), head: index({ A: ['X', 'Y'], X: ['Z'], Y: [], Z: [] }) };
  const start = reviewMap(graph, roots, 'head', diff(), 1, 1);
  assert.deepEqual([...start.folded], ['A', 'X']);
  const full = reviewMap(graph, roots, 'head', diff());
  assert.equal(full.folded.size, 0);
  assert.deepEqual(full.layers, [['A'], ['X', 'Y'], ['Z']]);
});
