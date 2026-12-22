const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CONNECTIONS, MAX_NODES, MAX_QUEUED_TOKENS, MAX_VISITS, flowGraphBatch, flowGraphEmission, runFlowGraph, validateFlowGraph } = require('../backend/flow-graph.cjs');

const node = (id, type, extra = {}) => ({ id, type, ...extra });
const edge = (fromId, fromPort, toId) => ({ from: { nodeId: fromId, port: fromPort }, to: { nodeId: toId, port: 'in' } });
const simpleGraph = () => ({
  nodes: [node('start', 'start'), node('request', 'request', { collectionId: 'collection-1', requestId: 'request-1' }), node('done', 'output')],
  connections: [edge('start', 'out', 'request'), edge('request', 'out', 'done')]
});

test('Flow graph validation accepts a reachable graph with typed ports and bounded variable nodes', () => {
  const graph = {
    nodes: [
      node('start', 'start'),
      node('request', 'request', { collectionId: 'collection-1', requestId: 'request-1' }),
      node('condition', 'condition', { condition: { kind: 'statusClass', value: '2xx' } }),
      node('create', 'createVariable', { scope: 'flow', key: 'id', expression: 'jsonPath("$.id")' }),
      node('get', 'getVariable', { scope: 'flow', key: 'id' }),
      node('done', 'output')
    ],
    connections: [
      edge('start', 'out', 'request'), edge('request', 'out', 'condition'),
      edge('condition', 'true', 'create'), edge('condition', 'false', 'get'),
      edge('create', 'out', 'done'), edge('get', 'out', 'done')
    ]
  };
  const result = validateFlowGraph(graph);
  assert.equal(result.valid, true);
  assert.equal(result.start.id, 'start');
  assert.equal(result.byId.get('create').scope, 'flow');
  assert.equal(result.outgoing.get('condition').length, 2);
});

test('Flow graph validation rejects invalid shape, node count, connection count, ids, duplicates, and types', () => {
  assert.match(validateFlowGraph(null).error, /nodes and connections/);
  assert.match(validateFlowGraph({ nodes: [], connections: [] }).error, /1–500/);
  assert.match(validateFlowGraph({ nodes: Array(MAX_NODES + 1).fill(node('n', 'output')), connections: [] }).error, /500 nodes/);
  const tooManyEdges = simpleGraph(); tooManyEdges.connections = Array(MAX_CONNECTIONS + 1).fill(edge('start', 'out', 'request'));
  assert.match(validateFlowGraph(tooManyEdges).error, /1500 connections/);
  assert.match(validateFlowGraph({ nodes: [node('bad id', 'start')], connections: [] }).error, /invalid id/);
  assert.match(validateFlowGraph({ nodes: [node('start', 'start'), node('start', 'output')], connections: [] }).error, /duplicated/);
  assert.match(validateFlowGraph({ nodes: [node('start', 'unknown')], connections: [] }).error, /unsupported type/);
});

test('Flow graph validation checks start count and each node configuration', () => {
  assert.match(validateFlowGraph({ nodes: [node('only', 'output')], connections: [] }).error, /exactly one Start/);
  assert.match(validateFlowGraph({ nodes: [node('one', 'start'), node('two', 'start')], connections: [] }).error, /exactly one Start/);
  const requestGraph = { nodes: [node('start', 'start'), node('request', 'request')], connections: [edge('start', 'out', 'request')] };
  assert.match(validateFlowGraph(requestGraph).error, /must reference a saved request/);
  const conditionGraph = { nodes: [node('start', 'start'), node('condition', 'condition')], connections: [edge('start', 'out', 'condition')] };
  assert.match(validateFlowGraph(conditionGraph).error, /must define a condition/);
  for (const invalid of [
    node('variable', 'createVariable', { scope: 'secret', key: 'x', expression: '1' }),
    node('variable', 'createVariable', { scope: 'flow', key: '', expression: '1' }),
    node('variable', 'createVariable', { scope: 'flow', key: 'x', expression: '' }),
    node('variable', 'createVariable', { scope: 'flow', key: 'x'.repeat(201), expression: '1' }),
    node('variable', 'createVariable', { scope: 'collection', key: 'x', expression: '1' })
  ]) {
    const graph = { nodes: [node('start', 'start'), invalid], connections: [edge('start', 'out', 'variable')] };
    assert.match(validateFlowGraph(graph).error, /invalid scope, key, or expression/);
  }
  for (const invalid of [
    node('variable', 'getVariable', { scope: 'bad', key: 'x' }),
    node('variable', 'getVariable', { scope: 'flow', key: '' }),
    node('variable', 'getVariable', { scope: 'flow', key: 'x'.repeat(201) }),
    node('variable', 'getVariable', { scope: 'collection', key: 'x' })
  ]) {
    const graph = { nodes: [node('start', 'start'), invalid], connections: [edge('start', 'out', 'variable')] };
    assert.match(validateFlowGraph(graph).error, /invalid scope or key/);
  }
  const longExpression = { nodes: [node('start', 'start'), node('variable', 'createVariable', { scope: 'flow', key: 'x', expression: 'x'.repeat(513) })], connections: [edge('start', 'out', 'variable')] };
  assert.match(validateFlowGraph(longExpression).error, /invalid scope, key, or expression/);
});

