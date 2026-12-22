const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { api, startHttpServer, withBackend } = require('./helpers.cjs');

test('embedded backend serves renderer assets and confines static file access', async (t) => {
  const { backend } = await withBackend(t);
  const page = await fetch(backend.origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const html = await page.text();
  assert.match(html, /<title>Postgirl<\/title>/);
  assert.match(html, /class="brand-mark" src="\/postgirl.png"/);
  assert.match(html, /rel="icon" type="image\/png" href="\/postgirl.png"/);
  assert.match(html, /<div class="brand">.*Postgirl<\/div>/);
  const icon = await fetch(new URL('/postgirl.png', backend.origin));
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await icon.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
  assert.ok(png.readUInt32BE(16) >= 512);
  const workbenchStyle = await fetch(new URL('/workbench.css', backend.origin));
  assert.match(await workbenchStyle.text(), /empty-response::before\s*\{[^}]*postgirl\.png/);
  const script = await fetch(new URL('/app.js', backend.origin));
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
  const previewStyle = await fetch(new URL('/preview.css', backend.origin));
  assert.equal(previewStyle.status, 200);
  assert.match(await previewStyle.text(), /response-preview iframe/);
  const responseStyle = await fetch(new URL('/response.css', backend.origin));
  assert.equal(responseStyle.status, 200);
  assert.match(await responseStyle.text(), /json-tree-node/);
  const pdfjsModule = await fetch(new URL('/vendor/pdfjs/legacy/build/pdf.min.mjs', backend.origin));
  assert.equal(pdfjsModule.status, 200);
  assert.match(pdfjsModule.headers.get('content-type'), /javascript/);
  assert.match(await pdfjsModule.text(), /getDocument/);
  const pdfjsWorker = await fetch(new URL('/vendor/pdfjs/legacy/build/pdf.worker.min.mjs', backend.origin));
  assert.equal(pdfjsWorker.status, 200);
  assert.match(pdfjsWorker.headers.get('content-type'), /javascript/);
  const pdfjsWasm = await fetch(new URL('/vendor/pdfjs/wasm/openjpeg.wasm', backend.origin));
  assert.equal(pdfjsWasm.status, 200);
  assert.match(pdfjsWasm.headers.get('content-type'), /application\/wasm/);
  const pdfjsMetadata = await fetch(new URL('/vendor/pdfjs/package.json', backend.origin));
  assert.equal(pdfjsMetadata.status, 403);
  const pdfjsTraversal = await fetch(new URL('/vendor/pdfjs/build/%252e%252e/%252e%252e/package.json', backend.origin));
  assert.equal(pdfjsTraversal.status, 403);
  const traversal = await fetch(new URL('/..%2fmain.cjs', backend.origin));
  assert.equal(traversal.status, 403);
  const method = await fetch(backend.origin, { method: 'POST' });
  assert.equal(method.status, 405);
  const malformedPath = await fetch(`${backend.origin}/%E0%A4%A`);
  assert.equal(malformedPath.status, 500);
  const malformedJson = await fetch(new URL('/api/collections', backend.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(malformedJson.status, 500);
});

async function checkMockExamples(backend, collection, request) {
  await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { ...request, mock: {
    status: 201, headers: { 'content-type': 'text/plain' }, body: 'created', selectedExampleId: 'created-example',
    examples: [
      { id: 'created-example', name: 'Created', status: 201, headers: { 'content-type': 'text/plain' }, body: 'created' },
      { id: 'conflict-example', name: 'Conflict', status: 409, headers: { 'content-type': 'text/plain' }, body: 'conflict' }
    ]
  } } } });
  const mock = await fetch(new URL(`/mock/${request.id}`, backend.origin));
  assert.equal(mock.status, 201); assert.equal(await mock.text(), 'created');
  const alternateMock = await fetch(new URL(`/mock/${request.id}?example=conflict-example`, backend.origin));
  assert.equal(alternateMock.status, 409); assert.equal(await alternateMock.text(), 'conflict');
  const matchedMock = await fetch(new URL(`/mock/collection/${collection.id}/items?tag=green`, backend.origin), { method: 'POST' });
  assert.equal(matchedMock.status, 201); assert.equal(await matchedMock.text(), 'created');
  const matchedAlternate = await fetch(new URL(`/mock/collection/${collection.id}/items?tag=green`, backend.origin), { method: 'POST', headers: { 'x-mock-response-id': 'conflict-example' } });
  assert.equal(matchedAlternate.status, 409); assert.equal(await matchedAlternate.text(), 'conflict');
  const wrongMethod = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin));
  assert.equal(wrongMethod.status, 404);
  const wrongPath = await fetch(new URL(`/mock/collection/${collection.id}/missing`, backend.origin), { method: 'POST' });
  assert.equal(wrongPath.status, 404);
  await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'user by id', method: 'GET', url: '{{baseUrl}}/users/:id?version=v1',
    mock: { status: 202, headers: { 'content-type': 'text/plain' }, body: 'dynamic user', examples: [
      { id: 'dynamic-default', name: 'User', status: 202, headers: { 'content-type': 'text/plain' }, body: 'dynamic user' },
      { id: 'dynamic-alt', name: 'Alternate User', status: 203, headers: { 'content-type': 'text/plain' }, body: 'alternate dynamic user' }
    ], selectedExampleId: 'dynamic-default' }
  } } });
  const dynamicMock = await fetch(new URL(`/mock/collection/${collection.id}/users/42?version=v1`, backend.origin));
  assert.equal(dynamicMock.status, 202); assert.equal(await dynamicMock.text(), 'dynamic user');
  const dynamicAlternate = await fetch(new URL(`/mock/collection/${collection.id}/users/42?version=v1`, backend.origin), { headers: { 'x-mock-response-name': 'Alternate User' } });
  assert.equal(dynamicAlternate.status, 203); assert.equal(await dynamicAlternate.text(), 'alternate dynamic user');
  const missingQuery = await fetch(new URL(`/mock/collection/${collection.id}/users/42`, backend.origin));
  assert.equal(missingQuery.status, 404);
  await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'current user', method: 'GET', url: 'https://api.example/users/me?version=v1',
    mock: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'exact route' }
  } } });
  const exactMock = await fetch(new URL(`/mock/collection/${collection.id}/users/me?version=v1`, backend.origin));
  assert.equal(exactMock.status, 200); assert.equal(await exactMock.text(), 'exact route');
  const missingMock = await fetch(new URL(`/mock/${request.id}?example=missing`, backend.origin));
  assert.equal(missingMock.status, 404);
}

