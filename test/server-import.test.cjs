const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { CODEGEN_TARGETS } = require('../backend/codegen.cjs');
const { api, startHttpServer, waitFor, withBackend } = require('./helpers.cjs');

test('backend imports collection/environment/OpenAPI, serves export and reports route errors', async (t) => {
  const { backend } = await withBackend(t);
  const imported = await api(backend.origin, '/api/import/collection', { body: {
    info: { name: 'Imported', description: 'Preserved collection note', custom_info: 'info metadata' },
    item: [{ name: 'ping', custom_item: 'item metadata', request: { method: 'GET', url: 'https://example.test/ping', custom_request: 'request metadata' } }]
  } });
  assert.equal(imported.name, 'Imported');
  const importedExport = await api(backend.origin, `/api/export/collection/${imported.id}`);
  assert.equal(importedExport.info.description, 'Preserved collection note');
  assert.equal(importedExport.info.custom_info, 'info metadata');
  assert.equal(importedExport.item[0].custom_item, 'item metadata');
  assert.equal(importedExport.item[0].request.custom_request, 'request metadata');
  const har = await api(backend.origin, '/api/import/har', { body: { name: 'traffic.har', source: { log: { version: '1.2', entries: [
    { request: { method: 'GET', url: 'https://har.example.test/ping?x=1', queryString: [{ name: 'x', value: '1' }] } },
    { request: { method: 'POST', url: 'https://har.example.test/binary', postData: { mimeType: 'application/octet-stream', encoding: 'base64', text: 'AQID' } } }
  ] } } } });
  assert.equal(har.collection.name, 'traffic');
  assert.ok(har.collection.workspaceId);
  assert.deepEqual(har.collection.items.map((item) => item.method), ['GET', 'POST']);
  assert.equal(har.collection.items[1].binaryBase64, 'AQID');
  assert.deepEqual(har.warnings, []);
  assert.equal((await api(backend.origin, `/api/export/collection/${har.collection.id}`)).item.length, 2);
  await assert.rejects(api(backend.origin, '/api/import/har', { body: { source: { nope: true } } }), (error) => error.status === 400);
  const env = await api(backend.origin, '/api/import/environment', { body: { name: 'Imported env', values: [{ key: 'x', value: 'y', enabled: true }] } });
  assert.equal(env.values[0].value, 'y');
  const openapi = await api(backend.origin, '/api/import/openapi', { body: { openapi: '3.0.3', info: { title: 'Spec' }, paths: { '/health': { get: { summary: 'Health' } } } } });
  assert.equal(openapi.name, 'Spec');
  assert.equal((await api(backend.origin, `/api/export/collection/${openapi.id}`)).info.name, 'Spec');
  const mediaSpec = { openapi: '3.0.3', info: { title: 'Media API' }, paths: { '/upload': { post: { requestBody: { content: {
    'application/json': { schema: { type: 'object', example: { json: true } } },
    'text/plain': { schema: { type: 'string', example: 'plain' } }
  } } } } } };
  const mediaTypes = await api(backend.origin, '/api/import/openapi/media-types', { body: { source: JSON.stringify(mediaSpec) } });
  assert.deepEqual(mediaTypes.contentTypes, ['application/json', 'text/plain']);
  const preferredOpenApi = await api(backend.origin, '/api/import/openapi', { body: { source: mediaSpec, preferredContentType: 'text/plain' } });
  assert.equal(preferredOpenApi.items[0].headers['content-type'], 'text/plain');
  assert.equal(preferredOpenApi.items[0].body, 'plain');
  await assert.rejects(api(backend.origin, '/api/import/openapi/media-types', { body: { nope: true } }), (error) => error.status === 400);
  const yamlSpec = await api(backend.origin, '/api/import/openapi', { body: { source: 'openapi: 3.0.3\ninfo:\n  title: YAML API\n  version: 1.0.0\npaths:\n  /ready:\n    get:\n      summary: Ready\n' } });
  assert.equal(yamlSpec.name, 'YAML API');
  assert.equal((await api(backend.origin, `/api/export/collection/${yamlSpec.id}`)).item[0].request.url.raw, '{{baseUrl}}/ready');
  await assert.rejects(api(backend.origin, '/api/import/openapi', { body: { nope: true } }), (error) => error.status === 400);
  const graphql = await api(backend.origin, '/api/import/graphql-schema', { body: {
    source: 'type Query { hello(name: String): String } type Mutation { create(name: String!): Item! } type Item { id: ID! }',
    options: { depth: 2 }
  } });
  assert.equal(graphql.name, 'Postgirl Collection (from GraphQL)');
  assert.ok(graphql.workspaceId);
  assert.ok(graphql.items.some((item) => item.name === 'queries'));
  assert.ok(graphql.items.some((item) => item.name === 'mutations'));
  const graphqlExport = await api(backend.origin, `/api/export/collection/${graphql.id}`);
  const generatedQuery = graphqlExport.item.find((item) => item.name === 'queries').item[0].request;
  assert.equal(generatedQuery.method, 'POST');
  assert.equal(generatedQuery.url.raw, '{{url}}');
  assert.equal(generatedQuery.body.mode, 'graphql');
  assert.match(generatedQuery.body.graphql.query, /hello/);
  await assert.rejects(api(backend.origin, '/api/import/graphql-schema', { body: { source: 'type Broken {' } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/collections/no-such', { method: 'PATCH', body: { name: 'x' } }), (error) => error.status === 404);
  const missingMock = await fetch(new URL('/mock/missing', backend.origin)); assert.equal(missingMock.status, 404);
  const unknown = await fetch(new URL('/api/no-such-route', backend.origin)); assert.equal(unknown.status, 404);
  const noUrl = await fetch(new URL('/api/performance', backend.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: {} }) });
  assert.equal(noUrl.status, 400);
  await assert.rejects(api(backend.origin, `/api/export/environment/${env.id}`, { method: 'POST', body: {} }), (error) => error.status === 404);
});

test('Data Backup inspection and import merge supported entities into the active workspace atomically', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-data-dump-');
  const existing = await api(backend.origin, '/api/collections', { body: { name: 'Backup API' } });
  await api(backend.origin, '/api/import/globals', { body: [
    { key: 'shared', value: 'old' }, { key: 'keep', value: 'existing' }
  ] });
  const dump = {
    version: 1,
    collections: [
      { info: { name: 'Backup API' }, item: [{ name: 'health', request: { method: 'GET', url: 'https://backup.example.test/health' } }] },
      { info: { name: 'Imported API' }, item: [] }
    ],
    environments: [
      { name: 'Backup Dev', values: [{ key: 'baseUrl', value: 'https://dev.example.test', enabled: true }] },
      { name: 'My Workspace - globals', values: [{ key: 'fromLegacyGlobals', value: 'yes' }] }
    ],
    globals: [{ name: 'Backup Globals', variableScope: 'globals', values: [
      { key: 'shared', value: 'new' }, { key: 'added', value: 'yes' }
    ] }],
    headerPresets: [{ name: 'JSON preset' }],
    runsInfo: [{ id: 'run-not-modeled' }]
  };
  const preview = await api(backend.origin, '/api/import/data-backup/inspect', { body: { source: dump } });
  assert.deepEqual(preview.counts, { collections: 2, environments: 1, globals: 3 });
  assert.deepEqual(preview.unsupported, [
    { section: 'headerPresets', label: 'Header presets', count: 1 },
    { section: 'runsInfo', label: 'Collection runs', count: 1 }
  ]);
  const imported = await api(backend.origin, '/api/import/data-backup', { body: { source: dump } });
  assert.deepEqual(imported.imported, { collections: 2, environments: 1, globals: 3 });
  assert.equal(imported.copiedCollections, 1);
  const state = await api(backend.origin, '/api/state');
  const workspaceCollections = state.collections.filter((item) => item.workspaceId === state.activeWorkspaceId);
  assert.deepEqual(workspaceCollections.map((item) => item.name), ['Backup API', 'Backup API (Imported)', 'Imported API']);
  assert.ok(workspaceCollections.find((item) => item.id !== existing.id && item.name === 'Backup API (Imported)').items.length === 1);
  assert.equal(state.environments.find((item) => item.name === 'Backup Dev').workspaceId, state.activeWorkspaceId);
  const globals = state.globals.find((item) => item.workspaceId === state.activeWorkspaceId).values;
  assert.deepEqual(globals.map(({ key, value }) => [key, value]), [
    ['shared', 'new'], ['added', 'yes'], ['fromLegacyGlobals', 'yes'], ['keep', 'existing']
  ]);
  const beforeInvalid = { collections: state.collections.length, environments: state.environments.length };
  await assert.rejects(api(backend.origin, '/api/import/data-backup', { body: { source: {
    version: 1, collections: [{ info: { name: 'broken' }, item: 'not an array' }]
  } } }), (error) => error.status === 400);
  const afterInvalid = await api(backend.origin, '/api/state');
  assert.equal(afterInvalid.collections.length, beforeInvalid.collections);
  assert.equal(afterInvalid.environments.length, beforeInvalid.environments);
  await assert.rejects(api(backend.origin, '/api/import/data-backup/inspect', { body: { source: { version: 2, collections: [] } } }), (error) => error.status === 400);
});

