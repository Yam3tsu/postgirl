const test = require('node:test');
const assert = require('node:assert/strict');
const { snapshot, validate, install, decode, scopes, INVALID } = require('../backend/workspace-format.cjs');
const { mergeSnapshots } = require('../backend/workspace-merge.cjs');

const requestFile = 'collections/collection/requests/r.json';
const folderFile = 'collections/collection/folders/f.json';
const collectionFile = 'collections/collection/collection.json';
const workspaceId = 'team';
const row = { id: 'one', workspaceId, createdAt: '2026-01-01' };
function fixture() {
  const request = { id: 'r', name: 'Search', method: 'PUT', url: 'https://example.test/items', body: 'old', headers: { Accept: 'application/json' } };
  return {
    activeWorkspaceId: workspaceId,
    workspaces: [{ ...row, id: workspaceId, name: 'Team' }],
    collections: [{ ...row, id: 'collection', name: 'Catalog', items: [{ id: 'f', name: 'Folder', item: [request] }] },
      { id: 'other', workspaceId: 'private', items: [{ name: 'Private' }] }],
    globals: [{ ...row, values: [{ key: 'city', value: 'Rome' }] }],
    flows: [{ ...row, steps: [{ requestId: 'r' }] }],
    apiSpecs: [{ ...row, source: 'openapi: 3.0.0' }],
    environments: [{ id: 'none', builtIn: true }, { ...row, values: [] }],
    history: [{ ...row, request, method: 'PUT', url: request.url }],
    headerPresets: [{ ...row, headers: [] }], performanceRuns: [row], runnerRuns: [row],
    settings: { theme: 'local' }, cookieJar: { cookies: ['local'] }, editorSessions: [{ workspaceId, tabs: [] }]
  };
}

test('repository snapshot round trips every workspace scope, preserving nested folders, order and foreign data', () => {
  const state = fixture();
  state.collections[0].items.push({ id: '../unsafe/path', url: 'https://example.test/new', method: 'GET' });
  const files = snapshot(state, workspaceId);
  validate(files);
  assert.ok(Object.keys(files).some(path => path.startsWith('collections/collection/requests/~')));
  assert.ok(!JSON.stringify(files).includes('Private'));
  assert.ok(!JSON.stringify(files).includes('cookieJar'));
  const target = fixture();
  target.activeEnvironmentId = 'old';
  target.collections[0].items = [];
  install(target, workspaceId, files);
  assert.equal(target.activeEnvironmentId, null);
  assert.equal(target.collections[0].workspaceId, 'private');
  for (const scope of scopes) assert.deepEqual(target[scope].filter(r => r.workspaceId === workspaceId), state[scope].filter(r => r.workspaceId === workspaceId));
  assert.deepEqual(snapshot(target, workspaceId), files);
});

test('literal credentials are local, portable variable references survive and lookups do not rely on array order', () => {
  const state = fixture();
  const req = state.collections[0].items[0].item[0];
  req.auth = { type: 'basic', values: [{ key: 'password', value: 'example-private' }] };
  req.headers.Authorization = 'Bearer {{value}}';
  req.headers.Cookie = 'example-private';
  state.globals[0].values.push({ key: 'local', secret: true, value: 'example-private' });
  const files = snapshot(state, workspaceId);
  validate(files);
  assert.ok(!JSON.stringify(files).includes('example-private'));
  assert.equal(files[requestFile].request.headers.Authorization, 'Bearer {{value}}');
  files['globals.json'].values.reverse();
  install(state, workspaceId, files);
  assert.equal(state.globals[0].values[0].value, 'example-private');
  assert.equal(state.collections[1].items[0].item[0].headers.Cookie, 'example-private');
  assert.equal(decode(files, 'other').globals[0].values[0].value, null);
});

test('repository validation rejects unknown files, malformed records, cycles, unsupported versions and credentials', () => {
  for (const change of [
    f => { delete f['globals.json']; }, f => { f['workspace.json'].version++; },
    f => { f['workspace.json'].unexpected = true; }, f => { f['other.json'] = {}; },
    f => { f[folderFile].parentId = 'f'; }, f => { f[requestFile].request.id = 'elsewhere'; },
    f => { f[requestFile].request.headers = []; }, f => { f[requestFile].request.headers.Authorization = 'private'; },
    f => { f[requestFile].request.auth = { values: [null] }; },
    f => { f['globals.json'].values = [42]; }, f => { f[requestFile].request.encryptedHeaders = {}; },
    f => { f[requestFile].request.url = 23; }, f => { f[requestFile].position = -1; },
    f => { f['environments/one.json'].record.builtIn = true; }
  ]) {
    const files = snapshot(fixture(), workspaceId);
    change(files);
    assert.throws(() => validate(files), { message: INVALID });
  }
});

