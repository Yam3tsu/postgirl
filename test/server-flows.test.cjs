const assert = require('node:assert/strict');
const test = require('node:test');
const { api, startHttpServer, withBackend } = require('./helpers.cjs');

test('Flow shares Collection scope across steps and persists each variable in its own scope', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-flow-collection-vars-');
  const received = [];
  const remote = await startHttpServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Flow variable scope' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Flow environment' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [{ key: 'baseUrl', value: remote.origin }] } });
  const first = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Set variables', method: 'GET', url: '{{baseUrl}}/first',
    preRequest: "pm.collectionVariables.set('flowValue', 'from-flow'); pm.environment.set('fromFlowEnv', 'environment-only')"
  } } });
  const second = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Read Collection variable', method: 'GET', url: '{{baseUrl}}/{{flowValue}}'
  } } });
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Collection scope Flow' } });
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [
    { collectionId: collection.id, requestId: first.id }, { collectionId: collection.id, requestId: second.id }
  ] } });

  const report = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: { environmentId: environment.id } });
  assert.deepEqual(received, ['/first', '/from-flow']);
  assert.equal(report.results.length, 2);
  assert.deepEqual(report.results.map((item) => item.code), [200, 200]);
  const state = await api(backend.origin, '/api/state');
  const savedCollection = state.collections.find((item) => item.id === collection.id);
  const savedEnvironment = state.environments.find((item) => item.id === environment.id);
  assert.equal(savedCollection.variables.find((item) => item.key === 'flowValue').value, 'from-flow');
  assert.equal(savedEnvironment.values.find((item) => item.key === 'fromFlowEnv').value, 'environment-only');
  assert.equal(savedEnvironment.values.some((item) => ['baseUrl', 'flowValue'].includes(item.key)), false);
});

test('Flow transform nodes capture response scalars into Flow, Collection, and Environment scopes', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-flow-transform-');
  const received = [];
  const remote = await startHttpServer((req, res) => {
    received.push(req.url);
    if (req.url === '/first') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"id":"item-42","empty":null,"meta":{"ok":true}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Flow transform scope' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Flow transform environment' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [
    { key: 'baseUrl', value: remote.origin }, { key: 'flowSlug', value: 'collection-value' }
  ] } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: {
    values: [{ key: 'flowSlug', value: 'environment-value', enabled: true }]
  } });
  const first = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Return identifier', method: 'GET', url: '{{baseUrl}}/first'
  } } });
  const second = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Read captured values', method: 'GET', url: '{{baseUrl}}/{{flowSlug}}?status={{flowStatus}}'
  } } });
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Scalar capture Flow' } });
  const steps = [
    { collectionId: collection.id, requestId: first.id },
    { type: 'transform', operation: 'setVariable', scope: 'collection', collectionId: collection.id, key: 'flowId', expression: 'jsonPath("$.id")' },
    { type: 'transform', operation: 'setVariable', scope: 'flow', key: 'flowSlug', expression: 'jsonPath("$.id")' },
    { type: 'transform', operation: 'setVariable', scope: 'environment', key: 'flowStatus', expression: 'response.status' },
    { type: 'transform', operation: 'setVariable', scope: 'environment', key: 'emptyValue', expression: 'jsonPath("$.empty")' },
    { collectionId: collection.id, requestId: second.id },
    { type: 'transform', operation: 'setVariable', scope: 'collection', collectionId: collection.id, key: 'objectValue', expression: 'jsonPath("$.meta")' }
  ];
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [steps[1]] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [steps[0], { ...steps[1], operation: 'runCode' }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [steps[0], { ...steps[1], expression: 'process.exit()' }] } }), (error) => error.status === 400);
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps } });

  const report = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: { environmentId: environment.id } });
  assert.deepEqual(received, ['/first', '/item-42?status=201']);
  assert.deepEqual(report.results.map((item) => item.type), ['request', 'transform', 'transform', 'transform', 'transform', 'request', 'transform']);
  assert.deepEqual(report.results.slice(1, 5).map((item) => item.success), [true, true, true, true]);
  assert.match(report.results[6].error, /scalar value/);
  const state = await api(backend.origin, '/api/state');
  const savedCollection = state.collections.find((item) => item.id === collection.id);
  const savedEnvironment = state.environments.find((item) => item.id === environment.id);
  assert.equal(savedCollection.variables.find((item) => item.key === 'flowId').value, 'item-42');
  assert.equal(savedCollection.variables.some((item) => item.key === 'objectValue'), false);
  assert.equal(savedCollection.variables.find((item) => item.key === 'flowSlug').value, 'collection-value');
  assert.equal(savedEnvironment.values.find((item) => item.key === 'flowStatus').value, '201');
  assert.equal(savedEnvironment.values.find((item) => item.key === 'emptyValue').value, '');
  assert.equal(savedEnvironment.values.find((item) => item.key === 'flowSlug').value, 'environment-value');
  assert.equal(savedEnvironment.values.some((item) => item.key === 'baseUrl'), false);
});

