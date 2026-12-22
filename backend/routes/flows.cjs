const { applyCollectionVariableValues, applyGlobalVariableChanges, globalChangesForKeys, saveValue, sendLocalRequest, snapshotVariableValues, variableMatchesSnapshot } = require('../local-request.cjs');
const { collectionVariablesMap, environmentMap } = require('../request.cjs');
const { describeFlowCondition, evaluateFlowArray, evaluateFlowScalar, flowBranchMatches, parseFlowExpression, parseFlowJsonPath } = require('../flow-expression.cjs');
const { flattenItems } = require('../collection.cjs');
const { flowGraphBatch, flowGraphEmission, runFlowGraph, validateFlowGraph } = require('../flow-graph.cjs');
const { id, now } = require('../store.cjs');
const { readJson, sendJson } = require('../http.cjs');

const FLOW_COLLECT_MAX_BYTES = 1024 * 1024;

function validFlowCondition(condition) {
  switch (condition?.kind) {
    case 'statusClass': return ['2xx', '3xx', '4xx', '5xx'].includes(condition.value);
    case 'jsonPathEquals':
      return Boolean(parseFlowJsonPath(condition.path))
        && (condition.value === null || ['string', 'number', 'boolean'].includes(typeof condition.value));
    case 'expression': return Boolean(parseFlowExpression(condition.expression));
    default: return false;
  }
}

function flowRequest(state, workspaceId, reference) {
  if (typeof reference?.collectionId !== 'string' || typeof reference.requestId !== 'string') return null;
  const collection = state.collections.find(item => item.id === reference.collectionId && item.workspaceId === workspaceId);
  return collection && flattenItems(collection.items).find(item => item.id === reference.requestId);
}

function validateTransform(step, index, state, workspaceId) {
  const validScope = ['collection', 'environment', 'flow'].includes(step.scope);
  const validKey = typeof step.key === 'string' && step.key.trim().length > 0 && step.key.trim().length <= 200;
  if (index === 0 || step.operation !== 'setVariable' || !validScope || !validKey || !parseFlowExpression(step.expression)) {
    return `Flow transform ${index + 1} must set a Flow, Collection, or Environment variable from a supported scalar expression after a request.`;
  }
  if (step.scope === 'collection' && !state.collections.some(item => item.id === step.collectionId && item.workspaceId === workspaceId)) {
    return `Flow transform ${index + 1} must target a Collection in this workspace.`;
  }
}

function validateFlowSteps(steps, state, workspaceId) {
  if (steps.length > 500) return 'A Flow can contain at most 500 request steps.';
  for (const [index, step] of steps.entries()) {
    if (step?.type === 'transform') {
      const error = validateTransform(step, index, state, workspaceId);
      if (error) return error;
      continue;
    }
    let references = [step];
    if (step?.type === 'branch') {
      if (index === 0 || !validFlowCondition(step.condition)) {
        return `Flow branch ${index + 1} requires a preceding step and a supported response condition.`;
      }
      references = [step.then, step.else];
    } else if (step?.type != null && step.type !== 'request') {
      return `Flow step ${index + 1} has an unsupported type.`;
    }
    if (references.some(reference => !flowRequest(state, workspaceId, reference))) {
      return `Flow step ${index + 1} must reference a saved request in this workspace.`;
    }
  }
}

async function updateFlow({ res, store, state, workspaceId }, flow, body) {
  const changes = { updatedAt: now() };
  if (typeof body.name === 'string' && body.name.trim()) changes.name = body.name.trim().slice(0, 200);
  if (body.graph !== undefined) {
    const error = validateFlowGraphForWorkspace(body.graph, state, workspaceId);
    if (error) return sendJson(res, 400, { error });
    changes.graph = body.graph;
  }
  if (Array.isArray(body.steps)) {
    const error = validateFlowSteps(body.steps, state, workspaceId);
    if (error) return sendJson(res, 400, { error });
    changes.steps = body.steps;
  }
  await store.update(flow, changes);
  return sendJson(res, 200, flow);
}

