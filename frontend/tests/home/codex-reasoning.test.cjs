const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCodexRuntimeCatalog, normalizeReasoningEffort: normalize, readCodexRuntimeCatalog: read } =
  require('../../.home-test-dist/utils/codexReasoning.js');
const parse = raw => parseCodexRuntimeCatalog(raw).rows;
const result = { status: 'ok', source: 'codex-app-server', freshness: 'unknown', fetchedAt: '2026-10-13T00:00:00Z',
  modelOptions: [{ id: 'a' }, { id: 'b' }], reasoningCapabilities: [
    { model: 'a', defaultReasoningEffort: 'ultra', supportedReasoningEfforts: [
      { reasoningEffort: 'high', description: 'Native high' }, { reasoningEffort: 'ultra', description: 'Native new effort' }] },
    { model: 'b', defaultReasoningEffort: 'none', supportedReasoningEfforts: [] }] };

test('native per-model order, defaults, descriptions, new effort and empty capabilities survive', () => {
  assert.deepEqual(parse(result), result.reasoningCapabilities);
  assert.notEqual(parse(result)[0], result.reasoningCapabilities[0]);
  assert.deepEqual(parse({ ...result, reasoningCapabilities: undefined }), []);
  assert.equal(normalize(' Ultra '), 'ultra');
  for (const input of [null, {}, 'a'.repeat(65), 'high;cmd', 'high"', 'high\ncmd']) assert.equal(normalize(input), '');
});

test('malformed and duplicate native capabilities never produce a fixed fallback', () => {
  const row = result.reasoningCapabilities[0];
  for (const value of [null, {}, [row, row], [{ ...row, model: 'missing' }],
    [{ ...row, defaultReasoningEffort: 'low' }], [{ ...row, supportedReasoningEfforts: [null] }],
    [{ ...row, supportedReasoningEfforts: Array(33).fill(row.supportedReasoningEfforts[0]) }],
    [{ ...row, supportedReasoningEfforts: [{ reasoningEffort: 'secret;cmd', description: '' }] }]]) {
    assert.throws(() => parse({ ...result, reasoningCapabilities: value }), e => !e.message.includes('secret'));
  }
});

test('in-flight reads coalesce by identity only; completed reads and failures are not cached', async () => {
  let complete, count = 0;
  const loader = () => { count++; return new Promise(resolve => { complete = resolve; }); };
  const a = read('node-A/session/backend', loader);
  assert.equal(read('node-A/session/backend', loader), a);
  await Promise.resolve();
  const b = read('node-B/session/backend', async () => result);
  assert.notEqual(a, b);
  complete(result);
  await Promise.all([a, b]);
  assert.equal(count, 1);
  await read('node-A/session/backend', async () => { count++; return result; });
  assert.equal(count, 2);
  await assert.rejects(read('error', async () => { throw new Error('offline'); }));
  assert.deepEqual((await read('error', async () => result)).rows, result.reasoningCapabilities);
});

test('service tiers use the executor catalog and keep effort available on older nodes', () => {
  const tier = { id: 'priority', name: 'Fast', description: 'increased usage' };
  const capabilities = [{ model: 'b', isDefault: true, serviceTiers: [tier], defaultServiceTier: 'priority' }];
  const readCatalog = (serviceTierCapabilities) => parseCodexRuntimeCatalog({
    ...result, serviceTierCapabilities, resolvedServiceTierModel: 'b',
  });
  assert.deepEqual(readCatalog(capabilities).serviceTierCapabilities, capabilities);
  assert.equal(readCatalog(capabilities).resolvedServiceTierModel, 'b');
  const futureTiers = Array.from({ length: 32 }, (_, i) => ({ ...tier, id: `2x_New-${i}` }));
  const anotherModel = { model: 'a', isDefault: false, serviceTiers: [{ ...tier, id: 'default' }, ...futureTiers],
    defaultServiceTier: '2x_New-3' };
  assert.deepEqual(readCatalog([anotherModel, ...capabilities]).serviceTierCapabilities, [anotherModel, ...capabilities]);
  assert.deepEqual(readCatalog([anotherModel, ...capabilities, ...capabilities]).serviceTierCapabilities, [anotherModel]);
  assert.deepEqual(readCatalog([{ ...anotherModel, defaultServiceTier: 'missing' }]).serviceTierCapabilities,
    [{ ...anotherModel, defaultServiceTier: null }]);
  for (const invalid of [undefined, [null], [{ ...capabilities[0], model: 'missing' }],
    [{ ...capabilities[0], serviceTiers: [tier, tier] }]]) {
    assert.deepEqual(readCatalog(invalid).serviceTierCapabilities, []);
    assert.deepEqual(readCatalog(invalid).rows, result.reasoningCapabilities);
  }
});
