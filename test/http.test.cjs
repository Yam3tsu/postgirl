const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { readJson, readRequestText } = require('../backend/http.cjs');
const { api, withBackend } = require('./helpers.cjs');

test('local HTTP preserves UTF-8 across every possible chunk boundary and limits byte length', async () => {
  const value = { name: 'Città 🌐 東京' };
  const bytes = Buffer.from(JSON.stringify(value));
  for (let split = 1; split < bytes.length; split++) {
    const stream = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
    assert.deepEqual(await readJson(stream, bytes.length), value);
  }
  await assert.rejects(readJson(Readable.from([bytes]), bytes.length - 1), { statusCode: 413 });
  await assert.rejects(readRequestText(Readable.from([bytes]), 1, 'Too large'), { statusCode: 413, message: 'Too large' });
  assert.deepEqual(await readJson(Readable.from([])), {});
});

test('the local router sends 404 for unsupported operations and unknown namespaces', async t => {
  const { backend } = await withBackend(t);
  for (const route of ['/collections', '/unknown', '/environment/nothing', '/constructor', '/run']) {
    assert.equal((await fetch(backend.origin + '/api' + route)).status, 404, route);
  }
});

test('a refused collection import leaves the workspace writable', async t => {
  const { backend: { origin } } = await withBackend(t);
  const request = { method: 'GET', url: 'https://example.test/', header: [{ key: 'Authorization', value: 'Bearer placeholder' }] };
  const body = { info: { name: 'Refused' }, item: [{ name: 'One', request }] };
  await assert.rejects(api(origin, '/api/import/collection', { body }), /secure storage/);
  assert.deepEqual((await api(origin, '/api/state')).collections, []);
  assert.ok((await api(origin, '/api/collections', { body: { name: 'Saved' } })).id);
});

test('collection edits validate the whole change before updating the name or scripts', async t => {
  const { backend: { origin } } = await withBackend(t);
  const collection = await api(origin, '/api/collections', { body: { name: 'Original' } });
  const body = { name: 'Changed', tests: 'ignored', variables: [{ key: '' }] };
  await assert.rejects(api(origin, '/api/collections/' + collection.id, { method: 'PATCH', body }), { status: 400 });
  assert.deepEqual((await api(origin, '/api/state')).collections, [collection]);
});

test('refused variable edits keep the previous values and allow later saves', async t => {
  const { backend: { origin } } = await withBackend(t);
  const environment = await api(origin, '/api/environments', { body: { name: 'Original' } });
  const values = [{ key: 'key', value: 'test', secret: true }];
  for (const route of ['/api/globals', '/api/environments/' + environment.id]) {
    await assert.rejects(api(origin, route, { method: 'PUT', body: { name: 'Changed', values } }), /secure storage/);
  }
  assert.deepEqual((await api(origin, '/api/globals')).values, []);
  const state = await api(origin, '/api/state');
  assert.deepEqual(state.environments.find(item => item.id === environment.id), environment);
  assert.ok((await api(origin, '/api/collections', { body: {} })).id);
});

test('Git routing accepts known POST actions only', async t => {
  const { backend: { origin }, directory } = await withBackend(t);
  const body = { directory };
  const initialized = await api(origin, '/api/git/init', { body });
  assert.ok(initialized.root);
  assert.deepEqual(await api(origin, '/api/git/status', { body }), initialized);
  await assert.rejects(api(origin, '/api/git/status'), { status: 405 });
  await assert.rejects(api(origin, '/api/git/constructor', { body }), { status: 404 });
});

test('a refused update to an MCP server leaves the original definition usable', async t => {
  const { backend: { origin } } = await withBackend(t);
  const server = await api(origin, '/api/mcp/servers', { body: { name: 'Before', transport: 'stdio', command: 'node' } });
  const route = '/api/mcp/servers/' + server.id;
  const body = { name: 'After', env: { EXAMPLE: 'placeholder' } };
  await assert.rejects(api(origin, route, { method: 'PUT', body }), /secure storage/);
  const [saved] = (await api(origin, '/api/state')).mcpServers;
  assert.equal(saved.name, 'Before');
  assert.equal(saved.hasEnvironment, false);
  assert.equal((await api(origin, route, { method: 'PUT', body: { name: 'Saved' } })).name, 'Saved');
});

test('a disk error during workspace deletion preserves the workspace and its data on retry', async t => {
  const { backend: { origin }, directory } = await withBackend(t);
  const workspace = await api(origin, '/api/workspaces', { body: { name: 'Work' } });
  const collection = await api(origin, '/api/collections', { body: { name: 'Keep' } });
  const file = path.join(directory, 'local-store.json');
  await fs.rename(file, file + '.old');
  await fs.mkdir(file);
  await assert.rejects(api(origin, '/api/workspaces/' + workspace.id, { method: 'DELETE' }), { status: 500 });
  await fs.rmdir(file);
  await fs.rename(file + '.old', file);
  const state = await api(origin, '/api/state');
  assert.equal(state.activeWorkspaceId, workspace.id);
  assert.deepEqual(state.collections, [collection]);
  await api(origin, '/api/workspaces/' + workspace.id, { method: 'PATCH', body: { name: 'Renamed' } });
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.ok(saved.collections.some(item => item.id === collection.id));
});
