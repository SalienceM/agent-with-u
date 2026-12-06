const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findCachedSession,
  mergeExecutorSessionBatches,
  selectExactExecutor,
} = require('../../.home-test-dist/utils/executorSessions.js');

for (const size of [250, 2000]) test(`matches ${size} cached sessions in one pass per revision`, () => {
  let visited = 0;
  const rows = Array.from({ length: size }, (_, n) => ({ get id() { visited++; return String(n); } }));
  rows.push({ id: '0', title: 'duplicate' });
  for (let n = 0; n < size; n++) assert.equal(findCachedSession(rows, String(n)), rows[n]);
  assert.equal(visited, size);
  const updated = { id: '0', privacyRevision: 5, isPrivate: true, pinned: true, trashRevision: 3 };
  const revision = [updated, ...rows.slice(1)];
  assert.equal(findCachedSession(revision, '0'), updated);
  assert.equal(findCachedSession(rows, '0'), rows[0]);
  assert.equal(findCachedSession(undefined, '0'), undefined);
});

test('an explicit remote executor never falls back to home', () => {
  const home = { key: 'local' };
  const remote = { key: 'relay:user:pc_47' };
  const connections = new Map([[remote.key, remote]]);

  assert.equal(selectExactExecutor(connections, home), home);
  assert.equal(selectExactExecutor(connections, home, remote.key), remote);
  assert.equal(selectExactExecutor(connections, home, 'relay:user:offline'), null);
});

test('the same sidecar exposed through local and Relay is rendered once', () => {
  const shared = { id: 'session-1', title: '同一会话' };
  const relay = {
    execKey: 'relay:user:pc_home', execLabel: 'pc_home', execMode: 'relay',
    execIsHome: true, sessions: [shared],
  };
  const local = {
    execKey: 'local', execLabel: '本机', execMode: 'local',
    execIsHome: false, sessions: [shared],
  };
  for (const rows of [
    mergeExecutorSessionBatches([relay, local]),
    mergeExecutorSessionBatches([local, relay]),
  ]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].execKey, 'local');
    assert.equal(rows[0].execMode, 'local');
  }
});

test('different sessions from different executors remain visible', () => {
  const rows = mergeExecutorSessionBatches([
    {
      execKey: 'local', execLabel: '本机', execMode: 'local',
      execIsHome: true, sessions: [{ id: 'local-1' }],
    },
    {
      execKey: 'relay:user:pc_47', execLabel: 'pc_47', execMode: 'relay',
      execIsHome: false, sessions: [{ id: 'remote-1' }],
    },
  ]);

  assert.deepEqual(rows.map((row) => row.id), ['local-1', 'remote-1']);
});