test('Flow graph validates bounded For Each and Collect node configuration', () => {
  const graph = {
    nodes: [node('start', 'start'), node('loop', 'forEach', { expression: 'jsonPath("$.items")' }), node('collect', 'collect', { forNodeId: 'loop' }), node('done', 'output')],
    connections: [edge('start', 'out', 'loop'), edge('loop', 'each', 'collect'), edge('loop', 'done', 'collect'), edge('collect', 'out', 'done')]
  };
  assert.equal(validateFlowGraph(graph).valid, true);
  for (const expression of ['', 'x'.repeat(513)]) {
    const invalid = structuredClone(graph); invalid.nodes[1].expression = expression;
    assert.match(validateFlowGraph(invalid).error, /bounded array expression/);
  }
  const invalidCollect = structuredClone(graph); invalidCollect.nodes[2].forNodeId = '';
  assert.match(validateFlowGraph(invalidCollect).error, /reference a loop node/);
  for (const count of [-1, 1.5, 101, Number.MAX_SAFE_INTEGER + 1]) {
    const invalidRepeat = { nodes: [node('start', 'start'), node('repeat', 'repeat', { count })], connections: [edge('start', 'out', 'repeat')] };
    assert.match(validateFlowGraph(invalidRepeat).error, /count from 0 to 100/);
  }
  const repeatGraph = { nodes: [node('start', 'start'), node('repeat', 'repeat', { count: 0 })], connections: [edge('start', 'out', 'repeat')] };
  assert.equal(validateFlowGraph(repeatGraph).valid, true);
});

test('Flow graph validation rejects missing endpoints, bad ports, duplicate edges, Start targets, and unreachable nodes', () => {
  const graph = simpleGraph();
  const missing = structuredClone(graph); missing.connections[0].to.nodeId = 'missing';
  assert.match(validateFlowGraph(missing).error, /references a missing node/);
  const badShape = structuredClone(graph); badShape.connections[0] = {};
  assert.match(validateFlowGraph(badShape).error, /invalid shape/);
  const badPort = structuredClone(graph); badPort.connections[0].from.port = 'false';
  assert.match(validateFlowGraph(badPort).error, /invalid port/);
  const startTarget = { nodes: [node('start', 'start'), node('request', 'request', { collectionId: 'c', requestId: 'r' })], connections: [edge('start', 'out', 'request'), edge('request', 'out', 'start')] };
  assert.match(validateFlowGraph(startTarget).error, /cannot target the Start/);
  const duplicate = structuredClone(graph); duplicate.connections.push(structuredClone(duplicate.connections[0]));
  assert.match(validateFlowGraph(duplicate).error, /is duplicated/);
  const disconnected = structuredClone(graph); disconnected.nodes.push(node('orphan', 'output'));
  assert.match(validateFlowGraph(disconnected).error, /not reachable from Start/);
});

test('Flow graph runner routes values through connections and returns node results in execution order', async () => {
  const graph = {
    nodes: [node('start', 'start'), node('choose', 'condition', { condition: {} }), node('yes', 'output'), node('no', 'output')],
    connections: [edge('start', 'out', 'choose'), edge('choose', 'true', 'yes'), edge('choose', 'false', 'no')]
  };
  const seen = [];
  const run = await runFlowGraph(graph, async (current, value) => {
    seen.push([current.id, value]);
    if (current.type === 'start') return { outputs: { out: { code: 200 } } };
    if (current.id === 'choose') return { outputs: { true: { code: 200 } }, result: { type: 'condition', matched: true } };
    return { result: { type: current.id, received: value } };
  });
  assert.equal(run.visits, 3);
  assert.equal(run.stopped, false);
  assert.deepEqual(seen.map(([id]) => id), ['start', 'choose', 'yes']);
  assert.deepEqual(run.results, [{ type: 'condition', matched: true }, { type: 'yes', received: { code: 200 } }]);
});