test('backend collection, environment, request, history, runner, flow and mock routes persist local state', async (t) => {
  const { backend } = await withBackend(t);
  const echo = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ url: req.url, body: Buffer.concat(chunks).toString() }));
    });
  });
  t.after(() => echo.close());

  let state = await api(backend.origin, '/api/state');
  assert.equal(state.workspaces[0].name, 'My Workspace');
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Local API' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { name: 'Renamed API' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Dev' } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: 'Dev', values: [{ key: 'tag', value: 'green', enabled: true }] } });
  await api(backend.origin, '/api/environment/active', { body: { environmentId: environment.id } });

  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'echo', method: 'POST', url: `${echo.origin}/items`, query: [{ key: 'tag', value: '{{tag}}' }], bodyMode: 'raw', body: 'body',
    auth: { type: 'none', values: [] }, tests: "pm.test('ok', () => pm.expect(pm.response.code).to.eql(200));",
    mock: { status: 201, headers: { 'content-type': 'text/plain' }, body: 'mocked' }
  } } });
  const sent = await api(backend.origin, '/api/send', { body: { ...request, environmentId: environment.id } });
  assert.equal(sent.code, 200); assert.equal(sent.tests[0].passed, true);
  assert.match(JSON.parse(sent.body).url, /tag=green/);
  state = await api(backend.origin, '/api/state');
  assert.equal(state.history.length, 1);
  assert.equal(state.environments.find((item) => item.id === environment.id).values[0].value, 'green');

  const run = await api(backend.origin, '/api/run', { body: { collectionId: collection.id, environmentId: environment.id } });
  assert.equal(run.collection, 'Renamed API'); assert.equal(run.results.length, 1); assert.equal(run.results[0].code, 200);
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Smoke Flow' } });
  const updatedFlow = await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: request.id }] } });
  assert.equal(updatedFlow.steps.length, 1);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: 'other-workspace', requestId: request.id }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: Array(501).fill({ collectionId: collection.id, requestId: request.id }) } }), (error) => error.status === 400);
  const flowRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: { environmentId: environment.id } });
  assert.equal(flowRun.results.length, 1); assert.equal(flowRun.results[0].code, 200);
  await checkMockExamples(backend, collection, request);
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'DELETE' });

  const exported = await api(backend.origin, `/api/export/collection/${collection.id}`);
  assert.equal(exported.info.name, 'Renamed API');
  assert.deepEqual(exported.item[0].response.map((item) => item.name), ['Created', 'Conflict']);
  const envExport = await api(backend.origin, `/api/export/environment/${environment.id}`);
  assert.equal(envExport.values[0].key, 'tag');
  await api(backend.origin, '/api/secret-scan', { body: {} });
  await api(backend.origin, `/api/requests/${collection.id}/${request.id}`, { method: 'DELETE' });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'DELETE' });
  state = await api(backend.origin, '/api/state'); assert.equal(state.collections.length, 0);
});