test('encrypted backup routes restore the whole local store and reject restore during a Runner job', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-backup-routes-');
  let received = 0;
  const remote = await startHttpServer((_req, res) => {
    received++;
    setTimeout(() => { res.writeHead(200); res.end('ok'); }, 200);
  });
  t.after(() => remote.close());
  const initial = await api(backend.origin, '/api/state');
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Backup marker collection' } });
  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'backup-marker-request', name: 'Backup marker request', method: 'GET', url: remote.origin
  } } });
  const passphrase = 'local-backup-test-passphrase';
  const backup = await api(backend.origin, '/api/backup/export', { body: { passphrase } });
  assert.doesNotMatch(JSON.stringify(backup), /Backup marker collection|backup-marker-request|local-backup-test-passphrase/);
  await assert.rejects(api(backend.origin, '/api/backup/import', { body: { backup, passphrase: 'wrong passphrase' } }), (error) => error.status === 400);

  const run = await api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: [request.id], background: true } });
  await waitFor(() => received === 1, { label: 'backup runner request start' });
  await assert.rejects(api(backend.origin, '/api/backup/import', { body: { backup, passphrase } }), (error) => error.status === 409);
  await waitFor(async () => ['completed', 'stopped', 'failed'].includes((await api(backend.origin, `/api/run/${run.runId}`)).status), { label: 'backup runner completion' });

  await api(backend.origin, '/api/workspaces', { body: { name: 'Temporary replacement workspace' } });
  const restored = await api(backend.origin, '/api/backup/import', { body: { backup, passphrase } });
  assert.equal(restored.ok, true);
  const state = await api(backend.origin, '/api/state');
  assert.deepEqual(state.workspaces.map((workspace) => workspace.id), [initial.activeWorkspaceId]);
  assert.equal(state.collections.find((entry) => entry.id === collection.id).items[0].id, request.id);
});

