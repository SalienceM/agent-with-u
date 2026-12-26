const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reviewProject, fileChange, fileLocation, lineLocation, followCall, methodChoices, sameReviewLines } =
  require('../../.home-test-dist/utils/javaReviewOverview.js');

const method = (id, file, line, targets = []) => ({
  id, file, line, end: line + 3, features: [], calls: targets.map(target => ({ target, line: line + 1 })),
});
const api = 'src/Api.java', service = 'src/Service.java';
function report() {
  const side = (target) => ({
    files: [api, service, 'resources/map.xml', 'shared/Api.java', target + '.java'],
    methods: [
      method('handle', api, 3, ['load']), method('export', api, 9, ['load']),
      method('load', service, 20, [target, 'other']), method('other', service, 5),
      method(target, target + '.java', 12, ['load']),
    ],
  });
  return { base: side('old'), head: side('now'), changedFiles: ['now.java', 'old.java', service],
    entries: [{ id: 'handle', changes: ['load'], status: 'changed' }], unmappedFiles: [] };
}

test('frozen directory preserves unchanged files without symbols and distinct same-named files', () => {
  const p = reviewProject(report());
  assert.equal(p.partial, false);
  assert.deepEqual(p.tree.folders.get('resources').files, ['resources/map.xml']);
  assert.deepEqual(p.tree.folders.get('shared').files, ['shared/Api.java']);
  assert.equal(p.tree.folders.get('src').changed, true);
  assert.deepEqual(p.initial, { file: service, method: 'load', side: 'head', line: 20 });
  assert.equal(fileLocation(p, 'old.java').side, 'base');
  assert.equal(fileLocation(p, 'now.java').side, 'head');
  assert.equal(fileLocation(p, 'shared/Api.java').method, '');
});

test('change inventory uses unique report paths and frozen sides, independent of live Git status', () => {
  const r = report();
  r.changedFiles.push(api, 'shared/Api.java', 'old.java');
  r.unmappedFiles.push('shared/Api.java', 'resources/map.xml');
  r.lineGaps = [{ file: 'resources/map.xml', side: 'base', line: 8 }];
  r.head.workspace = { deleted: [api], staged: ['unrelated.java'] };
  const p = reviewProject(r);
  assert.deepEqual(p.changes, ['now.java', 'old.java', 'resources/map.xml', 'shared/Api.java', api, service]);
  assert.deepEqual(p.changes.map(path => fileChange(p, path)), ['A', 'D', 'M', 'M', 'M', 'M']);
  assert.equal(fileChange(p, 'unrelated.java'), undefined);
});

test('legacy normalization ignores BOM, line-ending style and final terminator only', () => {
  assert.ok(sameReviewLines('abc\ndef', '\uFEFFabc\r\ndef\r\n'));
  assert.ok(sameReviewLines('abc\rdef', 'abc\ndef\n'));
  assert.ok(sameReviewLines('', ''));
  for (const [left, right] of [[null, ''], ['', null], [null, null], ['', '\n'], ['\n', '\n\n'], ['v', 'v '], ['x', 'y']]) {
    assert.equal(sameReviewLines(left, right), false);
  }
});

test('format-only paths do not reappear from unmapped files or line gaps, one-sided files remain changes', () => {
  const r = report();
  r.formatOnly = [service, 'resources/map.xml', 'old.java', 'now.java'];
  r.unmappedFiles = [service, 'resources/map.xml'];
  r.lineGaps = [{ file: service, line: 7, side: 'base' }];
  const p = reviewProject(r);
  assert.deepEqual(p.changes, ['now.java', 'old.java']);
  assert.equal(p.initial.file, 'now.java');
  assert.equal(fileChange(p, service), undefined);
  assert.equal(p.tree.folders.get('src').changed, false);
  assert.ok(p.files.includes(service));
  assert.equal(p.gaps.has(service), false);
});

