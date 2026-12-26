const { test } = require('node:test');
const assert = require('node:assert/strict');
const { workbenchReducer, initialWorkbench, selectSessionPane, sessionWorkbenchTab, workbenchSessionId,
  reviewWorkbenchTab, workbenchReviewId, isConversationTab, spaceTabs } = require('../../.home-test-dist/utils/workbench.js');
const { filterMarketItems, marketVersion } = require('../../.home-test-dist/utils/skillMarketView.js');
const { normalizeWorkbenchSnapshot, workbenchStorageKey, loadWorkbenchSnapshot, saveWorkbenchSnapshot } = require('../../.home-test-dist/utils/workbench.js');

test('same-directory renewal replaces the tab in place without removing other tabs or sidebar data', () => {
  const state = { tabs: ['chat', 'session:old', 'library', 'session:other'], active: 'session:old' };
  const opened = workbenchReducer(state, { type: 'open', tab: 'session:new' });
  const next = workbenchReducer(opened, { type: 'renewSession', source: 'old', session: 'new' });
  assert.deepEqual(next, { tabs: ['chat', 'session:new', 'library', 'session:other'], active: 'session:new' });
  const reopened = workbenchReducer(next, { type: 'open', tab: 'session:old' });
  assert.equal(reopened.active, 'session:old');
  assert.ok(reopened.tabs.includes('session:new'));
});
test('workbench opens unique tabs and restores previous neighbor on close', () => {
  let state = workbenchReducer(initialWorkbench, { type: 'open', tab: 'library' });
  state = workbenchReducer(state, { type: 'open', tab: 'market' });
  state = workbenchReducer(state, { type: 'open', tab: 'library' });
  assert.deepEqual(state.tabs, ['chat', 'library', 'market']);
  state = workbenchReducer(state, { type: 'close', tab: 'market' });
  assert.equal(state.active, 'library');
  state = workbenchReducer(state, { type: 'close', tab: 'library' });
  assert.deepEqual(state, initialWorkbench);
  assert.deepEqual(workbenchReducer(state, { type: 'close', tab: 'chat' }), state);
  assert.deepEqual(workbenchReducer({ tabs: ['chat', 'market'], active: 'market' }, { type: 'reset' }), initialWorkbench);
});

test('navigation snapshot retains all tabs, active tab and unique split focus', () => {
  const snapshot = { version: 1,
    workbench: { tabs: ['chat', 'session:a', 'market', 'session:b', 'session:c'], active: 'session:b' },
    panes: ['a', 'b', null, null], focused: 1, layout: '1x2' };
  assert.deepEqual(normalizeWorkbenchSnapshot(JSON.parse(JSON.stringify(snapshot))), snapshot);
  assert.equal(normalizeWorkbenchSnapshot({ ...snapshot, workbench: { ...snapshot.workbench, active: 'market' } }).workbench.active, 'market');
  const malformed = normalizeWorkbenchSnapshot({ version: 1, workbench: { tabs: ['chat', 'session:a', 'session:a', 'bogus', 'session:'], active: 'session:a' }, panes: ['a', 'a'], focused: 99, layout: '1x2' });
  assert.deepEqual(malformed.workbench.tabs, ['chat', 'session:a']);
  assert.deepEqual(malformed.panes, ['a', null, null, null]);
  assert.equal(malformed.focused, 0);
  assert.deepEqual(normalizeWorkbenchSnapshot({ version: 99 }), normalizeWorkbenchSnapshot(null));
  assert.notEqual(workbenchStorageKey({ mode: 'local', userId: 'local' }), workbenchStorageKey({ mode: 'relay', userId: 'local' }));
  assert.notEqual(workbenchStorageKey({ mode: 'relay', userId: 'a' }), workbenchStorageKey({ mode: 'relay', userId: 'b' }));
});

