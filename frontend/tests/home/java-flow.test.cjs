const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');
const { compareJavaFlow } = require('../../.home-test-dist/utils/javaFlow.js');

function version(text) {
  const files = [{ path: 'Orders.java', text }];
  return { version: 'fixture', kind: 'commit', files, analysis: analyzeJava(files), warnings: [], complete: true };
}
const changes = (before, after) => compareJavaFlow(version(before), version(after)).sites;
const inMethod = (rows, name) => rows.filter(d => (d.head ?? d.base).methodId === name);

test('a changed retry gains the real conflict check and loses its old fixed return', () => {
  const old = 'class Ledger { boolean hasConflict(){return false;} }\nclass Orders { Ledger ledger;\n' +
    'boolean retry(){\n  return false;\n}\nboolean enter(){return retry();} }';
  const after = old.replace('  return false;', '  return ledger.hasConflict();');
  const rows = changes(old, after);
  const branch = inMethod(rows, 'Orders#retry()');
  const added = branch.find(d => d.status === 'added').head;
  assert.deepEqual([added.targetMethodId, added.path, added.line, added.column], ['Ledger#hasConflict()', 'Orders.java', 4, 10]);
  assert.equal(branch.find(d => d.status === 'removed').base.expression, 'return false;');
  assert.equal(rows.find(d => d.head?.methodId === 'Orders#enter()').status, 'unchanged');
  assert.equal(new Set(rows.filter(d => (d.head ?? d.base).kind === 'return').map(d => (d.head ?? d.base).targetId)).size, 2);
});

test('swapping check and write marks both sites, insertion or formatting does not reorder existing steps', () => {
  const s = body => 'class Orders { void check(){} void write(){} void audit(){} void run(){' + body + '} }';
  const rows = inMethod(changes(s('check(); write();'), s('write(); check();')), 'Orders#run()');
  assert.deepEqual(rows.map(r => [r.head.label, r.changes, r.base.order, r.head.order]),
    [['write', ['order'], 2, 1], ['check', ['order'], 1, 2]]);
  const inserted = inMethod(changes(s('check();write();'), s(' check( /* old */ );audit(); write ( );')), 'Orders#run()');
  assert.deepEqual(inserted.map(d => d.status), ['unchanged', 'added', 'unchanged']);
});

test('changed conditions and early returns preserve the correct branch; mutually exclusive calls are never ranked together', () => {
  const s = body => 'class Orders { boolean a,b; void check(){} void write(){} void run(){' + body + '} }';
  const changed = changes(s('if (a) return; write();'), s('if (a && b) return; write();'))[0];
  assert.deepEqual(changed.changes, ['condition']); assert.match(changed.head.guard, /if 不成立.*a && b/);
  const moved = changes(s('if(a){check();}else{write();}'), s('if(a){write();}else{check();}'));
  assert.ok(moved.length === 2 && moved.every(d => d.changes.join() === 'condition'));
  const formatted = changes(s('if(a){check();}'), s('if( /*hi*/ a ) { check( ); }'));
  assert.equal(formatted[0].status, 'unchanged');
});

test('known queue, database and HTTP identifiers produce located clues; unrelated unresolved calls stay unknown', () => {
  const s = body => 'class Orders { void run(){' + body + '} }';
  const statements = ['jdbcTemplate.query("x");', 'retryQueue.offer(1);', 'httpClient.send(req);', 'unknown.run();'];
  const diff = compareJavaFlow(version(s(statements.join('\n'))), version(s([...statements].reverse().join('\n'))));
  assert.deepEqual(new Set(diff.sites.map(d => d.head.kind)), new Set(['queue', 'database', 'external']));
  assert.ok(diff.sites.every(d => d.head.certainty === 'candidate' && d.changes.includes('order')));
  assert.ok(diff.warnings.some(w => w.includes('无法绑定')));
});

test('a located mapper call keeps its heuristic category separate; deferred calls retain coverage notices', () => {
  const v = version('class OrderMapper { void insert(){} } class Orders { OrderMapper mapper; void run(){' +
    'mapper.insert(); Runnable task = () -> mapper.insert(); } }');
  const result = compareJavaFlow(v, v);
  assert.equal(result.sites.length, 1);
  const { kind, certainty, kindInferred, targetMethodId } = result.sites[0].head;
  assert.deepEqual([kind, certainty, kindInferred, targetMethodId], ['database', 'direct', true, 'OrderMapper#insert()']);
  assert.ok(result.warnings.some(w => w.includes('延迟执行')));
});

test('proven helper extraction and inlining keep business edges stable and evidence bound to each real method', () => {
  const s = (body, helper = '') => 'class Orders { void validate(){} void write(){} void run(){' + body + '}' + helper + '}';
  const before = s('validate();write();');
  const after = s('parts();', 'private void parts(){validate();write();}');
  for (const [b, h] of [[before, after], [after, before]]) {
    const rows = changes(b, h);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(d => d.status === 'unchanged'));
    for (const d of rows) {
      const extracted = [d.base, d.head].find(site => site.methodId === 'Orders#parts()');
      assert.equal(extracted.flowMethodId, 'Orders#run()');
      assert.equal((b === after ? b : h).slice(extracted.column - 1, extracted.column - 1 + extracted.expression.length), extracted.expression);
    }
  }
  assert.ok(changes(before, s('parts();', '@Deprecated private void parts(){validate();write();}')).some(d => d.status === 'added'));
  assert.ok(changes(before, s('parts();', 'private void parts(){write();validate();}')).some(d => d.status === 'added'));
});

test('legacy snapshots rebuild from frozen files, preserving partial-coverage notices and returning candidates', () => {
  const b = version('class O { void x(int v){} void x(String v){} void run(){x(1);} }');
  delete b.analysis.flow; b.complete = false;
  const result = compareJavaFlow(b, b);
  assert.ok(result.warnings.some(w => w.includes('不完整')));
  assert.equal(result.sites.length, 2); assert.ok(result.sites.every(d => d.head.certainty === 'candidate'));
});