test('secret URL literals block publication, declared private slots survive a pull and gRPC history round trips', () => {
  const state = fixture();
  const req = state.collections[0].items[0].item[0];
  for (const url of ['https://name:example@example.test/', 'https://example.test/items?access_token=example']) {
    req.url = url;
    assert.throws(() => snapshot(state, workspaceId), /credentials/);
  }
  req.url = 'https://example.test/items?access_token={{secret}}';
  state.environments[1].values.push({ key: 'secret', value: 'sample', secret: true });
  state.history.push({ ...row, id: 'two', method: 'gRPC', url: 'localhost/Example/Get', request: { grpc: {} } });
  const files = snapshot(state, workspaceId);
  validate(files);
  assert.equal(files['environments/one.json'].record.values[0].value, null);
  install(state, workspaceId, files);
  assert.equal(state.environments[1].values[0].value, 'sample');
  assert.deepEqual(snapshot(state, workspaceId), files);
  files[requestFile].request.body = 'Bearer ' + 'x'.repeat(28);
  assert.throws(() => validate(files), /credentials/);
});

test('three-way merge preserves separate header edits, resolves same-field edits and handles delete/edit conflicts', () => {
  const base = snapshot(fixture(), workspaceId);
  const local = structuredClone(base), remote = structuredClone(base);
  const left = local[requestFile].request, right = remote[requestFile].request;
  left.headers.A = 'one'; right.headers.B = 'two';
  left.updatedAt = '2026-01-02'; right.updatedAt = '2026-02-02';
  let { merged, conflicts } = mergeSnapshots(base, local, remote);
  assert.deepEqual(conflicts, []);
  assert.equal(merged[requestFile].request.headers.A, 'one');
  assert.equal(merged[requestFile].request.headers.B, 'two');
  assert.equal(merged[requestFile].request.updatedAt, right.updatedAt);
  left.url += '/mine'; right.url += '/theirs';
  assert.deepEqual(mergeSnapshots(base, local, remote).conflicts[0].fields, ['request.url']);
  const chosen = mergeSnapshots(base, local, remote, { [requestFile]: 'remote' });
  assert.equal(chosen.merged[requestFile].request.url, right.url);
  assert.equal(chosen.merged[requestFile].request.headers.A, 'one');
  for (const file of [collectionFile, folderFile, requestFile]) delete remote[file];
  assert.equal(mergeSnapshots(base, local, remote).conflicts[0].remote, null);
  validate(mergeSnapshots(base, local, remote, { [requestFile]: 'local' }).merged);
  assert.ok(!mergeSnapshots(base, local, remote, { [requestFile]: 'remote' }).merged[requestFile]);
  delete base[requestFile];
  assert.deepEqual(mergeSnapshots(base, local, remote).conflicts[0].fields, ['parent']);
  local['globals.json'].values[0].value = 'First';
  remote['globals.json'].values[0].value = 'Second';
  assert.equal(mergeSnapshots(base, local, remote).conflicts.find(c => c.file === 'globals.json').kind, 'record');
});

test('independent edits to named variables merge and same-key conflicts keep the other changes', () => {
  const base = snapshot(fixture(), workspaceId);
  const left = structuredClone(base), right = structuredClone(base);
  left['globals.json'].values.push({ key: 'left', value: 'A' });
  right['globals.json'].values.push({ key: 'right', value: 'B' });
  assert.equal(mergeSnapshots(base, left, right).conflicts.length, 0);
  left['globals.json'].values[0].value = 'Turin';
  right['globals.json'].values[0].value = 'Padua';
  assert.deepEqual(mergeSnapshots(base, left, right).conflicts[0].fields, ['values.city.value']);
  const chosen = mergeSnapshots(base, left, right, { 'globals.json': 'remote' });
  assert.deepEqual(chosen.merged['globals.json'].values.map(v => v.value), ['Padua', 'A', 'B']);
});
