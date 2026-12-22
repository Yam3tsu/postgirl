const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isGlobalsV1, isGlobalsV2, normalizeGlobalsValues, importGlobals,
  mergeGlobalValues, createWorkspaceGlobals, ensureWorkspaceGlobals,
  exportGlobals, globalVariablesMap
} = require('../backend/globals.cjs');

test('Globals recognizer matches v1 arrays and marked v2 exports only', () => {
  assert.equal(isGlobalsV1([{ key: 'x', value: '1' }]), true);
  assert.equal(isGlobalsV1([]), true);
  assert.equal(isGlobalsV1([{ key: 'x' }]), false);
  assert.equal(isGlobalsV1({ values: [] }), false);
  assert.equal(isGlobalsV2({ name: 'Dev Globals', values: [], variableScope: 'globals' }), true);
  assert.equal(isGlobalsV2({ name: 'Dev', values: [], variableScope: 'environment' }), false);
  assert.equal(isGlobalsV2({ values: [], variableScope: 'globals' }), false);
});

test('Globals normalization keeps first duplicate, scalar values, metadata and secret marker', () => {
  const values = normalizeGlobalsValues([
    { key: ' token ', value: 'first', type: 'secret', enabled: false, contentType: 'text/plain', description: 'API token' },
    { key: 'token', value: 'later' },
    { key: 'count', value: 4 },
    { key: 'flag', value: true }
  ]);
  assert.deepEqual(values, [
    { key: 'token', value: 'first', type: 'secret', enabled: false, secret: true, contentType: 'text/plain', description: 'API token' },
    { key: 'count', value: '4', type: 'default', enabled: true, secret: false },
    { key: 'flag', value: 'true', type: 'default', enabled: true, secret: false }
  ]);
  assert.throws(() => normalizeGlobalsValues({}), /at most 1000/);
  assert.throws(() => normalizeGlobalsValues(Array(1001).fill({ key: 'x', value: 'y' })), /at most 1000/);
  assert.throws(() => normalizeGlobalsValues([null]), /Each Global variable/);
  assert.throws(() => normalizeGlobalsValues([{ key: ' ', value: 1 }]), /names must contain/);
  assert.throws(() => normalizeGlobalsValues([{ key: 'x'.repeat(201), value: 1 }]), /names must contain/);
  assert.throws(() => normalizeGlobalsValues([{ key: 'bad', value: {} }]), /scalar value/);
  assert.throws(() => normalizeGlobalsValues([{ key: 'bad', value: 'x', type: 3 }]), /invalid type/);
  assert.throws(() => normalizeGlobalsValues([{ key: 'bad', value: 'x', contentType: 3 }]), /content type/);
  assert.throws(() => normalizeGlobalsValues([{ key: 'bad', value: 'x', description: {} }]), /description/);
});

test('Globals importer accepts both formats and rejects environment-shaped or unrelated JSON', () => {
  assert.deepEqual(importGlobals([{ key: 'old', value: 1 }]), [
    { key: 'old', value: '1', type: 'default', enabled: true, secret: false }
  ]);
  assert.deepEqual(importGlobals({ name: 'Imported', values: [{ key: 'api', value: 'secret', type: 'secret' }], variableScope: 'globals' })[0], {
    key: 'api', value: 'secret', type: 'secret', enabled: true, secret: true
  });
  assert.throws(() => importGlobals({ name: 'Dev', values: [], variableScope: 'environment' }), /non riconosciuto/);
  assert.throws(() => importGlobals({ info: {}, item: [] }), /non riconosciuto/);
});

test('Globals import union gives incoming values precedence and retains unmatched existing values', () => {
  const merged = mergeGlobalValues(
    [{ key: 'shared', value: 'incoming' }, { key: 'new', value: 'yes' }, { key: 'shared', value: 'ignored' }],
    [{ key: 'shared', value: 'old' }, { key: 'local', value: 'kept' }]
  );
  assert.deepEqual(merged, [
    { key: 'shared', value: 'incoming' }, { key: 'new', value: 'yes' }, { key: 'local', value: 'kept' }
  ]);
});

test('Globals records are workspace-scoped and resolution ignores disabled values', () => {
  const state = { activeWorkspaceId: 'w1', globals: [] };
  const first = ensureWorkspaceGlobals(state, 'w1');
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.match(createWorkspaceGlobals('w2').id, /^[0-9a-f-]{36}$/);
  assert.equal(ensureWorkspaceGlobals(state, 'w1'), first);
  ensureWorkspaceGlobals(state, 'w2');
  first.values = [{ key: 'active', value: 'one' }, { key: 'disabled', value: 'hidden', enabled: false }];
  assert.deepEqual(globalVariablesMap(state), { active: 'one' });
  assert.deepEqual(globalVariablesMap(state, 'w2'), {});
});

test('Globals export emits the v2 schema and preserves supported fields', () => {
  const exported = exportGlobals({ id: 'g1', values: [
    { key: 'api', value: 'token', secret: true, enabled: true, contentType: 'text/plain', description: 'credential' },
    { key: 'off', value: '', enabled: false }
  ] }, { name: 'Workspace' });
  assert.equal(exported.id, 'g1');
  assert.equal(exported.name, 'Workspace Globals');
  assert.equal(exported.variableScope, 'globals');
  assert.equal(exported.exportedUsing, 'Postgirl/0.1.0');
  assert.doesNotThrow(() => new Date(exported.exportedAt).toISOString());
  assert.deepEqual(exported.values, [
    { key: 'api', value: 'token', type: 'secret', enabled: true, contentType: 'text/plain', description: 'credential' },
    { key: 'off', value: '', type: 'default', enabled: false }
  ]);
});

test('earlier variable scopes remain readable in both file runs and the desktop importer', async () => {
  const { portableInput } = require('../backend/cli-files.cjs');
  const fixture = { _desktop_variable_scope: 'globals', name: 'Shared', values: [{ key: 'region', value: 'EU' }] };
  const readFile = async path => JSON.stringify(path === 'globals' ? fixture : {});
  assert.equal(isGlobalsV2(fixture), true);
  assert.equal(isGlobalsV2({ ...fixture, variableScope: 'environment' }), false);
  assert.equal((await portableInput({ globalsPath: 'globals' }, readFile)).globals[0].value, 'EU');
  await assert.rejects(portableInput({ environmentId: 'globals' }, readFile), /environment file/);
  assert.equal(exportGlobals({ values: importGlobals(fixture) }).variableScope, 'globals');
});