test('Globals import/export is workspace-scoped, prioritizes incoming keys, resolves by priority and persists script writes', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-globals-routes-');
  const received = [];
  const echo = await startHttpServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => echo.close());

  const workspace = (await api(backend.origin, '/api/state')).workspaces[0];
  await api(backend.origin, '/api/globals', { method: 'PUT', body: { values: [
    { key: 'shared', value: 'existing', enabled: true }, { key: 'retained', value: 'yes' },
    { key: 'host', value: echo.origin }
  ] } });
  const importedV2 = await api(backend.origin, '/api/import/globals', { body: {
    id: 'source-globals', name: 'Development Globals', variableScope: 'globals',
    values: [
      { key: 'shared', value: 'incoming', type: 'default', enabled: true, description: 'winning value' },
      { key: 'newValue', value: 'new', enabled: false }, { key: 'shared', value: 'duplicate-loser' }
    ]
  } });
  assert.equal(importedV2.imported, 2);
  assert.deepEqual(importedV2.values.map((item) => [item.key, item.value]), [
    ['shared', 'incoming'], ['newValue', 'new'], ['retained', 'yes'], ['host', echo.origin]
  ]);
  assert.equal(importedV2.values[0].secret, false);
  const importedV1 = await api(backend.origin, '/api/import/globals', { body: [{ key: 'v1', value: 'supported' }] });
  assert.equal(importedV1.imported, 1);
  assert.equal((await api(backend.origin, '/api/import/globals', { body: [] })).imported, 0);
  await assert.rejects(api(backend.origin, '/api/import/globals', { body: { name: 'Env', values: [], variableScope: 'environment' } }), (error) => error.status === 400);

  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Global scope', variables: [
    { key: 'host', value: echo.origin }, { key: 'shared', value: 'collection' }
  ] } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Global scope env' } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: environment.name, values: [
    { key: 'shared', value: 'environment' }, { key: 'envOnly', value: 'env' }
  ] } });
  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Global write', method: 'GET', url: '{{host}}/{{shared}}/{{envOnly}}/{{iterationOnly}}/{{scriptOnly}}',
    preRequest: "pm.globals.set('shared', 'script-global'); pm.globals.set('scriptOnly', 'script')",
    tests: "pm.test('global scope', () => pm.expect(pm.globals.get('shared')).to.eql('script-global')); pm.globals.set('fromTest', 'saved')"
  } } });
  const sent = await api(backend.origin, '/api/send', { body: {
    ...request, collectionId: collection.id, environmentId: environment.id, iterationData: { iterationOnly: 'iteration' }
  } });
  assert.equal(sent.code, 200);
  assert.equal(sent.tests[0].passed, true);
  assert.equal(received.at(-1), '/environment/env/iteration/script');
  let state = await api(backend.origin, '/api/state');
  let globals = state.globals.find((item) => item.workspaceId === workspace.id);
  assert.equal(globals.values.find((item) => item.key === 'shared').value, 'script-global');
  assert.equal(globals.values.find((item) => item.key === 'fromTest').value, 'saved');
  assert.equal(globals.values.find((item) => item.key === 'newValue').enabled, false);
  assert.equal(state.environments.find((item) => item.id === environment.id).values[0].value, 'environment');

  const runnerRequest = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Runner global write', method: 'GET', url: '{{host}}/runner', preRequest: "pm.globals.set('runnerOnly', 'runner')"
  } } });
  await api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: [runnerRequest.id] } });
  state = await api(backend.origin, '/api/state');
  globals = state.globals.find((item) => item.workspaceId === workspace.id);
  assert.equal(globals.values.find((item) => item.key === 'runnerOnly').value, 'runner');

  const flowRequest = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Flow global write', method: 'GET', url: '{{host}}/flow', tests: "pm.globals.set('flowOnly', 'flow')"
  } } });
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Global persistence' } });
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: flowRequest.id }] } });
  await api(backend.origin, `/api/flows/${flow.id}/run`, { body: { environmentId: environment.id } });
  state = await api(backend.origin, '/api/state');
  globals = state.globals.find((item) => item.workspaceId === workspace.id);
  assert.equal(globals.values.find((item) => item.key === 'flowOnly').value, 'flow');

  const exported = await api(backend.origin, '/api/export/globals');
  assert.equal(exported.name, `${workspace.name} Globals`);
  assert.equal(exported.variableScope, 'globals');
  assert.equal(exported.values.find((item) => item.key === 'shared').type, 'default');
  assert.equal(exported.values.find((item) => item.key === 'newValue').enabled, false);

  const otherWorkspace = await api(backend.origin, '/api/workspaces', { body: { name: 'Isolated globals' } });
  const otherState = await api(backend.origin, '/api/state');
  assert.deepEqual(otherState.globals.find((item) => item.workspaceId === otherWorkspace.id).values, []);
  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: workspace.id } });
  const restoredWorkspaceState = await api(backend.origin, '/api/state');
  assert.ok(restoredWorkspaceState.globals.find((item) => item.workspaceId === workspace.id).values.some((item) => item.key === 'flowOnly'));
});

