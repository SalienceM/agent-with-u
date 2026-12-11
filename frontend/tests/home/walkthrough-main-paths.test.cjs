const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');
const { compareJavaFlow } = require('../../.home-test-dist/utils/javaFlow.js');
const { mainPaths, baselinePaths } = require('../../.home-test-dist/utils/walkthroughMainPaths.js');

function snapshot(sources) {
  const files = Object.entries(sources).map(([path, text]) => ({ path, text }));
  return { files, analysis: analyzeJava(files), complete: true, warnings: [] };
}
function compare(base, head) {
  const report = { base: snapshot(base), head: snapshot(head) };
  report.flow = compareJavaFlow(report.base, report.head);
  return report;
}

test('returns distinct business entries connected by direct calls in one version, excluding tests and literal exits', () => {
  const baseline = {
    'API.java': 'class API { Service s; void accept(){s.process();} }',
    'Service.java': 'class Service { boolean ready; Store store; void process(){store.book();} }',
    'Store.java': 'class Store { void book(){flush();} void flush(){} }',
    'Inbox.java': 'class Inbox { void take(){deliver();} void deliver(){send();} void send(){} }',
    'src/test/java/Smoke.java': 'class Smoke { Service s; void check(){s.process();} }',
  };
  const head = { ...baseline, 'Service.java': baseline['Service.java'].replace('store.book();', 'if(ready) store.book();'),
    'Inbox.java': baseline['Inbox.java'].replace('deliver(){send();', 'deliver(){'),
    'src/test/java/Smoke.java': baseline['src/test/java/Smoke.java'].replace('s.process();', '') };
  const report = compare(baseline, head), paths = mainPaths(report, report.flow);
  assert.deepEqual(paths.find(p => p.side === 'head').methods, ['API#accept()', 'Service#process()', 'Store#book()', 'Store#flush()']);
  assert.deepEqual(paths.find(p => p.side === 'base').methods, ['Inbox#take()', 'Inbox#deliver()', 'Inbox#send()']);
  assert.equal(paths.length, 2);
  for (const p of paths) {
    assert.equal(p.startsAtGraphRoot, true);
    assert.equal(p.changedSiteIds.length, 1);
    p.sites.forEach((delta, i) => assert.deepEqual([delta[p.side].methodId, delta[p.side].targetMethodId], p.methods.slice(i, i + 2)));
  }
});

test('side-only background can establish same-version topology but cannot serve as an addition or removal anchor', () => {
  const base = { 'Pipeline.java': 'class Pipeline { boolean ok; void execute(){book();} void book(){} }' };
  const head = { 'Pipeline.java': base['Pipeline.java'].replace('execute(){book();', 'execute(){if(ok) book();'),
    'Entry.java': 'class Entry { Pipeline p; void run(){p.execute();} }' };
  const report = compare(base, head);
  const reliable = { sites: report.flow.sites.filter(s => s.base && s.head), warnings: [] };
  const [path] = mainPaths(report, reliable);
  assert.deepEqual(path.methods, ['Entry#run()', 'Pipeline#execute()', 'Pipeline#book()']);
  assert.equal(path.sites[0].status, 'added');
  assert.deepEqual(path.changedSiteIds, [path.sites[1].id]);
  assert.deepEqual(mainPaths(report, { sites: [], warnings: [] }), []);
});

test('sibling calls never turn into a route, and ambiguous overloads and returns cannot anchor one', () => {
  const source = 'class S { boolean ok; void run(){validate();save();} void validate(){} void save(){} }';
  const report = compare({ 'S.java': source }, { 'S.java': source.replace('validate();save();', 'if(ok) validate(); save();') });
  const [path] = mainPaths(report, report.flow);
  assert.deepEqual(path.methods, ['S#run()', 'S#validate()']);
  const old = 'class C { void choose(int i){} void choose(String s){} int run(){return 0;} }';
  const candidate = compare({ 'C.java': old }, { 'C.java': old.replace('return 0;', 'choose(1); return 1;') });
  assert.deepEqual(mainPaths(candidate, candidate.flow), []);
});

test('deep paths retain their changed site within the limit and cycles do not invent an entry', () => {
  const source = 'class Chain { boolean ready; ' + Array.from({ length: 20 }, (_, i) =>
    'void step' + i + '(){' + (i === 19 ? '' : 'step' + (i + 1) + '();') + '}').join(' ') + '}';
  const deep = compare({ 'Chain.java': source }, { 'Chain.java': source.replace('step18(){step19();', 'step18(){if(ready) step19();') });
  const [path] = mainPaths(deep, deep.flow);
  assert.equal(path.sites.length, 7);
  assert.equal(path.methods.at(-1), 'Chain#step19()');
  assert.equal(path.startsAtGraphRoot, false);
  const cycle = 'class Ring { boolean ok; void a(){b();} void b(){a();} }';
  const ring = compare({ 'Ring.java': cycle }, { 'Ring.java': cycle.replace('a(){b();', 'a(){if(ok) b();') });
  const [closed] = mainPaths(ring, ring.flow);
  assert.deepEqual(closed.methods, ['Ring#a()', 'Ring#b()']);
  assert.equal(closed.startsAtGraphRoot, false);
});