test('API specifications persist locally, generate linked Collections, and remain workspace scoped', async (t) => {
  const { backend, directory } = await withBackend(t);
  const originalWorkspace = (await api(backend.origin, '/api/state')).activeWorkspaceId;
  const source = JSON.stringify({
    openapi: '3.0.3', info: { title: 'Local Catalog', version: '1.2.0' },
    paths: { '/health': { get: { summary: 'Health', responses: { 200: { description: 'Ready' } } } } }
  });
  await assert.rejects(api(backend.origin, '/api/specs', { body: { source: 'invalid OpenAPI source' } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/specs', { body: { source: JSON.stringify({ openapi: '3.0.3', paths: { '/x': { get: { $ref: 'https://example.invalid/api.json#/operation' } } } }) } }), (error) => error.status === 400);
  const created = await api(backend.origin, '/api/specs', { body: { source } });
  assert.equal(created.name, 'Local Catalog');
  assert.equal(created.version, '3.0.3');
  assert.equal(created.format, 'json');
  assert.deepEqual(created.collections, []);
  const detail = await api(backend.origin, `/api/specs/${created.id}`);
  assert.equal(detail.source, source);
  const state = await api(backend.origin, '/api/state');
  assert.equal('performanceRuns' in state, false);
  assert.equal(state.apiSpecs.length, 1);
  assert.equal('source' in state.apiSpecs[0], false);
  const generated = await api(backend.origin, `/api/specs/${created.id}/collections`, { body: {} });
  assert.equal(generated.name, 'Local Catalog');
  assert.equal(generated.apiSpecId, created.id);
  assert.deepEqual((await api(backend.origin, `/api/specs/${created.id}`)).collections, [{ id: generated.id, name: generated.name }]);
  const renamed = await api(backend.origin, `/api/specs/${created.id}`, { method: 'PUT', body: { name: 'Renamed Catalog', source } });
  assert.equal(renamed.name, 'Renamed Catalog');
  await assert.rejects(api(backend.origin, `/api/specs/${created.id}`, { method: 'PUT', body: { source: 'not a document' } }), (error) => error.status === 400);
  assert.equal((await api(backend.origin, `/api/specs/${created.id}`)).source, source);

  const beta = await api(backend.origin, '/api/workspaces', { body: { name: 'Spec beta' } });
  const betaSpec = await api(backend.origin, '/api/specs', { body: { source } });
  assert.equal((await api(backend.origin, '/api/specs')).specs[0].id, betaSpec.id);
  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: originalWorkspace } });
  assert.deepEqual((await api(backend.origin, '/api/specs')).specs.map((item) => item.id), [created.id]);
  await assert.rejects(api(backend.origin, `/api/specs/${betaSpec.id}`), (error) => error.status === 404);
  await api(backend.origin, `/api/workspaces/${beta.id}`, { method: 'DELETE' });
  const storedSpecs = JSON.parse(await fs.readFile(path.join(directory, 'local-store.json'), 'utf8')).apiSpecs;
  assert.equal(storedSpecs.some((item) => item.workspaceId === beta.id), false);
  await api(backend.origin, `/api/specs/${created.id}`, { method: 'DELETE' });
  assert.deepEqual((await api(backend.origin, '/api/specs')).specs, []);
  const remainingCollection = (await api(backend.origin, '/api/state')).collections.find((item) => item.id === generated.id);
  assert.equal(Object.hasOwn(remainingCollection, 'apiSpecId'), false);
});

