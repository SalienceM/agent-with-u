const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava, compareJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');

const source = (path, text) => ({ path, text });
const service = source('p/Service.java', 'package p; public class Service { public void run(){} public static void log(int i){} }');

test('declared receivers, imports, fields, local shadowing, multiple types and qualified static calls', () => {
  const client = source('q/Client.java', [
    'package q; import p.Service; import static p.Service.log;',
    'class Client { Service svc; void use(Service arg) {',
    '  svc.run(); arg.run(); this.svc.run(); p.Service.log(1); Service.log(2); log(3);',
    '  { Other svc = new Other(); svc.run(); } svc.run();',
    '  { Missing Service = null; Service.log(7); }',
    '  external.run(); factory().run(); new Service().run();',
    '  String s = "svc.run()"; /* svc.run() */',
    '} class Nested { void go(){svc.run();} } }',
    'class Other { void run(){} }',
  ].join('\n'));
  const a = analyzeJava([service, client, source('elsewhere/Service.java', 'package elsewhere; class Service { void run(){} }')]);
  assert.equal(a.calls.filter(c => c.calleeId === 'p.Service#run()').length, 6);
  assert.equal(a.calls.filter(c => c.calleeId === 'p.Service#log(int)').length, 3);
  assert.equal(a.calls.filter(c => c.calleeId === 'q.Other#run()').length, 1);
  assert.ok(a.calls.every(c => c.certainty === 'direct'));
  assert.deepEqual(a.calls.filter(c => c.line === 3).map(c => c.column), [3, 14, 25, 41, 59, 75]);
  assert.ok(a.calls.some(c => c.callerId === 'q.Client.Nested#go()'));
  assert.ok(a.warnings.some(s => s.includes('4 处调用无法绑定')));
});

test('recursion and repeated sites survive; overloads use arity, equal arity remains ambiguous', () => {
  const a = analyzeJava([source('A.java', [
    'class A { void f() { this.f(); f(); f(1); f(1, 2); f( /* empty */ ); }',
    'void f(int x){} void f(String s){} void f(int a, int b){} }',
  ].join('\n'))]);
  assert.equal(a.calls.filter(c => c.calleeId === 'A#f()' && c.certainty === 'direct').length, 3);
  assert.deepEqual(a.calls.filter(c => c.certainty === 'candidate').map(c => c.calleeId).sort(), ['A#f(String)', 'A#f(int)']);
  assert.equal(a.calls.find(c => c.calleeId === 'A#f(int,int)').certainty, 'direct');
  assert.ok(a.warnings.some(s => s.includes('1 处调用存在')));
});

test('deferred scopes, generic shadowing and unresolved receivers never become direct callers', () => {
  const a = analyzeJava([source('A.java', [
    'class T { static void go(){} }',
    'class A { void go(){} <T> void use(T t, T[] ts) { t.go(); ts.go(); unknown.go();',
    '  Runnable a = this::go; Runnable b = () -> go();',
    '  Object c = new Object(){ void start(){ go(); } };',
    '  class Inside { void start(){ go(); } }',
    '} }',
  ].join('\n'))]);
  assert.deepEqual(a.calls, []);
  assert.ok(a.warnings.some(s => s.includes('3 处调用无法绑定')));
  assert.ok(a.warnings.some(s => s.includes('已略过')));
});

test('colliding package-qualified types, malformed and oversized files make coverage partial', () => {
  const a = analyzeJava([service, { ...service, path: 'duplicate/Service.java' },
    source('Bad.java', 'class Bad { public void fail('), source('Huge.java', ' '.repeat(524289)),
    source('Call.java', 'import p.Service; class Call { void test(Service x){ x.run(); } }')]);
  assert.deepEqual(a.calls, []);
  assert.deepEqual(a.methods.map(m => m.owner), ['Call']);
  assert.ok(a.warnings.some(s => s.includes('Bad.java:')));
  assert.ok(a.warnings.some(s => s.includes('上限')));
  assert.ok(a.warnings.some(s => s.includes('重复')));
});