test('window snapshots isolate users, prefer this window and store navigation only', () => {
  const makeStorage = () => {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  };
  const oldWindow = global.window;
  global.window = { sessionStorage: makeStorage(), localStorage: makeStorage() };
  try {
    const a = { mode: 'relay', userId: 'a' }, b = { mode: 'relay', userId: 'b' };
    const snapshot = normalizeWorkbenchSnapshot({ version: 1, workbench: { tabs: ['chat', 'session:s'], active: 'session:s' } });
    saveWorkbenchSnapshot(a, { ...snapshot, token: 'do-not-store', kitApprovalDelegation: true });
    assert.deepEqual(loadWorkbenchSnapshot(a), snapshot);
    assert.deepEqual(loadWorkbenchSnapshot(b), normalizeWorkbenchSnapshot(null));
    const raw = window.localStorage.getItem(workbenchStorageKey(a));
    assert.equal(raw.includes('do-not-store'), false);
    assert.equal(raw.includes('kitApprovalDelegation'), false);
    window.localStorage.setItem(workbenchStorageKey(a), JSON.stringify(normalizeWorkbenchSnapshot(null)));
    assert.deepEqual(loadWorkbenchSnapshot(a), snapshot);
    window.sessionStorage = makeStorage();
    assert.deepEqual(loadWorkbenchSnapshot(a), normalizeWorkbenchSnapshot(null));
  } finally { global.window = oldWindow; }
});
test('market sorts metadata without converting missing numbers into ratings', () => {
  const base = { name: 'a', description: '', sourceName: '', repository: '', path: '', official: false, updateAvailable: false };
  const items = [
    { ...base, id: '1', sourceId: 's1' },
    { ...base, name: 'b', id: '2', sourceId: 's2', repositoryInfo: { stars: 0, pushedAt: '2026-09-01' } },
    { ...base, name: 'c', id: '3', sourceId: 's2', repositoryInfo: { stars: 20, pushedAt: '2025-01-01' } },
  ];
  assert.deepEqual(filterMarketItems(items, '', '', 'stars').map(x => x.id), ['3', '2', '1']);
  assert.deepEqual(filterMarketItems(items, '', '', 'recent').map(x => x.id), ['2', '3', '1']);
  assert.deepEqual(filterMarketItems(items, 'b', 's2', 'name').map(x => x.id), ['2']);
  assert.deepEqual(filterMarketItems(items, 'b', 's1', 'name'), []);
  assert.deepEqual(items.map(x => x.id), ['1', '2', '3']);
  assert.match(marketVersion({ digest: 'abcd123456789012' }), /未声明版本 · abcd12345678/);
  assert.equal(marketVersion({ digest: 'abc', version: '2.1' }), '声明版本 2.1');
});

test('Session tabs reuse ids, keep opening order and close only the selected view', () => {
  let state = initialWorkbench;
  for (const id of ['a', 'b', 'a']) state = workbenchReducer(state, { type: 'open', tab: sessionWorkbenchTab(id) });
  assert.deepEqual(state.tabs, ['chat', 'session:a', 'session:b']);
  assert.equal(state.active, 'session:a');
  assert.equal(workbenchSessionId(state.active), 'a');
  assert.equal(isConversationTab(state.active), true);
  assert.equal(isConversationTab('market'), false);
  state = workbenchReducer(state, { type: 'close', tab: 'session:b' });
  assert.equal(state.active, 'session:a');
  assert.equal(workbenchReducer(state, { type: 'close', tab: 'session:a' }).active, 'chat');
  assert.deepEqual(workbenchReducer(state, { type: 'reset' }), initialWorkbench);
});

test('closing a review stays with other reviews, even when its owning chat is open', () => {
  let state = initialWorkbench;
  for (const tab of ['session:a', 'session:b', reviewWorkbenchTab('a'), reviewWorkbenchTab('b'), reviewWorkbenchTab('a')]) {
    state = workbenchReducer(state, { type: 'open', tab });
  }
  assert.deepEqual(state.tabs, ['chat', 'session:a', 'session:b', 'review:a', 'review:b']);
  assert.equal(workbenchReviewId(state.active), 'a');
  assert.equal(workbenchSessionId(state.active), null);
  assert.equal(workbenchReviewId('session:a'), null);
  assert.equal(isConversationTab(state.active), false);
  assert.equal(workbenchReducer(state, { type: 'close', tab: 'review:a' }).active, 'review:b');
  assert.equal(workbenchReducer(state, { type: 'close', tab: 'review:b' }).active, 'review:a');
  const standalone = workbenchReducer(state, { type: 'close', tab: 'session:a' });
  assert.equal(standalone.active, 'review:a');
  assert.equal(workbenchReducer(standalone, { type: 'close', tab: 'review:a' }).active, 'review:b');
  const removed = workbenchReducer(state, { type: 'deleteSession', session: 'a' });
  assert.deepEqual(removed, { tabs: ['chat', 'session:b', 'review:b'], active: 'review:b' });
  assert.deepEqual(workbenchReducer(standalone, { type: 'deleteSession', session: 'a' }),
    { tabs: ['chat', 'session:b', 'review:b'], active: 'review:b' });
});