test('backend imports a cURL command into the active local workspace and rejects invalid commands', async (t) => {
  const { backend } = await withBackend(t);
  const imported = await api(backend.origin, '/api/import/curl', { body: { source: "curl -X POST -H 'Content-Type: application/json' --data '{\"ok\":true}' https://api.example.test/v1" } });
  assert.equal(imported.collection.name, 'Imported cURL');
  assert.equal(imported.collection.items[0].method, 'POST');
  assert.equal(imported.collection.items[0].body, '{"ok":true}');
  const state = await api(backend.origin, '/api/state');
  assert.equal(state.collections.some((item) => item.id === imported.collection.id), true);
  assert.equal(state.collections.find((item) => item.id === imported.collection.id).workspaceId, state.activeWorkspaceId);
  await assert.rejects(api(backend.origin, '/api/import/curl', { body: { source: 'curl -Z https://example.test' } }), (error) => error.status === 400);
});

test('local cURL code generation route is stateless and rejects unsupported protocols', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-codegen-');
  const result = await api(backend.origin, '/api/codegen/curl', { body: { request: {
    method: 'POST', url: 'https://api.example.test/orders', query: [{ key: 'tag', value: 'green' }],
    headers: { accept: 'application/json' }, auth: { type: 'bearer', values: [{ key: 'token', value: 'local-token' }] },
    bodyMode: 'raw', body: '{"ok":true}', disableCookies: true
  } } });
  assert.match(result.command, /curl/);
  assert.match(result.command, /tag=green/);
  assert.match(result.command, /Bearer local-token/);
  assert.deepEqual(result.warnings, []);
  const powershell = await api(backend.origin, '/api/codegen/curl', { body: { shell: 'powershell', request: {
    method: 'GET', url: 'https://api.example.test/users', disableCookies: true
  } } });
  assert.match(powershell.command, /^& curl\.exe /);
  assert.match(powershell.command, /`\n {2}/);
  assert.equal((await api(backend.origin, '/api/state')).history.length, 0);
  await assert.rejects(api(backend.origin, '/api/codegen/curl', { body: { request: { method: 'GRPC', url: 'https://api.example.test/' } } }),
    (error) => error.status === 400 && /valid HTTP method/.test(error.message));
});

test('local multi-language Code snippet route dispatches supported variants without persisting requests', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-multicodegen-');
  const request = { method: 'POST', url: 'https://api.example.test/items', query: [{ key: 'tag', value: 'blue' }], bodyMode: 'raw', body: '{"ok":true}', disableCookies: true };
  for (const target of CODEGEN_TARGETS) {
    const generated = await api(backend.origin, '/api/codegen', { body: { target: target.id, request } });
    assert.equal(generated.target, target.id);
    assert.equal(generated.label, target.label);
    assert.ok(generated.snippet.length > 0, target.id);
    assert.ok(Array.isArray(generated.warnings), target.id);
  }
  assert.equal((await api(backend.origin, '/api/state')).history.length, 0);
  await assert.rejects(api(backend.origin, '/api/codegen', { body: { target: 'future.unknown', request } }),
    (error) => error.status === 400 && /supported Code snippet/.test(error.message));
});