test('Flow graph runner contains node failures, invalid results, bad ports, cycles, and queue fanout', async () => {
  const graph = simpleGraph();
  const failed = await runFlowGraph(graph, async (current) => {
    if (current.id === 'start') throw new Error('fixture failure');
    return {};
  });
  assert.match(failed.results[0].error, /fixture failure/);
  assert.deepEqual(failed.results.map((item) => item.nodeId), ['start']);

  const invalid = await runFlowGraph(graph, async () => null);
  assert.match(invalid.results[0].error, /invalid execution result/);
  const invalidOutputs = await runFlowGraph(graph, async (current) => current.type === 'start' ? { outputs: [] } : {});
  assert.match(invalidOutputs.results[0].error, /outputs must be an object/);
  const invalidPort = await runFlowGraph(graph, async (current) => current.type === 'start' ? { outputs: { invalid: true } } : {});
  assert.match(invalidPort.results[0].error, /unsupported output port/);

  const cyclic = { nodes: [node('start', 'start'), node('loop', 'getVariable', { scope: 'flow', key: 'counter' })], connections: [edge('start', 'out', 'loop'), edge('loop', 'out', 'loop')] };
  const limited = await runFlowGraph(cyclic, async (current, value) => ({ outputs: { out: value } }), { maxVisits: 3 });
  assert.equal(limited.visits, 3);
  assert.equal(limited.stopped, true);
  assert.match(limited.results.at(-1).error, /3 node executions/);
  const hardCapped = await runFlowGraph(cyclic, async (current, value) => ({ outputs: { out: value } }), { maxVisits: MAX_VISITS + 1 });
  assert.equal(hardCapped.visits, MAX_VISITS);
  assert.match(hardCapped.results.at(-1).error, new RegExp(`${MAX_VISITS} node executions`));

  const fanout = { nodes: [node('start', 'start'), node('a', 'output'), node('b', 'output')], connections: [edge('start', 'out', 'a'), edge('start', 'out', 'b')] };
  const queueLimited = await runFlowGraph(fanout, async (current) => current.type === 'start' ? { outputs: { out: null } } : {}, { maxQueuedTokens: 1 });
  assert.equal(queueLimited.stopped, true);
  assert.match(queueLimited.results.at(-1).error, /1 queued node executions/);
  const queueHardCapped = await runFlowGraph(fanout, async (current) => current.type === 'start' ? { outputs: { out: null } } : {}, { maxQueuedTokens: MAX_QUEUED_TOKENS + 1 });
  assert.equal(queueHardCapped.stopped, false);
  await assert.rejects(runFlowGraph({ nodes: [], connections: [] }, () => ({})), /1–500 nodes/);
  await assert.rejects(runFlowGraph(graph, null), /requires an executeNode function/);
});

test('Flow graph batches visit each item before the done port and preserve per-token metadata', async () => {
  const graph = {
    nodes: [node('start', 'start'), node('loop', 'forEach', { expression: 'jsonPath("$.items")' }), node('collect', 'collect', { forNodeId: 'loop' }), node('done', 'output')],
    connections: [edge('start', 'out', 'loop'), edge('loop', 'each', 'collect'), edge('loop', 'done', 'collect'), edge('collect', 'out', 'done')]
  };
  const collected = [];
  const order = [];
  const run = await runFlowGraph(graph, async (current, value, context) => {
    order.push(current.id);
    if (current.id === 'start') return { outputs: { out: null }, metadata: { root: true } };
    if (current.id === 'loop') {
      assert.equal(context.metadata.root, true);
      return { outputs: {
        each: flowGraphBatch([flowGraphEmission('a', { root: true, index: 0 }), flowGraphEmission('b', { root: true, index: 1 })]),
        done: flowGraphEmission(2, { root: true, done: true })
      } };
    }
    if (current.id === 'collect' && !context.metadata.done) {
      collected.push([value, context.metadata.index]); return {};
    }
    if (current.id === 'collect') return { outputs: { out: collected.map(([item]) => item) } };
    return { result: { type: 'output', value } };
  });
  assert.deepEqual(order, ['start', 'loop', 'collect', 'collect', 'collect', 'done']);
  assert.deepEqual(collected, [['a', 0], ['b', 1]]);
  assert.deepEqual(run.results, [{ type: 'output', value: ['a', 'b'] }]);
  assert.throws(() => flowGraphBatch(null), /must be an array/);
});