test('Collection variable API edits and exports scope values, while requests resolve scope and persist script writes', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-collection-vars-');
  let received;
  const remote = await startHttpServer((req, res) => {
    received = { url: req.url, scope: req.headers['x-scope'] };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Variable scopes' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Scope override' } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: {
    name: environment.name, values: [{ key: 'scope', value: 'environment' }]
  } });
  const updated = await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: {
    name: collection.name, variables: [
      { key: 'baseUrl', value: remote.origin }, { key: 'scope', value: 'collection' },
      { key: 'credentialText', value: 'private-value' }, { key: 'disabled', value: 'hidden', enabled: false }
    ]
  } });
  assert.equal(updated.variables.find((item) => item.key === 'credentialText').value, 'private-value');
  await assert.rejects(api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: {
    variables: [{ key: 'dup', value: '1' }, { key: 'dup', value: '2' }]
  } }), (error) => error.status === 400 && /Duplicate/.test(error.message));
  const sent = await api(backend.origin, '/api/send', { body: {
    collectionId: collection.id, environmentId: environment.id, method: 'GET', url: '{{baseUrl}}/items/{{scope}}/{{generated}}',
    headers: { 'x-scope': '{{scope}}' }, preRequest: "pm.collectionVariables.set('generated', 'from-script')",
    tests: "pm.test('collection value', () => pm.expect(pm.collectionVariables.get('credentialText')).to.eql('private-value'))"
  } });
  assert.equal(sent.tests[0].passed, true);
  assert.equal(received.url, '/items/environment/from-script');
  assert.equal(received.scope, 'environment');
  const state = await api(backend.origin, '/api/state');
  const saved = state.collections.find((item) => item.id === collection.id);
  assert.equal(saved.variables.find((item) => item.key === 'generated').value, 'from-script');
  assert.equal(saved.variables.find((item) => item.key === 'credentialText').value, 'private-value');
  assert.equal(state.environments.find((item) => item.id === environment.id).values.some((item) => item.key === 'baseUrl'), false);
  const exported = await api(backend.origin, `/api/export/collection/${collection.id}`);
  assert.equal(exported.variable.find((item) => item.key === 'generated').value, 'from-script');
  assert.equal(exported.variable.find((item) => item.key === 'credentialText').value, 'private-value');
});