test('interleaved tabs close within the visible group and the last review restores the focused split', () => {
  const tabs = ['chat', 'session:a', 'review:b', 'library', 'review:secret', 'session:b', 'review:c'];
  const visible = tabs.filter(tab => tab !== 'review:secret');
  assert.deepEqual(spaceTabs(visible, true), ['review:b', 'review:c']);
  assert.deepEqual(spaceTabs(visible, false), ['chat', 'session:a', 'library', 'session:b']);
  const close = (active, group = tabs) => workbenchReducer({ tabs: group, active }, {
    type: 'close', tab: active, visible: visible.filter(tab => group.includes(tab)), returnTo: 'session:a',
  });
  assert.equal(close('session:b').active, 'library');
  assert.equal(close('review:c').active, 'review:b');
  const next = close('review:b');
  assert.equal(next.active, 'review:c');
  const final = close('review:c', next.tabs);
  assert.equal(final.active, 'session:a');
  assert.ok(final.tabs.includes('review:secret'));
});

test('reviews survive split focus changes and migrate ids without following same-directory renewal', () => {
  const original = { tabs: ['chat', 'session:a', 'review:a', 'review:b'], active: 'review:a' };
  const synced = workbenchReducer(original, { type: 'syncSessions', sessionIds: ['a', 'b'], focusedSessionId: 'b' });
  assert.equal(synced.active, 'review:a');
  const migrated = workbenchReducer(synced, { type: 'migrateSessions', ids: { a: 'next', b: 'next' } });
  assert.deepEqual(migrated, { tabs: ['chat', 'session:next', 'review:next'], active: 'review:next' });
  const renewed = workbenchReducer(original, { type: 'renewSession', source: 'a', session: 'other' });
  assert.deepEqual(renewed, { tabs: ['chat', 'session:other', 'review:a', 'review:b'], active: 'session:other' });
});

test('only valid review IDs roundtrip without adding chats or changing the split view', () => {
  const raw = { version: 1, layout: '1x2', focused: 1, panes: ['a', 'b', null, null],
    workbench: { tabs: ['chat', 'session:a', 'session:b', 'review:s', 'review:s', 'review:', 'review:../src', 'review:' + 's'.repeat(129)],
      active: 'review:s', file: 'secret.java', report: 'not navigation' } };
  const saved = normalizeWorkbenchSnapshot(raw);
  assert.deepEqual(saved, { ...raw, workbench: { tabs: ['chat', 'session:a', 'session:b', 'review:s'], active: 'review:s' } });
  assert.deepEqual(normalizeWorkbenchSnapshot(JSON.parse(JSON.stringify(saved))), saved);
  assert.equal(normalizeWorkbenchSnapshot({ ...raw, lastReview: 's' }).lastReview, 's');
  assert.equal(normalizeWorkbenchSnapshot({ ...raw, lastReview: 'a' }).lastReview, undefined);
  assert.equal(normalizeWorkbenchSnapshot({ ...raw, lastReview: '../src' }).lastReview, undefined);
});

test('split focus restores Session tabs without stealing extension focus; migration preserves tabs', () => {
  let state = workbenchReducer(initialWorkbench, { type: 'syncSessions', sessionIds: ['a', 'b', null, null], focusedSessionId: 'b' });
  assert.deepEqual(state, { tabs: ['chat', 'session:a', 'session:b'], active: 'session:b' });
  state = workbenchReducer(state, { type: 'open', tab: 'market' });
  state = workbenchReducer(state, { type: 'syncSessions', sessionIds: ['a', 'b', 'c', null], focusedSessionId: 'c' });
  assert.equal(state.active, 'market');
  assert.deepEqual(state.tabs, ['chat', 'session:a', 'session:b', 'market', 'session:c']);
  state = workbenchReducer(state, { type: 'migrateSessions', ids: { a: 'd', b: 'd' } });
  assert.deepEqual(state.tabs, ['chat', 'session:d', 'market', 'session:c']);
});

test('selecting an already visible Session focuses its pane instead of rendering twice', () => {
  const panes = ['a', 'b', null, null];
  assert.deepEqual(selectSessionPane(panes, 'a', 1, 2), { panes, focused: 0 });
  assert.deepEqual(selectSessionPane(panes, 'c', 1, 2), { panes: ['a', 'c', null, null], focused: 1 });
  assert.deepEqual(selectSessionPane(panes, 'b', 0, 1), { panes: ['b', null, null, null], focused: 0 });
  assert.deepEqual(selectSessionPane(panes, null, 1, 2), { panes: ['a', null, null, null], focused: 1 });
});