test('baseline paths work with unchanged versions and legacy call-only snapshots, without reading the target', () => {
  const sources = {
    'Orders.java': 'class Orders { Approval a;\n@PostMapping("/orders")\nvoid enter(){a.handle();} }',
    'Approval.java': 'class Approval { Ledger l; void handle(){l.book();} }',
    'Ledger.java': 'class Ledger { void book(){} }',
    'Utility.java': 'class Utility { void start(){one();} void one(){two();} void two(){three();} void three(){four();} void four(){} }',
  };
  const report = compare(sources, sources);
  assert.deepEqual(mainPaths(report, report.flow), []);
  for (const old of [false, true]) {
    const base = snapshot(sources);
    if (old) delete base.analysis.flow;
    const paths = baselinePaths({ base, get head() { throw Error('baseline must not inspect the target'); } });
    assert.deepEqual(paths[0].methods, ['Orders#enter()', 'Approval#handle()', 'Ledger#book()']);
    assert.equal(paths[0].side, 'base');
    assert.deepEqual(paths[0].changedSiteIds, []);
    for (const delta of paths[0].sites) {
      assert.equal(delta.head, undefined);
      assert.equal(delta.base.certainty, 'direct');
      assert.ok(delta.base.expression && delta.base.line);
    }
  }
});

test('separate HTTP and listener entry paths remain available when they converge on the same service', () => {
  const sources = {
    'Controller.java': 'class Controller { Delivery d; @PostMapping void order(){d.dispatch();} }',
    'Inbox.java': 'class Inbox { Delivery d; @KafkaListener void consume(){d.dispatch();} }',
    'Delivery.java': 'class Delivery { void dispatch(){send();} void send(){} }',
    'src/test/java/Fixture.java': 'class Fixture { Delivery d; void run(){d.dispatch();} }',
  };
  const base = snapshot(sources);
  const paths = baselinePaths({ base });
  assert.equal(paths.length, 2);
  assert.deepEqual(new Set(paths.map(p => p.methods[0])), new Set(['Controller#order()', 'Inbox#consume()']));
  for (const path of paths) assert.deepEqual(path.methods.slice(1), ['Delivery#dispatch()', 'Delivery#send()']);
  const revised = compare(sources, { ...sources,
    'Delivery.java': 'class Delivery { boolean ready; void dispatch(){if(ready) send();} void send(){} }' });
  const reached = mainPaths(revised, revised.flow);
  assert.deepEqual(new Set(reached.map(p => p.methods[0])), new Set(['Controller#order()', 'Inbox#consume()']));
  assert.deepEqual(reached[0].changedSiteIds, reached[1].changedSiteIds);
});

test('baseline cycles without observed entries and entirely ambiguous call graphs have no invented start', () => {
  const cycle = snapshot({ 'Ring.java': 'class Ring { void a(){b();} void b(){a();} }' });
  const ambiguous = snapshot({ 'Maybe.java': 'class Maybe { void choose(int i){} void choose(String s){} void run(){choose(1);} }' });
  const isolated = snapshot({ 'Constants.java': 'class Constants { int getFlags(){return 4;} }' });
  for (const base of [cycle, ambiguous, isolated]) assert.deepEqual(baselinePaths({ base }), []);
});

test('a focused baseline route must traverse a matching declaration, path, source or attached business comment', () => {
  const base = snapshot({
    'web/Controller.java': 'class Controller { Ledger l;\n@PostMapping\nvoid enter(){l.close();} }',
    'jobs/Scheduler.java': 'class Scheduler { Ledger l;\n@Scheduled\nvoid dispatch(){l.close();} }',
    'ledger/Ledger.java': 'class Ledger {\n/** 核对批次封口 */\nvoid close(){persist();}\nvoid persist(){} }',
    'retry/Retry.java': 'class Retry {\nvoid run(){rewrite();}\nvoid rewrite(){String audit = "重跑";}\n}',
  });
  const report = { base };
  for (const topic of ['封口', 'Ledger.close', 'ledger/Ledger.java']) {
    const result = baselinePaths(report, topic);
    assert.deepEqual(new Set(result.map(p => p.methods[0])), new Set(['Controller#enter()', 'Scheduler#dispatch()']));
    assert.ok(result.every(p => p.methods.includes('Ledger#close()')));
  }
  assert.deepEqual(baselinePaths(report, '重跑').map(p => p.methods), [['Retry#run()', 'Retry#rewrite()']]);
  assert.deepEqual(baselinePaths(report, '未出现的主题'), []);
  assert.deepEqual(baselinePaths(report, 'jobs/Scheduler.java').map(p => p.methods[0]), ['Scheduler#dispatch()']);
});

test('a shorter normal continuation leads before longer conditional rejection, lookup and audit paths', () => {
  const base = snapshot({
    'Command.java': 'class Command { boolean invalid; History history;\n' +
      'int retry(){\n history.find();\n if(invalid) return history.reject();\n reopen();\n return history.record();\n}\nvoid reopen(){}\n}',
    'History.java': 'class History { Store s; int reject(){return record();} int record(){return find();} int find(){return s.fetch();} }',
    'Store.java': 'class Store { int fetch(){return 0;} }',
  });
  assert.deepEqual(baselinePaths({ base }, 'Command.retry')[0].methods, ['Command#retry()', 'Command#reopen()']);
  const failureOnly = snapshot({
    'Fault.java': 'class Fault { History h; void handle(){h.reject();} }',
    'History.java': 'class History { void reject(){record();} void record(){} }',
  });
  assert.deepEqual(baselinePaths({ base: failureOnly }, 'Fault.handle')[0].methods,
    ['Fault#handle()', 'History#reject()', 'History#record()']);
});