async function handleFlows(context) {
  const { req, res, route, store, state, workspaceId } = context;
  if (req.method === 'POST' && route === '/flows') {
    const body = await readJson(req);
    const flow = { id: id(), workspaceId, name: body.name || 'New Flow', steps: [], ...(body.graph !== undefined ? { graph: body.graph } : {}), createdAt: now(), updatedAt: now() };
    if (body.graph !== undefined) {
      const graphError = validateFlowGraphForWorkspace(body.graph, state, workspaceId);
      if (graphError) return sendJson(res, 400, { error: graphError });
    }
    await store.append(state.flows, flow);
    return sendJson(res, 201, flow);
  }
  if (!route.startsWith('/flows/')) return;
  const run = req.method === 'POST' && route.endsWith('/run');
  if (!run && req.method !== 'PUT' && req.method !== 'DELETE') return;
  const flowId = route.split('/')[2];
  const flow = state.flows.find(item => item.id === flowId && item.workspaceId === workspaceId);
  if (!flow) return sendJson(res, 404, { error: 'Flow not found' });
  if (req.method === 'DELETE') {
    await store.update(state, { flows: state.flows.filter(item => item !== flow) });
    return sendJson(res, 200, { ok: true });
  }
  const body = await readJson(req);
  if (run) return runFlow(context, flow, body);
  return updateFlow(context, flow, body);
}

// Both sequential and graph Flows execute against a snapshot. Only keys
// touched by the run are copied back to the live workspace.
function createFlowRun(context, environmentId) {
  const { state, store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache } = context;
  const runState = structuredClone(state);
  const flowVariables = new Map();
  const persistedEnvironmentKeys = new Set();
  const persistedCollectionKeys = new Map();
  const persistedGlobalKeys = new Set();
  const initialGlobals = runState.globals.find((item) => item.workspaceId === workspaceId);
  const flowGlobalBaseline = snapshotVariableValues(initialGlobals?.values);

  function updateCollection(collection, values) {
    const changed = applyCollectionVariableValues(collection, values);
    if (!changed.length) return;
    if (!persistedCollectionKeys.has(collection.id)) persistedCollectionKeys.set(collection.id, new Set());
    for (const key of changed) persistedCollectionKeys.get(collection.id).add(key);
  }

  async function send(request, collectionId, iterationData = {}) {
    const { result, environmentValues, collectionValues, globalChanges } = await sendLocalRequest({
      ...request, collectionId, environmentId,
      iterationData: { ...iterationData, ...Object.fromEntries(flowVariables) }
    }, runState, { store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache });
    for (const [key, value] of Object.entries(environmentValues)) {
      saveValue(runState, environmentId, key, value);
      persistedEnvironmentKeys.add(key);
    }
    updateCollection(runState.collections.find(item => item.id === collectionId), collectionValues);
    for (const key of applyGlobalVariableChanges(runState, workspaceId, globalChanges)) persistedGlobalKeys.add(key);
    return result;
  }

  function setVariable(node, value, environmentError) {
    const key = node.key.trim();
    if (node.scope === 'flow') flowVariables.set(key, value ?? '');
    else if (node.scope === 'environment') {
      const target = runState.environments.find((item) => item.id === environmentId && !item.builtIn && item.workspaceId === workspaceId);
      if (!target) throw new Error(environmentError);
      saveValue(runState, environmentId, key, value ?? '');
      persistedEnvironmentKeys.add(key);
    } else {
      const collection = runState.collections.find((item) => item.id === node.collectionId && item.workspaceId === workspaceId);
      if (!collection) throw new Error('Target Collection no longer exists in this workspace.');
      updateCollection(collection, { [key]: value });
    }
  }

  function getVariable(node) {
    let values;
    if (node.scope === 'flow') values = Object.fromEntries(flowVariables);
    else if (node.scope === 'environment') values = environmentMap(runState, environmentId);
    else values = collectionVariablesMap(runState, node.collectionId);
    if (!Object.hasOwn(values, node.key)) throw new Error(`Variable “${node.key}” is not defined in the ${node.scope} scope.`);
    return values[node.key];
  }

  async function save() {
    const runEnvironment = runState.environments.find((item) => item.id === environmentId);
    const liveEnvironment = state.environments.find((item) => item.id === environmentId);
    if (runEnvironment && liveEnvironment) {
      const values = new Map(runEnvironment.values.map((entry) => [entry.key, entry.value]));
      for (const key of persistedEnvironmentKeys) if (values.has(key)) saveValue(state, environmentId, key, values.get(key));
    }
    for (const [collectionId, keys] of persistedCollectionKeys) {
      const runCollection = runState.collections.find((item) => item.id === collectionId);
      const liveCollection = store.collection(collectionId, workspaceId);
      if (!runCollection || !liveCollection) continue;
      const runValues = new Map((runCollection.variables || []).map((entry) => [entry.key, entry.value]));
      applyCollectionVariableValues(liveCollection, Object.fromEntries([...keys].filter((key) => runValues.has(key)).map((key) => [key, runValues.get(key)])));
    }
    const runGlobals = runState.globals.find((item) => item.workspaceId === workspaceId);
    const liveGlobals = state.globals.find((item) => item.workspaceId === workspaceId);
    if (runGlobals && liveGlobals) {
      const updates = globalChangesForKeys(runGlobals, [...persistedGlobalKeys]
        .filter((key) => variableMatchesSnapshot(liveGlobals.values, flowGlobalBaseline, key)));
      applyGlobalVariableChanges(state, workspaceId, updates);
    }
    await store.save();
  }

  return { runState, workspaceId, send, setVariable, getVariable, save };
}