test('Flow status branches run the selected request and join the following sequence', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-flow-status-branch-');
  const received = [];
  let startStatus = 201;
  let startBody = '/start';
  const remote = await startHttpServer((req, res) => {
    received.push(req.url);
    const status = req.url === '/start' ? startStatus : 200;
    res.writeHead(status, { 'content-type': req.url === '/start' ? 'application/json' : 'text/plain' }); res.end(req.url === '/start' ? startBody : req.url);
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Branch requests' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [{ key: 'baseUrl', value: remote.origin }] } });
  const addRequest = (name, path, tests = '') => api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name, method: 'GET', url: `{{baseUrl}}${path}`, tests } } });
  const start = await addRequest('Start', '/start', 'pm.test("status is 200", () => pm.expect(pm.response.code).to.eql(200));');
  const success = await addRequest('Success route', '/success');
  const fallback = await addRequest('Fallback route', '/fallback');
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Conditional route' } });
  const branch = { type: 'branch', condition: { kind: 'statusClass', value: '2xx' }, then: { collectionId: collection.id, requestId: success.id }, else: { collectionId: collection.id, requestId: fallback.id } };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, branch] } });

  const successRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received, ['/start', '/success']);
  assert.deepEqual(successRun.results.map((item) => item.type), ['request', 'branch', 'request']);
  assert.deepEqual(successRun.results[1], { type: 'branch', condition: '2xx', matched: true, requestId: success.id });

  startStatus = 404;
  const fallbackRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(2), ['/start', '/fallback']);
  assert.equal(fallbackRun.results[1].matched, false);
  assert.equal(fallbackRun.results[2].requestId, fallback.id);

  startStatus = 200; startBody = '{"ok":true}';
  const jsonBranch = { ...branch, condition: { kind: 'jsonPathEquals', path: '$.ok', value: true } };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, jsonBranch] } });
  const jsonMatchRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(4), ['/start', '/success']);
  assert.deepEqual(jsonMatchRun.results[1], { type: 'branch', condition: '$.ok == true', matched: true, requestId: success.id });
  startBody = '{"ok":false}';
  const jsonMismatchRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(6), ['/start', '/fallback']);
  assert.equal(jsonMismatchRun.results[1].matched, false);
  assert.equal(jsonMismatchRun.results[2].requestId, fallback.id);

  startBody = '{"ok":true}';
  const expressionBranch = { ...branch, condition: { kind: 'expression', expression: 'response.status >= 200 && response.status < 300 && test("status is 200") === true && jsonPath("$.ok") === true' } };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, expressionBranch] } });
  const expressionMatchRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(8), ['/start', '/success']);
  assert.deepEqual(expressionMatchRun.results[1], { type: 'branch', condition: expressionBranch.condition.expression, matched: true, requestId: success.id });
  startStatus = 404;
  const expressionMismatchRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(10), ['/start', '/fallback']);
  assert.equal(expressionMismatchRun.results[1].matched, false);
  assert.equal(expressionMismatchRun.results[2].requestId, fallback.id);

  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [branch] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, { ...branch, condition: { kind: 'statusClass', value: '1xx' } }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, { ...jsonBranch, condition: { kind: 'jsonPathEquals', path: '$..ok', value: true } }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, { ...expressionBranch, condition: { kind: 'expression', expression: 'process.exit()' } }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: start.id }, { ...branch, then: { collectionId: 'outside-workspace', requestId: success.id } }] } }), (error) => error.status === 400);
});

