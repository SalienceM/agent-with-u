const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');
const { compareJavaFlow } = require('../../.home-test-dist/utils/javaFlow.js');
const { narrativePacket, narrativePrompt, parseNarrative, findNarrative } = require('../../.home-test-dist/utils/walkthroughNarrative.js');

const version = (version, files) => ({ version, kind: 'commit', files, analysis: analyzeJava(files), warnings: [], complete: true });
const file = (path, lines) => ({ path, text: lines.join('\n') });
const source = file('Dispatch.java', ['class Dispatch {', '  Ledger ledger;', '  void publish() {', '    commit();', '  }', '  void commit() {}', '}']);
const ledger = file('Ledger.java', ['class Ledger {', '  void writeRecord() {', '    finish();', '  }', '  void finish() {', '    return;', '  }', '}']);
const baseline = version('first', [source, ledger]);
const target = version('second', [{ ...source, text: source.text.replace('    commit();', '    commit();\n    ledger.writeRecord();') }, ledger]);
function packet(b, h, scope = 'scope') {
  const report = { base: b, head: h };
  const flow = compareJavaFlow(b, h);
  return narrativePacket({ ...report, flow }, flow, scope);
}
function value(p) {
  const c = { text: '发布已登记的结果', refs: [p.evidence.find(e => e.base).ref] };
  return { review: p.review, baseline: { task: c, entry: c, subject: null, decision: null, outcome: c, boundary: null },
    core: null, steps: [], branches: [], limits: ['运行结果待确认'] };
}
test('unchanged source retains an evidence-backed baseline, single-version mode rejects a fabricated version delta', () => {
  const p = packet(baseline, baseline);
  assert.equal(p.singleVersion, true);
  assert.ok(p.evidence.length > 0);
  assert.ok(p.paths.some(path => path.side === 'base' && path.refs.length >= 2));
  assert.match(narrativePrompt(p), /单版本基线/);
  const good = value(p);
  assert.deepEqual(parseNarrative('基准发布后登记。\n```json\n' + JSON.stringify(good) + '\n```', p), good);
  assert.throws(() => parseNarrative(JSON.stringify({ ...good, core: good.baseline.task }), p), /单版本/);
  assert.equal(packet(baseline, { ...baseline, version: 'another' }).singleVersion, false);
  assert.notEqual(packet(baseline, baseline, 'different-session').review, p.review);
});
test('a changed caller outside the method index can lead to a frozen declaration without inventing a static edge', () => {
  const head = { ...target, analysis: { ...target.analysis, methods: target.analysis.methods.filter(m => m.path !== 'Dispatch.java') } };
  const p = packet(baseline, head);
  const match = p.hints.find(h => h.name === 'writeRecord');
  assert.ok(match);
  assert.equal(p.evidence.find(e => e.ref === match.site).head.path, 'Dispatch.java');
  const declared = p.evidence.find(e => e.ref === match.declaration);
  assert.equal(declared.head.path, 'Ledger.java');
  assert.ok(declared.head.lines.some(s => s.includes('finish();')));
  assert.ok(!p.paths.some(path => path.refs.includes(match.site)));
  for (const e of p.evidence) for (const side of ['base', 'head']) {
    if (!e[side]) continue;
    const f = (side === 'base' ? baseline : head).files.find(f => f.path === e[side].path);
    for (const row of e[side].lines) {
      const [, line, content] = row.match(/^(\d+) (.*)$/);
      assert.equal(content, f.text.split('\n')[Number(line) - 1]);
    }
  }
});
test('only finalized scoped assistant replies can populate a report; wrong and unknown evidence is rejected', () => {
  const p = packet(baseline, target), payload = value(p);
  const ask = { id: 'q', role: 'user', content: narrativePrompt(p) };
  const answer = { id: 'a', role: 'assistant', content: JSON.stringify(payload) };
  assert.deepEqual(findNarrative([answer], p), {});
  assert.deepEqual(findNarrative([ask, { ...answer, streaming: true }], p), {});
  assert.deepEqual(findNarrative([ask, { ...answer, error: 'lost' }], p), {});
  assert.deepEqual(findNarrative([ask, answer], p).value, payload);
  assert.throws(() => parseNarrative(JSON.stringify({ ...payload, review: 'another' }), p), /另一份/);
  assert.throws(() => parseNarrative(JSON.stringify({ ...payload, core: { text: '结论', refs: ['E999'] } }), p), /证据/);
  assert.throws(() => parseNarrative(JSON.stringify({ ...payload, baseline: {} }), p), /证据/);
});