test('backend creates, renames, nests, moves and recursively deletes folders and requests', async (t) => {
  const { backend } = await withBackend(t);
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Folder tree' } });
  const root = await api(backend.origin, '/api/folders', { body: { collectionId: collection.id, name: 'Users' } });
  const nested = await api(backend.origin, '/api/folders', { body: { collectionId: collection.id, parentId: root.id, name: 'Admin' } });
  await assert.rejects(api(backend.origin, '/api/folders', { body: { collectionId: collection.id, parentId: 'missing', name: 'Bad' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/folders', { body: { collectionId: collection.id, name: '  ' } }), (error) => error.status === 400);

  const request = await api(backend.origin, '/api/requests', { body: {
    collectionId: collection.id, folderId: nested.id,
    request: { id: 'nested-request', name: 'List users', method: 'GET', url: 'https://example.test/users' }
  } });
  assert.equal(request.folderId, nested.id);
  await assert.rejects(api(backend.origin, '/api/requests', { body: { collectionId: collection.id, folderId: 'missing', request: { id: 'bad' } } }), (error) => error.status === 404);
  const updatedInPlace = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { ...request, name: 'List admin users' } } });
  assert.equal(updatedInPlace.folderId, nested.id);

  const moved = await api(backend.origin, '/api/requests', { body: {
    collectionId: collection.id, folderId: root.id,
    request: { ...request, folderId: undefined, name: 'List all users' }
  } });
  assert.equal(moved.folderId, root.id);
  const state = await api(backend.origin, '/api/state');
  const savedRoot = state.collections.find((item) => item.id === collection.id).items[0];
  assert.equal(savedRoot.id, root.id);
  assert.equal(savedRoot.item[0].id, nested.id);
  assert.equal(savedRoot.item[0].item.length, 0);
  assert.equal(savedRoot.item[1].id, 'nested-request');

  const renamed = await api(backend.origin, `/api/folders/${collection.id}/${nested.id}`, { method: 'PATCH', body: { name: 'Administrators' } });
  assert.equal(renamed.name, 'Administrators');
  const exported = await api(backend.origin, `/api/export/collection/${collection.id}`);
  assert.deepEqual(exported.item[0].item.map((item) => item.name), ['Administrators', 'List all users']);

  await api(backend.origin, `/api/requests/${collection.id}/nested-request`, { method: 'DELETE' });
  await assert.rejects(api(backend.origin, `/api/folders/${collection.id}/missing`, { method: 'DELETE' }), (error) => error.status === 404);
  await api(backend.origin, '/api/requests', { body: {
    collectionId: collection.id, folderId: nested.id,
    request: { id: 'recursive-delete-request', name: 'Nested cleanup', method: 'GET', url: 'https://example.test/cleanup' }
  } });
  await api(backend.origin, `/api/folders/${collection.id}/${root.id}`, { method: 'DELETE' });
  const afterDelete = await api(backend.origin, '/api/state');
  assert.deepEqual(afterDelete.collections.find((item) => item.id === collection.id).items, []);
  await assert.rejects(api(backend.origin, `/api/folders/${collection.id}/${root.id}`, { method: 'PATCH', body: { name: 'Gone' } }), (error) => error.status === 404);
});

test('workspaces isolate collections, flows, environments and reject cross-workspace identifiers', async (t) => {
  const { backend, directory } = await withBackend(t);
  await assert.rejects(api(backend.origin, '/api/workspaces', { body: { name: '  ' } }), (error) => error.status === 400);
  const original = await api(backend.origin, '/api/state');
  const firstWorkspace = original.activeWorkspaceId;
  const firstCollection = await api(backend.origin, '/api/collections', { body: { name: 'Private Alpha' } });
  const firstFlow = await api(backend.origin, '/api/flows', { body: { name: 'Alpha Flow' } });
  const firstEnvironment = await api(backend.origin, '/api/environments', { body: { name: 'Alpha Env' } });

  const secondWorkspace = await api(backend.origin, '/api/workspaces', { body: { name: 'Beta' } });
  assert.equal(secondWorkspace.name, 'Beta');
  let scoped = await api(backend.origin, '/api/state');
  assert.equal(scoped.activeWorkspaceId, secondWorkspace.id);
  assert.deepEqual(scoped.collections, []);
  assert.deepEqual(scoped.flows, []);
  assert.deepEqual(scoped.environments.filter((item) => !item.builtIn), []);
  const secondCollection = await api(backend.origin, '/api/collections', { body: { name: 'Private Beta' } });
  const secondFlow = await api(backend.origin, '/api/flows', { body: { name: 'Beta Flow' } });
  const secondEnvironment = await api(backend.origin, '/api/environments', { body: { name: 'Beta Env' } });
  assert.notEqual(secondCollection.id, firstCollection.id);
  await assert.rejects(api(backend.origin, `/api/collections/${firstCollection.id}`, { method: 'PATCH', body: { name: 'leak' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, `/api/export/collection/${firstCollection.id}`), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, `/api/flows/${firstFlow.id}`, { method: 'PUT', body: { name: 'leak' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, `/api/environments/${firstEnvironment.id}`, { method: 'PUT', body: { name: 'leak' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/environment/active', { body: { environmentId: firstEnvironment.id } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/performance', { body: { request: { url: 'https://example.test', environmentId: firstEnvironment.id } } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/workspace/active', { body: { workspaceId: 'missing' } }), (error) => error.status === 404);

  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: firstWorkspace } });
  scoped = await api(backend.origin, '/api/state');
  assert.deepEqual(scoped.collections.map((item) => item.id), [firstCollection.id]);
  assert.deepEqual(scoped.flows.map((item) => item.id), [firstFlow.id]);
  assert.deepEqual(scoped.environments.filter((item) => !item.builtIn).map((item) => item.id), [firstEnvironment.id]);
  await api(backend.origin, `/api/workspaces/${secondWorkspace.id}`, { method: 'PATCH', body: { name: 'Renamed Beta' } });
  assert.equal((await api(backend.origin, '/api/state')).workspaces.find((item) => item.id === secondWorkspace.id).name, 'Renamed Beta');

  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: secondWorkspace.id } });
  await api(backend.origin, `/api/workspaces/${secondWorkspace.id}`, { method: 'DELETE' });
  scoped = await api(backend.origin, '/api/state');
  assert.equal(scoped.activeWorkspaceId, firstWorkspace);
  assert.deepEqual(scoped.collections.map((item) => item.id), [firstCollection.id]);
  assert.ok(!scoped.workspaces.some((item) => item.id === secondWorkspace.id));
  const diskState = JSON.parse(await fs.readFile(path.join(directory, 'local-store.json'), 'utf8'));
  assert.ok(!diskState.collections.some((item) => item.id === secondCollection.id));
  assert.ok(!diskState.flows.some((item) => item.id === secondFlow.id));
  assert.ok(!diskState.environments.some((item) => item.id === secondEnvironment.id));
  await assert.rejects(api(backend.origin, `/api/workspaces/${firstWorkspace}`, { method: 'DELETE' }), (error) => error.status === 400);
  assert.notEqual(secondFlow.id, firstFlow.id);
  assert.notEqual(secondEnvironment.id, firstEnvironment.id);
});

test('collection item move route reorders requests and folders and prevents hierarchy cycles', async (t) => {
  const { backend } = await withBackend(t);
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Sortable' } });
  const folder = await api(backend.origin, '/api/folders', { body: { collectionId: collection.id, name: 'Parent' } });
  const childFolder = await api(backend.origin, '/api/folders', { body: { collectionId: collection.id, parentId: folder.id, name: 'Child' } });
  const siblingFolder = await api(backend.origin, '/api/folders', { body: { collectionId: collection.id, name: 'Sibling' } });
  for (const name of ['First', 'Second']) {
    await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { id: `root-${name.toLowerCase()}`, name, method: 'GET', url: 'https://example.test' } } });
  }

  const move = (body) => api(backend.origin, '/api/items/move', { body: { collectionId: collection.id, ...body } });
  const rootSecond = 'root-second'; const rootFirst = 'root-first';
  await move({ itemId: rootSecond, targetFolderId: folder.id, beforeItemId: childFolder.id });
  await move({ itemId: siblingFolder.id, targetFolderId: folder.id });
  await move({ itemId: siblingFolder.id, targetFolderId: folder.id, beforeItemId: childFolder.id });
  let saved = (await api(backend.origin, '/api/state')).collections[0];
  assert.deepEqual(saved.items.map((item) => item.id), [folder.id, rootFirst]);
  assert.deepEqual(saved.items[0].item.map((item) => item.id), [rootSecond, siblingFolder.id, childFolder.id]);

  await assert.rejects(move({ itemId: rootFirst, targetFolderId: null, beforeItemId: rootSecond }), (error) => error.status === 404); // rootSecond is nested, not a sibling insertion point
  await assert.rejects(move({ itemId: folder.id, targetFolderId: folder.id }), (error) => error.status === 400);
  await assert.rejects(move({ itemId: folder.id, targetFolderId: childFolder.id }), (error) => error.status === 400);
  await assert.rejects(move({ itemId: 'missing', targetFolderId: null }), (error) => error.status === 404);
  await assert.rejects(move({ itemId: rootFirst, targetFolderId: null, beforeItemId: 'missing' }), (error) => error.status === 404);

  await move({ itemId: rootFirst, targetFolderId: null, beforeItemId: folder.id });
  saved = (await api(backend.origin, '/api/state')).collections[0];
  assert.deepEqual(saved.items.map((item) => item.id), [rootFirst, folder.id]);
});