test('Flow graph API validates local request references and executes connected request, condition, variable, and output nodes', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-flow-graph-');
  const received = [];
  let startBody = { ok: true, id: 'graph-42' };
  const remote = await startHttpServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/start') res.end(JSON.stringify(startBody));
    else res.end(JSON.stringify({ path: req.url, ok: true }));
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Graph requests' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [{ key: 'baseUrl', value: remote.origin }] } });
  const start = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    name: 'Graph start', method: 'GET', url: '{{baseUrl}}/start', tests: "pm.globals.set('graphSaved', 'yes')"
  } } });
  const follow = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'Graph follow', method: 'GET', url: '{{baseUrl}}/{{graphId}}' } } });
  const emptyGraph = await api(backend.origin, '/api/flows', { body: { name: 'Graph from create', graph: { nodes: [{ id: 'start', type: 'start' }], connections: [] } } });
  assert.equal(emptyGraph.graph.nodes[0].type, 'start');
  await assert.rejects(api(backend.origin, '/api/flows', { body: { name: 'Invalid graph', graph: { nodes: [], connections: [] } } }), (error) => error.status === 400);
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Connected graph' } });
  const graph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'first', type: 'request', collectionId: collection.id, requestId: start.id },
      { id: 'check', type: 'condition', condition: { kind: 'jsonPathEquals', path: '$.ok', value: true } },
      { id: 'create', type: 'createVariable', scope: 'flow', key: 'graphId', expression: 'jsonPath("$.id")' },
      { id: 'get', type: 'getVariable', scope: 'flow', key: 'graphId' },
      { id: 'second', type: 'request', collectionId: collection.id, requestId: follow.id },
      { id: 'output', type: 'output' },
      { id: 'no-match', type: 'output' }
    ],
    connections: [
      { from: { nodeId: 'start', port: 'out' }, to: { nodeId: 'first', port: 'in' } },
      { from: { nodeId: 'first', port: 'out' }, to: { nodeId: 'check', port: 'in' } },
      { from: { nodeId: 'check', port: 'true' }, to: { nodeId: 'create', port: 'in' } },
      { from: { nodeId: 'check', port: 'false' }, to: { nodeId: 'no-match', port: 'in' } },
      { from: { nodeId: 'create', port: 'out' }, to: { nodeId: 'get', port: 'in' } },
      { from: { nodeId: 'get', port: 'out' }, to: { nodeId: 'second', port: 'in' } },
      { from: { nodeId: 'second', port: 'out' }, to: { nodeId: 'output', port: 'in' } }
    ]
  };
  const saved = await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph } });
  assert.deepEqual(saved.graph, graph);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: { ...graph, nodes: graph.nodes.map((item) => item.id === 'first' ? { ...item, requestId: 'outside-request' } : item) } } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: { ...graph, connections: [{ from: { nodeId: 'start', port: 'false' }, to: { nodeId: 'first', port: 'in' } }, ...graph.connections.slice(1)] } } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: { ...graph, nodes: graph.nodes.map((item) => item.id === 'create' ? { ...item, expression: 'process.exit()' } : item) } } }), (error) => error.status === 400);

  const matched = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received, ['/start', '/graph-42']);
  assert.deepEqual(matched.results.map((item) => item.type), ['request', 'condition', 'createVariable', 'getVariable', 'request', 'output']);
  assert.equal(matched.visits, 7);
  assert.equal(matched.results[1].matched, true);
  assert.equal(matched.results[2].success, true);
  assert.equal(matched.results.at(-1).value.code, 200);
  let graphState = await api(backend.origin, '/api/state');
  assert.equal(graphState.globals.find((item) => item.workspaceId === graphState.activeWorkspaceId).values.find((item) => item.key === 'graphSaved').value, 'yes');

  startBody = { ok: false, id: 'ignored' };
  const unmatched = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(2), ['/start']);
  assert.deepEqual(unmatched.results.map((item) => item.type), ['request', 'condition', 'output']);
  assert.equal(unmatched.results[1].matched, false);
  assert.deepEqual(unmatched.results[2].value, { code: 200, body: JSON.stringify(startBody), truncated: false, tests: [] });

  startBody = { ok: true, id: 'scope-91' };
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Graph variables' } });
  const scopedGraph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'request', type: 'request', collectionId: collection.id, requestId: start.id },
      { id: 'create-collection', type: 'createVariable', scope: 'collection', collectionId: collection.id, key: 'graphShared', expression: 'jsonPath("$.id")' },
      { id: 'get-collection', type: 'getVariable', scope: 'collection', collectionId: collection.id, key: 'graphShared' },
      { id: 'output-collection', type: 'output' },
      { id: 'create-environment', type: 'createVariable', scope: 'environment', key: 'graphShared', expression: 'response.status' },
      { id: 'get-environment', type: 'getVariable', scope: 'environment', key: 'graphShared' },
      { id: 'output-environment', type: 'output' },
      { id: 'create-flow', type: 'createVariable', scope: 'flow', key: 'graphShared', expression: 'jsonPath("$.id")' },
      { id: 'get-flow', type: 'getVariable', scope: 'flow', key: 'graphShared' },
      { id: 'output-flow', type: 'output' }
    ],
    connections: [
      { from: { nodeId: 'start', port: 'out' }, to: { nodeId: 'request', port: 'in' } },
      ...['create-collection', 'create-environment', 'create-flow'].map((nodeId) => ({ from: { nodeId: 'request', port: 'out' }, to: { nodeId, port: 'in' } })),
      { from: { nodeId: 'create-collection', port: 'out' }, to: { nodeId: 'get-collection', port: 'in' } },
      { from: { nodeId: 'get-collection', port: 'out' }, to: { nodeId: 'output-collection', port: 'in' } },
      { from: { nodeId: 'create-environment', port: 'out' }, to: { nodeId: 'get-environment', port: 'in' } },
      { from: { nodeId: 'get-environment', port: 'out' }, to: { nodeId: 'output-environment', port: 'in' } },
      { from: { nodeId: 'create-flow', port: 'out' }, to: { nodeId: 'get-flow', port: 'in' } },
      { from: { nodeId: 'get-flow', port: 'out' }, to: { nodeId: 'output-flow', port: 'in' } }
    ]
  };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: scopedGraph } });
  const scoped = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: { environmentId: environment.id } });
  assert.equal(scoped.results.find((item) => item.nodeId === 'output-collection').value, 'scope-91');
  assert.equal(scoped.results.find((item) => item.nodeId === 'output-environment').value, '200');
  assert.equal(scoped.results.find((item) => item.nodeId === 'output-flow').value, 'scope-91');
  const savedState = await api(backend.origin, '/api/state');
  assert.equal(savedState.collections.find((item) => item.id === collection.id).variables.find((item) => item.key === 'graphShared').value, 'scope-91');
  assert.equal(savedState.environments.find((item) => item.id === environment.id).values.find((item) => item.key === 'graphShared').value, '200');
});