test('old reports fall back to available methods, mappings and unassociated changes only', () => {
  const r = report();
  delete r.head.files;
  delete r.base.files;
  r.head.methods[0].features = [{ file: 'resources/map.xml', line: 11, end: 19 }];
  r.unmappedFiles = ['config.json'];
  const p = reviewProject(r);
  assert.equal(p.partial, true);
  assert.equal(p.files.includes('shared/Api.java'), false);
  assert.equal(p.files.includes('config.json'), true);
  assert.equal(p.files.includes('resources/map.xml'), true);
  assert.equal(fileChange(p, 'old.java'), '?');
  assert.equal(fileChange(p, 'now.java'), '?');
  assert.equal(fileChange(p, service), 'M');
  assert.equal(fileChange(p, 'config.json'), '?');
  assert.equal(lineLocation(p, { side: 'head', file: 'resources/map.xml', line: 15 }).method, 'handle');
  assert.equal(lineLocation(p, { side: 'base', file: 'resources/map.xml', line: 15 }).method, '');
});

test('the source line wins over a stale method and cannot cross versions', () => {
  const p = reviewProject(report());
  assert.equal(lineLocation(p, { side: 'head', file: api, line: 10 }, 'handle').method, 'export');
  assert.equal(lineLocation(p, { side: 'head', file: api, line: 1 }, 'handle').method, '');
  assert.equal(lineLocation(p, { side: 'base', file: 'now.java', line: 12 }).method, '');
  assert.deepEqual(methodChoices(p, service).map(p => p.method), ['other', 'load']);
  assert.deepEqual(methodChoices(p, 'old.java', 'head'), []);
});

test('a selected path only follows edges of the chosen version and branches at the current method', () => {
  const p = reviewProject(report());
  const path = followCall(p, p.initial, ['load'], 'handle', true);
  assert.deepEqual(path, ['handle', 'load']);
  assert.deepEqual(followCall(p, p.initial, ['load', 'now'], 'export', true), ['export', 'load', 'now']);
  assert.deepEqual(followCall(p, p.initial, path, 'now', false), ['handle', 'load', 'now']);
  assert.equal(followCall(p, p.initial, path, 'old', false), undefined);
  assert.equal(followCall(p, p.initial, path, 'export', false), undefined);
  assert.deepEqual(followCall(p, { ...p.initial, side: 'base' }, ['load'], 'old', false), ['load', 'old']);
  assert.deepEqual(followCall(p, p.initial, [...path, 'now'], 'other', false), [...path, 'other']);
  assert.deepEqual(followCall(p, p.initial, [...path, 'now'], 'export', true), ['export', 'load', 'now']);
});

test('cycles do not append the same method repeatedly', () => {
  const p = reviewProject(report());
  const path = ['handle', 'load', 'now'];
  assert.deepEqual(followCall(p, fileLocation(p, 'now.java'), path, 'load', false), path);
});

test('a direct call to a later node does not retain an unselected intermediate call', () => {
  const r = report();
  r.head.methods[0].calls.push({ target: 'now', line: 5 });
  const p = reviewProject(r), path = ['handle', 'load', 'now'];
  assert.deepEqual(followCall(p, fileLocation(p, api), path, 'now', false), ['handle', 'now']);
  assert.deepEqual(followCall(p, fileLocation(p, 'now.java'), path, 'handle', true), ['handle', 'now']);
});

test('unknown entries with no change do not replace a detached method', () => {
  const r = report();
  r.entries = Array.from({ length: 228 }, (_, i) => ({ id: String(i), status: 'unknown', changes: [] }));
  r.unreachedMethods = ['load'];
  assert.equal(reviewProject(r).initial.method, 'load');
});

test('unmapped edits retain their side and location, and an empty inventory stays empty', () => {
  const r = report();
  r.lineGaps = [{ file: 'resources/map.xml', line: 8, side: 'base' }];
  const p = reviewProject(r);
  assert.deepEqual(fileLocation(p, 'resources/map.xml'), { file: 'resources/map.xml', line: 8, side: 'base', method: '' });
  const empty = { files: [], methods: [] };
  const emptyProject = reviewProject({ ...r, base: empty, head: empty });
  assert.equal(emptyProject.initial, undefined);
  assert.deepEqual(emptyProject.changes, []);
});
