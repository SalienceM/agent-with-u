const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeJava } = require('../../.home-test-dist/utils/javaWalkthrough.js');
const { compareJavaFlow } = require('../../.home-test-dist/utils/javaFlow.js');
const { suggestWalkFlowGroups, applyWalkFlowGroups, restoreWalkFlowGroups, moveWalkMembers } = require('../../.home-test-dist/utils/walkFlowGroups.js');

function fixture(base, head = base) {
  function version(text) {
    const files = [{ path: 'Flow.java', text }];
    return { files, analysis: analyzeJava(files), warnings: [], complete: true };
  }
  const report = { base: version(base), head: version(head) };
  return suggestWalkFlowGroups(report, compareJavaFlow(report.base, report.head));
}
const oldOrder = 'class Ledger { boolean hasConflict() {return false;} } class OrderService {Ledger l; boolean process(){return l.hasConflict();} boolean retry(){return false;}}';
const newOrder = oldOrder.replace('retry(){return false;', 'retry(){return l.hasConflict();');

test('one shared grouping names business actions and keeps old return evidence identifiable', () => {
  const groups = fixture(oldOrder, newOrder);
  assert.equal(groups.byMember.get('OrderService#retry()').label, '重试订单');
  assert.equal(groups.byMember.get('OrderService#process()').label, '处理订单');
  assert.equal(groups.byMember.get('Ledger#hasConflict()').label, '检查账本冲突');
  const returns = groups.groups.filter(group => group.label.includes('false'));
  assert.equal(returns.length, 2);
  assert.notEqual(returns[0].label, returns[1].label);
  assert.ok(groups.members.get('Ledger#hasConflict()').origin.includes('Flow.java:1'));
});

test('direct same-name delegation can cross class boundaries while unrelated peers remain separate', () => {
  const groups = fixture('class OrderService {Core c; void retryOrder(){c.retryOrder();}} class Core {void retryOrder(){return;}} class Another {void retryOrder(){return;} void run(){retryOrder();}}');
  assert.equal(groups.byMember.get('OrderService#retryOrder()'), groups.byMember.get('Core#retryOrder()'));
  assert.notEqual(groups.byMember.get('Another#retryOrder()'), groups.byMember.get('Core#retryOrder()'));
  assert.notEqual(groups.byMember.get('Another#retryOrder()').label, groups.byMember.get('Core#retryOrder()').label);
});

test('a stable single-entry refinement shares the parent business action and retains separate evidence', () => {
  const model = fixture('class Rules { void validateOrder(){validateOrderHeader(); validateOrderItems();} void validateOrderHeader(){} void validateOrderItems(){} }');
  const group = model.byMember.get('Rules#validateOrder()');
  assert.equal(group.label, '校验订单');
  assert.deepEqual(group.memberIds.sort(), ['Rules#validateOrder()', 'Rules#validateOrderHeader()', 'Rules#validateOrderItems()']);
  const item = model.members.get('Rules#validateOrderItems()');
  assert.match(item.origin, /validateOrderItems/);
  assert.match(item.groupReason, /validateOrder/);
  const split = applyWalkFlowGroups(model, moveWalkMembers(model.groups, [item.id], { id: 'separate', label: '核对明细' }));
  assert.equal(split.byMember.get(item.id).label, '核对明细');
});

test('different responsibilities, guard changes, multiple callers and queue boundaries remain observable', () => {
  const base = 'class Rules { boolean audit; Queue queue; void validateOrder(){validateOrderItems(); validateOrderHeader(); validateOrderTotals(); saveOrder();} void validateOrderItems(){queue.offer(1);} void validateOrderHeader(){} void validateOrderTotals(){} void second(){validateOrderTotals();} void saveOrder(){} }';
  const head = base.replace('validateOrderItems(); validateOrderHeader();', 'validateOrderItems(); if(audit) validateOrderHeader();');
  const model = fixture(base, head);
  const parent = model.byMember.get('Rules#validateOrder()');
  for (const method of ['validateOrderItems', 'validateOrderHeader', 'validateOrderTotals', 'saveOrder']) {
    const child = model.byMember.get('Rules#' + method + '()');
    assert.ok(child);
    assert.notEqual(child, parent);
  }
});

test('moving, merging, splitting and renaming keep both versions and leave the saved model untouched', () => {
  const model = fixture(oldOrder, newOrder);
  const retry = model.byMember.get('OrderService#retry()'), normal = model.byMember.get('OrderService#process()');
  const merged = applyWalkFlowGroups(model, moveWalkMembers(model.groups, retry.memberIds, normal));
  assert.deepEqual(merged.byMember.get('OrderService#retry()').memberIds.sort(), [...normal.memberIds, ...retry.memberIds].sort());
  const split = applyWalkFlowGroups(model, moveWalkMembers(merged.groups, retry.memberIds, { id: 'user:recover', label: '补偿处理' }));
  assert.equal(split.byMember.get('OrderService#retry()').label, '补偿处理');
  assert.equal(model.byMember.get('OrderService#retry()').label, '重试订单');
  assert.deepEqual([...split.members.keys()].sort(), [...model.members.keys()].sort());
});

test('incomplete or ambiguous drafts cannot remove steps from the graph', () => {
  const model = fixture(oldOrder, newOrder), groups = model.groups;
  assert.throws(() => applyWalkFlowGroups(model, groups.slice(1)), /每个步骤/);
  assert.throws(() => applyWalkFlowGroups(model, groups.map((g, i) => i ? g : { ...g, memberIds: [...g.memberIds, g.memberIds[0]] })), /重复/);
  assert.throws(() => applyWalkFlowGroups(model, groups.map((g, i) => i ? g : { ...g, label: ' ' })), /名称/);
  assert.throws(() => applyWalkFlowGroups(model, groups.map((g, i) => i === 1 ? { ...g, id: groups[0].id } : g)), /重复/);
});

test('a reanalyzed frozen pair retains confirmed members and exposes newly collected steps', () => {
  const model = fixture(oldOrder, newOrder), [first, ...remaining] = model.groups;
  const saved = [{ ...first, label: '人工确认', memberIds: [...first.memberIds, 'old:missing'] }];
  const restored = restoreWalkFlowGroups(model, saved);
  assert.equal(restored.adjusted, true);
  assert.equal(restored.grouping.byMember.get(first.memberIds[0]).label, '人工确认');
  assert.equal(restored.grouping.byMember.has('old:missing'), false);
  for (const g of remaining) assert.ok(restored.grouping.byMember.has(g.memberIds[0]));
  const again = restoreWalkFlowGroups(model, restored.grouping.groups);
  assert.equal(again.adjusted, false);
});