test('Flow For Each runs bounded item requests and Collect returns their ordered responses', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-flow-foreach-');
  const received = [];
  const remote = await startHttpServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/items') res.end('{"items":[{"id":"a"},{"id":"b"}]}');
    else if (req.url.startsWith('/large/')) res.end('x'.repeat(600 * 1024));
    else res.end(JSON.stringify({ path: req.url }));
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'For Each requests' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [{ key: 'baseUrl', value: remote.origin }] } });
  const list = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'List items', method: 'GET', url: '{{baseUrl}}/items' } } });
  const item = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'Read item', method: 'GET', url: '{{baseUrl}}/{{id}}' } } });
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Loop and collect' } });
  const graph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'list', type: 'request', collectionId: collection.id, requestId: list.id },
      { id: 'loop', type: 'forEach', expression: 'jsonPath("$.items")' },
      { id: 'item', type: 'request', collectionId: collection.id, requestId: item.id },
      { id: 'collect', type: 'collect', forNodeId: 'loop' },
      { id: 'output', type: 'output' }
    ],
    connections: [
      { from: { nodeId: 'start', port: 'out' }, to: { nodeId: 'list', port: 'in' } },
      { from: { nodeId: 'list', port: 'out' }, to: { nodeId: 'loop', port: 'in' } },
      { from: { nodeId: 'loop', port: 'each' }, to: { nodeId: 'item', port: 'in' } },
      { from: { nodeId: 'loop', port: 'done' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'item', port: 'out' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'collect', port: 'out' }, to: { nodeId: 'output', port: 'in' } }
    ]
  };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph } });
  const report = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received, ['/items', '/a', '/b']);
  assert.deepEqual(report.results.map((entry) => entry.type), ['request', 'forEach', 'request', 'request', 'collect', 'output']);
  assert.equal(report.results[1].count, 2);
  assert.equal(report.results[4].count, 2);
  const values = JSON.parse(report.results[5].value);
  assert.deepEqual(values.map((entry) => JSON.parse(entry.body).path), ['/a', '/b']);

  const largeItem = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'Read large item', method: 'GET', url: '{{baseUrl}}/large/{{id}}' } } });
  const largeGraph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'list', type: 'request', collectionId: collection.id, requestId: list.id },
      { id: 'loop', type: 'forEach', expression: 'jsonPath("$.items")' },
      { id: 'item', type: 'request', collectionId: collection.id, requestId: largeItem.id },
      { id: 'collect', type: 'collect', forNodeId: 'loop' },
      { id: 'output', type: 'output' }
    ],
    connections: [
      { from: { nodeId: 'start', port: 'out' }, to: { nodeId: 'list', port: 'in' } },
      { from: { nodeId: 'list', port: 'out' }, to: { nodeId: 'loop', port: 'in' } },
      { from: { nodeId: 'loop', port: 'each' }, to: { nodeId: 'item', port: 'in' } },
      { from: { nodeId: 'loop', port: 'done' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'item', port: 'out' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'collect', port: 'out' }, to: { nodeId: 'output', port: 'in' } }
    ]
  };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: largeGraph } });
  const oversizedCollect = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(3), ['/items', '/large/a', '/large/b']);
  assert.match(oversizedCollect.results.find((entry) => entry.nodeId === 'collect').error, /1 MiB per-run limit/);
  assert.equal(oversizedCollect.results.some((entry) => entry.type === 'output'), false);

  const repeated = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'Repeat item', method: 'GET', url: '{{baseUrl}}/repeat/{{index}}' } } });
  const repeatGraph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'repeat', type: 'repeat', count: 3 },
      { id: 'request', type: 'request', collectionId: collection.id, requestId: repeated.id },
      { id: 'collect', type: 'collect', forNodeId: 'repeat' },
      { id: 'output', type: 'output' }
    ],
    connections: [
      { from: { nodeId: 'start', port: 'out' }, to: { nodeId: 'repeat', port: 'in' } },
      { from: { nodeId: 'repeat', port: 'each' }, to: { nodeId: 'request', port: 'in' } },
      { from: { nodeId: 'repeat', port: 'done' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'request', port: 'out' }, to: { nodeId: 'collect', port: 'in' } },
      { from: { nodeId: 'collect', port: 'out' }, to: { nodeId: 'output', port: 'in' } }
    ]
  };
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: repeatGraph } });
  const repeatedReport = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(-3), ['/repeat/0', '/repeat/1', '/repeat/2']);
  assert.equal(repeatedReport.results.find((entry) => entry.nodeId === 'repeat').count, 3);
  const repeatedOutput = repeatedReport.results.find((entry) => entry.type === 'output');
  assert.equal(JSON.parse(repeatedOutput.value).length, 3);

  const beforeZeroRepeat = received.length;
  repeatGraph.nodes.find((entry) => entry.id === 'repeat').count = 0;
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { graph: repeatGraph } });
  const zeroRepeatReport = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.deepEqual(received.slice(beforeZeroRepeat), []);
  assert.equal(zeroRepeatReport.results.find((entry) => entry.nodeId === 'repeat').count, 0);
  assert.equal(zeroRepeatReport.results.find((entry) => entry.type === 'output').value, '[]');
});