test('compare preserves multiplicity and each frozen location, and identifies changed guards and arguments', () => {
  const file = (path, flag, n, repeated) => source(path, [
    'import p.Service;', 'class Client {', '  void use(Service s) {',
    '    if (' + flag + ') s.run();', '    Service.log(' + n + ');',
    ...Array(repeated).fill('    s.run();'), '  }', '}',
  ].join('\n'));
  const before = analyzeJava([service, file('old/C.java', 'true', '1', 2)]);
  const after = analyzeJava([service, file('new/C.java', 'false', '2', 1)]);
  const deltas = compareJava(before, after);
  const run = deltas.find(d => d.id === 'p.Service#run()');
  assert.ok(run.changed);
  assert.deepEqual(run.incoming.map(c => c.status), ['modified', 'unchanged', 'removed']);
  assert.equal(run.incoming[0].base.guard, 'if (true)');
  assert.equal(run.incoming[0].head.guard, 'if (false)');
  assert.equal(run.incoming[2].base.line, 7);
  assert.equal(run.incoming[1].head.path, 'new/C.java');
  assert.equal(deltas.find(d => d.id === 'p.Service#log(int)').incoming[0].status, 'modified');
  const same = analyzeJava([service, { ...file('old/C.java', 'true', '1', 2), text: '\n' + file('old/C.java', 'true', '1', 2).text }]);
  assert.ok(compareJava(before, same).every(d => !d.changed));
});

test('unrelated sites and different calling methods stay added or removed', () => {
  const before = analyzeJava([service, source('C.java', 'import p.Service; class C { void old(){Service.log(1);} void both(){\nService.log(2);\n} }')]);
  const after = analyzeJava([service, source('C.java', 'import p.Service; class C { void next(){Service.log(1);} void both(){\n\nService.log(3);\n} }')]);
  const deltas = compareJava(before, after);
  const sites = deltas.find(d => d.id === 'p.Service#log(int)').incoming;
  assert.deepEqual(sites.map(d => d.status), ['added', 'added', 'removed', 'removed']);
  assert.equal(deltas.find(d => d.id === 'C#old()').head, undefined);
  assert.equal(deltas.find(d => d.id === 'C#next()').base, undefined);
});

test('a new retry caller makes an unchanged query method visible with precise evidence in the target file', () => {
  const api = source('store/Catalog.java', 'package store; public class Catalog { public void query(String id){} }');
  const client = source('routes/Get.java', 'package routes;\r\nimport store.Catalog;\r\nclass Get {\r\n  void read(Catalog c){ c.query("id"); }\r\n}');
  const retry = source('routes/Retry.java', 'package routes;\rimport store.Catalog;\rclass Retry {\r  void again(Catalog c) {\r    c.query("id");\r  }\r}');
  const [base, head] = [[client, api], [client, api, retry]].map(analyzeJava);
  const query = compareJava(base, head).find(m => m.id === 'store.Catalog#query(String)');
  assert.ok(query.changed);
  assert.equal(query.base.sourceHash, query.head.sourceHash);
  assert.deepEqual(query.incoming.map(i => i.status), ['unchanged', 'added']);
  const call = query.incoming[1].head;
  assert.deepEqual([call.path, call.line, call.column], ['routes/Retry.java', 5, 5]);
  assert.equal(retry.text.split('\r')[call.line - 1].slice(call.column - 1), call.expression + ';');
});

test('method identity follows explicitly imported parameter types and the declaration line follows annotations', () => {
  const version = (pkg, param) => analyzeJava([source('C.java', [
    'import ' + pkg + '.Item;', 'class C {', '  @Deprecated', '  void take(' + param + ' item) {}', '}',
  ].join('\n'))]);
  const old = version('v1', 'Item'), qualified = version('v1', 'v1.Item'), other = version('v2', 'Item');
  assert.equal(old.methods[0].line, 4);
  assert.equal(old.methods[0].id, qualified.methods[0].id);
  assert.notEqual(old.methods[0].id, other.methods[0].id);
});

test('member chains resolve fields in the declaring class and simple casts do not guess intersection targets', () => {
  const foreign = source('lib/Target.java', 'package lib; public class Target { public void run(){} }');
  const box = source('box/Box.java', 'package box; import lib.Target; public class Box { public Target first, second; }');
  const client = source('use/Outer.java', [
    'package use; import box.Box; import lib.Target;',
    'class Outer { Box left, right; Target original; class Inner {',
    '  class Target { void run(){} }',
    '  void inspect(Target t, Object raw) {',
    '    t.run(); ((Target)raw).run();',
    '    original.run(); right.second.run(); left.first.run();',
    '    ((Unknown)raw).run(); ((Target & Unknown)raw).run(); acquire().first.run();',
    '  }',
    '} }',
  ].join('\n'));
  const a = analyzeJava([client, box, foreign]);
  assert.deepEqual(a.calls.map(c => c.calleeId), [
    'use.Outer.Inner.Target#run()', 'use.Outer.Inner.Target#run()',
    'lib.Target#run()', 'lib.Target#run()', 'lib.Target#run()',
  ]);
  assert.ok(a.warnings.some(s => s.includes('4 处调用无法绑定')));
});