function transformStep(run, step, lastResponse) {
  const result = { type: 'transform', operation: step.operation, scope: step.scope, key: step.key.trim() };
  const evaluated = evaluateFlowScalar(step.expression, lastResponse);
  if (!evaluated.valid) return { ...result, error: 'Transform expression did not produce a scalar value from the previous response.' };
  try {
    run.setVariable(step, evaluated.value, 'Choose a local Environment before setting an Environment variable.');
    return { ...result, success: true };
  } catch (error) {
    return { ...result, error: error.message };
  }
}

async function runFlow(context, flow, body) {
  const { res, state, workspaceId } = context;
  const environmentId = body.environmentId || state.activeEnvironmentId;
  if (environmentId && !state.environments.some((item) => item.id === environmentId && !item.builtIn && item.workspaceId === workspaceId)) return sendJson(res, 404, { error: 'Environment not found' });
  const run = createFlowRun(context, environmentId);
  if (flow.graph?.nodes?.length > 1) {
    try {
      const graphReport = await runSavedFlowGraph(flow, run);
      return sendJson(res, 200, { flow: flow.name, ...graphReport });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  const results = [];
  let lastResponse = null;
  for (const step of flow.steps) {
    if (step.type === 'transform') {
      results.push(transformStep(run, step, lastResponse));
      continue;
    }
    let reference = step;
    if (step.type === 'branch') {
      const matched = flowBranchMatches(step.condition, lastResponse);
      reference = matched ? step.then : step.else;
      const condition = describeFlowCondition(step.condition);
      results.push({ type: 'branch', condition, matched, requestId: reference.requestId });
    }
    const collection = state.collections.find((item) => item.id === reference.collectionId && item.workspaceId === workspaceId);
    const request = collection && flattenItems(collection.items).find((item) => item.id === reference.requestId);
    if (!request) { results.push({ requestId: reference.requestId, error: 'Request no longer exists' }); lastResponse = null; continue; }
    try {
      const result = await run.send(request, collection.id);
      results.push({ type: 'request', requestId: request.id, name: request.name, code: result.code, responseTime: result.responseTime, tests: result.tests, ...(result.skipped ? { skipped: true } : {}) });
      lastResponse = { code: result.code, body: result.body, tests: result.tests };
    } catch (error) { results.push({ type: 'request', requestId: request.id, name: request.name, error: error.message, tests: [] }); lastResponse = null; }
  }
  await run.save();
  return sendJson(res, 200, { flow: flow.name, results });
}

function validateFlowGraphForWorkspace(graph, state, workspaceId) {
  const structural = validateFlowGraph(graph);
  if (!structural.valid) return structural.error;
  for (const node of graph.nodes) {
    if (node.type === 'request') {
      if (!flowRequest(state, workspaceId, node)) return `Request node ${node.id} must reference a saved request in this workspace.`;
    } else if (node.type === 'condition') {
      if (!validFlowCondition(node.condition)) return `Condition node ${node.id} has an unsupported condition.`;
    } else if (node.type === 'createVariable' && !parseFlowExpression(node.expression)) {
      return `Create Variable node ${node.id} has an unsupported expression.`;
    } else if (node.type === 'forEach' && !parseFlowExpression(node.expression)) {
      return `For Each node ${node.id} has an unsupported expression.`;
    }
    if ((node.type === 'createVariable' || node.type === 'getVariable') && node.scope === 'collection'
      && !state.collections.some((item) => item.id === node.collectionId && item.workspaceId === workspaceId)) {
      return `Variable node ${node.id} must target a Collection in this workspace.`;
    }
    if (node.type === 'collect' && !graph.nodes.some((candidate) => candidate.id === node.forNodeId && ['forEach', 'repeat'].includes(candidate.type))) {
      return `Collect node ${node.id} must reference a For Each or Repeat node in this graph.`;
    }
  }
  return null;
}

function createCollector() {
  const collectedValues = new Map();
  const collectedByteSizes = new Map();
  const failedCollections = new Set();
  let collectedTotalBytes = 0;
  const discardCollectedGroup = (groupId) => {
    collectedValues.delete(groupId);
    collectedTotalBytes -= collectedByteSizes.get(groupId) || 0;
    collectedByteSizes.delete(groupId);
  };

  function append(frame, input) {
    if (failedCollections.has(frame.groupId)) return {};
    let serialized;
    try { serialized = JSON.stringify(input ?? null); }
    catch {
      failedCollections.add(frame.groupId);
      discardCollectedGroup(frame.groupId);
      throw new Error('Collect value cannot be serialized as JSON.');
    }
    const byteLength = Buffer.byteLength(serialized ?? 'null');
    if (collectedTotalBytes + byteLength > FLOW_COLLECT_MAX_BYTES) {
      failedCollections.add(frame.groupId);
      discardCollectedGroup(frame.groupId);
      throw new Error('Collect results exceed the 1 MiB per-run limit.');
    }
    const values = collectedValues.get(frame.groupId) || [];
    values.push(input);
    collectedValues.set(frame.groupId, values);
    collectedByteSizes.set(frame.groupId, (collectedByteSizes.get(frame.groupId) || 0) + byteLength);
    collectedTotalBytes += byteLength;
    return {};
  }

  return function collect(node, input, context) {
    const frames = Array.isArray(context.metadata?.loopFrames) ? context.metadata.loopFrames : [];
    const frame = [...frames].reverse().find((entry) => entry.nodeId === node.forNodeId);
    const completed = Array.isArray(context.metadata?.completedLoops) ? context.metadata.completedLoops : [];
    const completion = [...completed].reverse().find((entry) => entry.nodeId === node.forNodeId);
    if (frame) return append(frame, input);
    if (!completion) throw new Error('Collect received a value outside its configured For Each node.');
    if (failedCollections.delete(completion.groupId)) {
      discardCollectedGroup(completion.groupId);
      return {};
    }
    const values = collectedValues.get(completion.groupId) || [];
    discardCollectedGroup(completion.groupId);
    const metadata = { ...context.metadata, completedLoops: completed.filter((entry) => entry !== completion) };
    return {
      outputs: { out: flowGraphEmission(values, metadata) },
      result: { type: 'collect', nodeId: node.id, forNodeId: node.forNodeId, count: values.length }
    };
  };
}

async function runSavedFlowGraph(flow, run) {
  const { runState, workspaceId } = run;
  const collect = createCollector();
  const report = await runFlowGraph(flow.graph, async (node, input, context) => {
    if (node.type === 'start') return { outputs: { out: undefined } };
    if (node.type === 'request') {
      const collection = runState.collections.find((item) => item.id === node.collectionId && item.workspaceId === workspaceId);
      const request = collection && flattenItems(collection.items).find((item) => item.id === node.requestId);
      if (!request) throw new Error('Request no longer exists in this workspace.');
      const result = await run.send(request, collection.id, context.metadata?.iterationData);
      const response = { code: result.code, body: result.body, tests: result.tests };
      return {
        outputs: { out: response },
        result: { type: 'request', requestId: request.id, name: request.name, code: result.code, responseTime: result.responseTime, tests: result.tests, ...(result.skipped ? { skipped: true } : {}) }
      };
    }
    if (node.type === 'condition') {
      const matched = flowBranchMatches(node.condition, input);
      return {
        outputs: { [matched ? 'true' : 'false']: input },
        result: { type: 'condition', nodeId: node.id, condition: describeFlowCondition(node.condition), matched }
      };
    }
    if (node.type === 'forEach') {
      const evaluated = evaluateFlowArray(node.expression, input);
      if (!evaluated.valid) throw new Error('For Each expression must resolve to a bounded JSON array from the incoming response.');
      return flowGraphLoopExecution(node, evaluated.value, context, 'forEach');
    }
    if (node.type === 'repeat') {
      return flowGraphLoopExecution(node, Array.from({ length: node.count }, (_, index) => index), context, 'repeat');
    }
    if (node.type === 'collect') return collect(node, input, context);
    if (node.type === 'createVariable') {
      const evaluated = evaluateFlowScalar(node.expression, input);
      if (!evaluated.valid) throw new Error('Expression did not produce a scalar value from the incoming response.');
      const key = node.key.trim();
      run.setVariable(node, evaluated.value, 'Choose a local Environment before creating an Environment variable.');
      return { outputs: { out: input }, result: { type: 'createVariable', nodeId: node.id, scope: node.scope, key, success: true } };
    }
    if (node.type === 'getVariable') {
      const value = run.getVariable(node);
      return { outputs: { out: value }, result: { type: 'getVariable', nodeId: node.id, scope: node.scope, key: node.key, success: true } };
    }
    if (node.type === 'output') return { result: { type: 'output', nodeId: node.id, value: flowGraphOutputValue(input) } };
    throw new Error(`Unsupported Flow node type: ${node.type}`);
  });
  await run.save();
  return report;
}

function flowGraphOutputValue(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (value === undefined) return null;
  if (value && typeof value === 'object' && Number.isFinite(value.code) && typeof value.body === 'string') {
    return { code: value.code, body: value.body.slice(0, 65536), truncated: value.body.length > 65536, tests: Array.isArray(value.tests) ? value.tests.slice(0, 100) : [] };
  }
  try {
    const json = JSON.stringify(value);
    return json.length > 65536 ? `${json.slice(0, 65536)}…` : json;
  } catch { return '[unavailable value]'; }
}

function flowGraphLoopExecution(node, items, context, type) {
  const groupId = `${node.id}:${context.visit}`;
  const parentMetadata = context.metadata || {};
  const parentFrames = Array.isArray(parentMetadata.loopFrames) ? parentMetadata.loopFrames : [];
  const parentLoops = Array.isArray(parentMetadata.completedLoops) ? parentMetadata.completedLoops : [];
  const itemEmissions = items.map((value, index) => {
    const iterationData = value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
    return flowGraphEmission(value, {
      ...parentMetadata,
      loopFrames: [...parentFrames, { nodeId: node.id, groupId, index, count: items.length }],
      completedLoops: parentLoops,
      iterationData: { ...(parentMetadata.iterationData || {}), ...iterationData, index }
    });
  });
  const doneMetadata = {
    ...parentMetadata,
    loopFrames: parentFrames,
    completedLoops: [...parentLoops, { nodeId: node.id, groupId, count: items.length }]
  };
  return {
    outputs: {
      each: flowGraphBatch(itemEmissions),
      done: flowGraphEmission(items.length, doneMetadata)
    },
    result: { type, nodeId: node.id, count: items.length }
  };
}

module.exports = { handleFlows };
