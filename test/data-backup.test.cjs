const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspaceGlobals } = require('../backend/globals.cjs');
const { isDataBackup, prepareDataBackup, summarizeDataBackup, importDataBackup, uniqueCollectionName } = require('../backend/data-backup.cjs');

const collection = (name) => ({ info: { name }, item: [{ name: 'health', request: { method: 'GET', url: `https://${name.toLowerCase()}.example.test/health` } }] });

test('Data Backup recognizer and summary validate the v1 format and report unsupported sections', () => {
  const dump = {
    version: 1,
    collections: [collection('API')],
    environments: [{ name: 'Dev', values: [{ key: 'baseUrl', value: 'https://api.example.test' }] }],
    globals: [{ name: 'Global export', variableScope: 'globals', values: [{ key: 'region', value: 'eu' }] }],
    headerPresets: [{ name: 'JSON' }],
    runsInfo: [{ id: 'run' }],
    customData: { saved: true }
  };
  assert.equal(isDataBackup(dump), true);
  assert.equal(isDataBackup([]), false);
  assert.deepEqual(summarizeDataBackup(dump), {
    version: 1,
    counts: { collections: 1, environments: 1, globals: 1 },
    unsupported: [
      { section: 'headerPresets', label: 'Header presets', count: 1 },
      { section: 'runsInfo', label: 'Collection runs', count: 1 },
      { section: 'customData', label: 'Unrecognized section: customData', count: 1 }
    ]
  });
  assert.equal(prepareDataBackup(dump).collections[0].items[0].name, 'health');
});

test('Data Backup accepts Globals v1 values and converts Globals exported as Environments', () => {
  const prepared = prepareDataBackup({
    version: 1,
    collections: [],
    globals: [{ key: 'legacy', value: 'v1' }],
    environments: [
      { name: 'Dev', values: [{ key: 'baseUrl', value: 'https://dev.example.test', type: 'default' }] },
      { name: 'My Workspace - globals', values: [{ key: 'fromEnvironment', value: 'global', enabled: true }] }
    ]
  });
  assert.equal(prepared.environments.length, 1);
  assert.deepEqual(prepared.globals.map(({ key, value }) => ({ key, value })), [
    { key: 'legacy', value: 'v1' }, { key: 'fromEnvironment', value: 'global' }
  ]);
});

test('Data Backup rejects bad versions, malformed sections, duplicate environment keys, and bad Collections', () => {
  assert.throws(() => prepareDataBackup({ version: 2, collections: [] }), /v1/);
  assert.throws(() => prepareDataBackup({ version: 1, collections: {}, environments: [] }), /v1/);
  assert.throws(() => prepareDataBackup({ version: 1, collections: [], headerPresets: {} }), /must be an array/);
  assert.throws(() => prepareDataBackup({ version: 1, collections: [], environments: [{ name: 'Bad', values: [{ key: 'x', value: 1 }, { key: 'x', value: 2 }] }] }), /duplicate key/);
  assert.throws(() => prepareDataBackup({ version: 1, collections: [{ info: {}, item: [] }] }), /Collection v2.1/);
  assert.throws(() => prepareDataBackup({ version: 1, collections: [], globals: [{ name: 'Wrong scope', values: [] }] }), /invalid Globals/);
});

test('Data Backup merge copies collection conflicts, creates Environments, and gives imported Globals priority', () => {
  const existingWorkspaceId = 'workspace-a';
  const otherWorkspaceId = 'workspace-b';
  const state = {
    activeWorkspaceId: existingWorkspaceId,
    workspaces: [{ id: existingWorkspaceId, name: 'A' }, { id: otherWorkspaceId, name: 'B' }],
    collections: [
      { id: 'existing', workspaceId: existingWorkspaceId, name: 'API', items: [] },
      { id: 'other', workspaceId: otherWorkspaceId, name: 'API', items: [] }
    ],
    environments: [],
    globals: [createWorkspaceGlobals(existingWorkspaceId), createWorkspaceGlobals(otherWorkspaceId)]
  };
  state.globals[0].values = [{ key: 'shared', value: 'old', enabled: true }, { key: 'keep', value: 'yes', enabled: true }];
  const result = importDataBackup(state, existingWorkspaceId, {
    version: 1,
    collections: [collection('API'), collection('API')],
    environments: [{ name: 'Dev', values: [{ key: 'baseUrl', value: 'https://dev.example.test' }] }],
    globals: [{ name: 'Backup Globals', variableScope: 'globals', values: [{ key: 'shared', value: 'new' }, { key: 'added', value: 'yes' }] }]
  });
  assert.equal(result.imported.collections, 2);
  assert.equal(result.imported.environments, 1);
  assert.equal(result.imported.globals, 2);
  assert.equal(result.copiedCollections, 2);
  assert.deepEqual(state.collections.filter((item) => item.workspaceId === existingWorkspaceId).map((item) => item.name), [
    'API', 'API (Imported)', 'API (Imported 2)'
  ]);
  assert.equal(state.collections.find((item) => item.workspaceId === otherWorkspaceId).name, 'API');
  assert.equal(state.environments[0].workspaceId, existingWorkspaceId);
  assert.deepEqual(state.globals[0].values.map((item) => [item.key, item.value]), [
    ['shared', 'new'], ['added', 'yes'], ['keep', 'yes']
  ]);
  assert.deepEqual(state.globals[1].values, []);
});

test('collection copy names remain bounded and case-insensitively unique', () => {
  const used = new Set(['api']);
  assert.equal(uniqueCollectionName('API', used), 'API (Imported)');
  assert.equal(uniqueCollectionName('API', used), 'API (Imported 2)');
  assert.ok(uniqueCollectionName('x'.repeat(250), used).length <= 200);
});
