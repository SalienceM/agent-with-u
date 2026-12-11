const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');
const { compareJavaFlow } = require('../../.home-test-dist/utils/javaFlow.js');
const { walkthroughCoverage } = require('../../.home-test-dist/utils/walkthroughCoverage.js');

function side(sources, absentPaths) {
  const files = Object.entries(sources).map(([path, text]) => ({ path, text }));
  return { files, analysis: analyzeJava(files), complete: false, warnings: [], absentPaths };
}
const common = { 'Intake.java': 'class Intake { Receipt receipt; void finish(){receipt.commit();} }' };
const receipt = { 'Receipt.java': 'class Receipt { void commit(){return;} }' };

test('opening a legacy partial pair never turns a displaced file or changed resolution into business changes', () => {
  const report = { base: side({ ...common, ...receipt }), head: side(common) };
  const raw = compareJavaFlow(report.base, report.head);
  assert.ok(raw.sites.some(d => d.status === 'removed'));
  const result = walkthroughCoverage(report, raw);
  assert.deepEqual(result.unknownPaths, ['Receipt.java']);
  assert.equal(result.shared, 1);
  assert.deepEqual(result.changedPaths, []);
  assert.equal(result.methods.filter(m => m.changed).length, 0);
  assert.ok(result.unknownFlow.some(d => d.base.methodId === 'Intake#finish()'));
  assert.ok(result.flow.sites.every(d => d.status === 'unchanged'));
  const method = result.methods.find(m => m.id === 'Receipt#commit()');
  assert.equal(method.sampleOnly, true);
  assert.equal(method.incoming[0].status, 'unverified');
  assert.ok(raw.sites.some(d => d.status === 'removed'));
});

test('an explicit frozen absence permits a real new definition inside an otherwise partial comparison', () => {
  const report = { base: side(common, ['Receipt.java']), head: side({ ...common, ...receipt }, []) };
  const result = walkthroughCoverage(report, compareJavaFlow(report.base, report.head));
  assert.deepEqual(result.unknownPaths, []);
  assert.ok(result.methods.find(m => m.id === 'Receipt#commit()').changed);
  assert.equal(result.methods.find(m => m.id === 'Receipt#commit()').incoming[0].status, 'unverified');
  // Extant definitions and direct source edits in shared files remain usable when other files are omitted.
  const newer = side({ 'Intake.java': common['Intake.java'].replace('receipt.commit();', 'if(receipt!=null) receipt.commit();'), ...receipt });
  const updated = { base: report.head, head: newer };
  const compared = walkthroughCoverage(updated, compareJavaFlow(updated.base, updated.head));
  assert.deepEqual(compared.changedPaths, ['Intake.java']);
  assert.ok(compared.flow.sites.some(s => s.changes.includes('condition')));
});