test('collection item move route transfers items across collections within the active workspace', async (t) => {
  const { backend } = await withBackend(t);
  const sourceCollection = await api(backend.origin, '/api/collections', { body: { name: 'Move source' } });
  const targetCollection = await api(backend.origin, '/api/collections', { body: { name: 'Move target' } });
  const sourceFolder = await api(backend.origin, '/api/folders', { body: { collectionId: sourceCollection.id, name: 'Folder to move' } });
  await api(backend.origin, '/api/requests', { body: { collectionId: sourceCollection.id, folderId: sourceFolder.id, request: { id: 'cross-folder-request', name: 'Nested', method: 'GET', url: 'https://example.test/nested' } } });
  const targetFolder = await api(backend.origin, '/api/folders', { body: { collectionId: targetCollection.id, name: 'Destination' } });
  const destinationRequest = await api(backend.origin, '/api/requests', { body: { collectionId: targetCollection.id, folderId: targetFolder.id, request: { id: 'destination-request', name: 'Destination item', method: 'GET', url: 'https://example.test/destination' } } });

  await api(backend.origin, '/api/items/move', { body: {
    sourceCollectionId: sourceCollection.id, targetCollectionId: targetCollection.id,
    itemId: sourceFolder.id, targetFolderId: targetFolder.id, beforeItemId: destinationRequest.id
  } });
  let state = await api(backend.origin, '/api/state');
  const source = state.collections.find((item) => item.id === sourceCollection.id);
  const target = state.collections.find((item) => item.id === targetCollection.id);
  assert.deepEqual(source.items, []);
  assert.deepEqual(target.items[0].item.map((item) => item.id), [sourceFolder.id, destinationRequest.id]);
  assert.equal(target.items[0].item[0].item[0].id, 'cross-folder-request');

  const anotherWorkspace = await api(backend.origin, '/api/workspaces', { body: { name: 'Other workspace' } });
  const foreignCollection = await api(backend.origin, '/api/collections', { body: { name: 'Foreign target' } });
  await assert.rejects(api(backend.origin, '/api/items/move', { body: {
    sourceCollectionId: sourceCollection.id, targetCollectionId: foreignCollection.id,
    itemId: sourceFolder.id
  } }), (error) => error.status === 404);
  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: anotherWorkspace.id } });
  await assert.rejects(api(backend.origin, '/api/items/move', { body: {
    sourceCollectionId: sourceCollection.id, targetCollectionId: foreignCollection.id,
    itemId: sourceFolder.id
  } }), (error) => error.status === 404);
});
