'use strict';

const NODE_PORTS = Object.freeze({
  start: { inputs: [], outputs: ['out'] },
  request: { inputs: ['in'], outputs: ['out'] },
  condition: { inputs: ['in'], outputs: ['true', 'false'] },
  forEach: { inputs: ['in'], outputs: ['each', 'done'] },
  repeat: { inputs: ['in'], outputs: ['each', 'done'] },
  collect: { inputs: ['in'], outputs: ['out'] },
  createVariable: { inputs: ['in'], outputs: ['out'] },
  getVariable: { inputs: ['in'], outputs: ['out'] },
  output: { inputs: ['in'], outputs: [] }
});

const BATCH = Symbol('flow-graph.batch');
const EMISSION = Symbol('flow-graph.emission');

const MAX_NODES = 500;
const MAX_CONNECTIONS = 1500;
const MAX_VISITS = 1000;
const MAX_QUEUED_TOKENS = 10000;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateShape(graph) {
  if (!isRecord(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.connections)) {
    return { valid: false, error: 'Flow graph must contain nodes and connections arrays.' };
  }
  if (graph.nodes.length < 1 || graph.nodes.length > MAX_NODES) {
    return { valid: false, error: `Flow graph must contain 1–${MAX_NODES} nodes.` };
  }
  if (graph.connections.length > MAX_CONNECTIONS) {
    return { valid: false, error: `Flow graph can contain at most ${MAX_CONNECTIONS} connections.` };
  }
}

function validateRequestNode(node) {
  if (node.type === 'request' && (!nonEmptyString(node.collectionId) || !nonEmptyString(node.requestId))) {
    return { valid: false, error: `Request node ${node.id} must reference a saved request.` };
  }
  if (node.type === 'condition' && !isRecord(node.condition)) {
    return { valid: false, error: `Condition node ${node.id} must define a condition.` };
  }
  if (node.type === 'forEach' && (!nonEmptyString(node.expression) || node.expression.length > 512)) {
    return { valid: false, error: `For Each node ${node.id} must define a bounded array expression.` };
  }
}

function validateDataNode(node) {
  if (node.type === 'repeat' && (!Number.isSafeInteger(node.count) || node.count < 0 || node.count > 100)) {
    return { valid: false, error: `Repeat node ${node.id} must have a count from 0 to 100.` };
  }
  if (node.type === 'collect' && !nonEmptyString(node.forNodeId)) {
    return { valid: false, error: `Collect node ${node.id} must reference a loop node.` };
  }
  if (node.type === 'createVariable' && !validVariableNode(node, true)) {
    return { valid: false, error: `Create Variable node ${node.id} has an invalid scope, key, or expression.` };
  }
  if (node.type === 'getVariable' && !validVariableNode(node, false)) {
    return { valid: false, error: `Get Variable node ${node.id} has an invalid scope or key.` };
  }
}

function connectNodes(graph, byId, seenConnections, outgoing) {
  for (const [index, connection] of graph.connections.entries()) {
    if (!isRecord(connection) || !isRecord(connection.from) || !isRecord(connection.to)) {
      return { valid: false, error: `Flow graph connection ${index + 1} has an invalid shape.` };
    }
    const fromNode = byId.get(connection.from.nodeId);
    const toNode = byId.get(connection.to.nodeId);
    if (!fromNode || !toNode) return { valid: false, error: `Flow graph connection ${index + 1} references a missing node.` };
    if (toNode.type === 'start') return { valid: false, error: 'Connections cannot target the Start node.' };
    const sourcePorts = NODE_PORTS[fromNode.type].outputs;
    const targetPorts = NODE_PORTS[toNode.type].inputs;
    if (!sourcePorts.includes(connection.from.port) || !targetPorts.includes(connection.to.port)) {
      return { valid: false, error: `Flow graph connection ${index + 1} uses an invalid port.` };
    }
    const key = `${connection.from.nodeId}\0${connection.from.port}\0${connection.to.nodeId}\0${connection.to.port}`;
    if (seenConnections.has(key)) return { valid: false, error: `Flow graph connection ${index + 1} is duplicated.` };
    seenConnections.add(key);
    outgoing.get(fromNode.id).push(connection);
  }
}

function validateFlowGraph(graph) {
  const validateShapeError = validateShape(graph);
  if (validateShapeError) return validateShapeError;

  const byId = new Map();
  let starts = 0;
  for (const [index, node] of graph.nodes.entries()) {
    if (!isRecord(node) || typeof node.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(node.id)) {
      return { valid: false, error: `Flow graph node ${index + 1} has an invalid id.` };
    }
    if (byId.has(node.id)) return { valid: false, error: `Flow graph node id “${node.id}” is duplicated.` };
    if (!Object.hasOwn(NODE_PORTS, node.type)) return { valid: false, error: `Flow graph node ${index + 1} has an unsupported type.` };
    if (node.type === 'start') starts++;
    const validateRequestNodeError = validateRequestNode(node);
    if (validateRequestNodeError) return validateRequestNodeError;
    const validateDataNodeError = validateDataNode(node);
    if (validateDataNodeError) return validateDataNodeError;
    byId.set(node.id, node);
  }
  if (starts !== 1) return { valid: false, error: 'Flow graph must contain exactly one Start node.' };

  const start = graph.nodes.find((node) => node.type === 'start');
  const outgoing = new Map(graph.nodes.map((node) => [node.id, []]));
  const seenConnections = new Set();
  const connectNodesError = connectNodes(graph, byId, seenConnections, outgoing);
  if (connectNodesError) return connectNodesError;

  const reachable = new Set([start.id]);
  const queue = [start.id];
  while (queue.length) {
    const nodeId = queue.shift();
    for (const connection of outgoing.get(nodeId)) {
      if (!reachable.has(connection.to.nodeId)) {
        reachable.add(connection.to.nodeId);
        queue.push(connection.to.nodeId);
      }
    }
  }
  if (reachable.size !== graph.nodes.length) {
    const disconnected = graph.nodes.find((node) => !reachable.has(node.id));
    return { valid: false, error: `Flow graph node ${disconnected.id} is not reachable from Start.` };
  }
  return { valid: true, error: null, start, byId, outgoing };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validVariableNode(node, requiresExpression) {
  const validScope = ['flow', 'collection', 'environment'].includes(node.scope);
  const validKey = nonEmptyString(node.key) && node.key.trim().length <= 200;
  const validCollection = node.scope !== 'collection' || nonEmptyString(node.collectionId);
  const validExpression = !requiresExpression || (nonEmptyString(node.expression) && node.expression.length <= 512);
  return validScope && validKey && validCollection && validExpression;
}

function scheduleOutputs({ outputs, node, results, validation, outputMetadata, queue, scheduled, maxQueuedTokens, visits }) {
  for (const [port, output] of Object.entries(outputs)) {
    if (!NODE_PORTS[node.type].outputs.includes(port)) {
      results.push({ type: node.type, nodeId: node.id, error: `Flow node returned unsupported output port “${port}”.` });
      continue;
    }
    const connections = validation.outgoing.get(node.id).filter((connection) => connection.from.port === port);
    const emissions = output && output[BATCH] ? output[BATCH] : [output];
    for (const raw of emissions) {
      const emission = raw && raw[EMISSION] ? raw[EMISSION] : { value: raw };
      const metadata = emission.metadata === undefined ? outputMetadata : emission.metadata;
      for (const connection of connections) {
        if (queue.length + scheduled.length >= maxQueuedTokens) {
        results.push({ type: 'runtime-limit', error: `Flow stopped after ${maxQueuedTokens} queued node executions.` });
        return { results, visits, stopped: true };
        }
        scheduled.push({ nodeId: connection.to.nodeId, value: emission.value, metadata });
      }
    }
  }
}

async function runFlowGraph(graph, executeNode, options = {}) {
  const validation = validateFlowGraph(graph);
  if (!validation.valid) throw new Error(validation.error);
  if (typeof executeNode !== 'function') throw new TypeError('Flow graph runner requires an executeNode function.');
  const maxVisits = boundedLimit(options.maxVisits, MAX_VISITS);
  const maxQueuedTokens = boundedLimit(options.maxQueuedTokens, MAX_QUEUED_TOKENS);
  const queue = [{ nodeId: validation.start.id, value: undefined, metadata: undefined }];
  const results = [];
  let visits = 0;

  while (queue.length) {
    if (visits >= maxVisits) {
      results.push({ type: 'runtime-limit', error: `Flow stopped after ${maxVisits} node executions.` });
      break;
    }
    const token = queue.pop();
    const node = validation.byId.get(token.nodeId);
    visits++;
    let execution;
    try {
      execution = await executeNode(node, token.value, { visit: visits, metadata: token.metadata });
    } catch (error) {
      results.push({ type: node.type, nodeId: node.id, error: error?.message || String(error) });
      continue;
    }
    if (!isRecord(execution)) {
      results.push({ type: node.type, nodeId: node.id, error: 'Flow node returned an invalid execution result.' });
      continue;
    }
    if (execution.result !== undefined) results.push(execution.result);
    const outputs = execution.outputs === undefined ? {} : execution.outputs;
    if (!isRecord(outputs)) {
      results.push({ type: node.type, nodeId: node.id, error: 'Flow node outputs must be an object.' });
      continue;
    }
    const scheduled = [];
    const outputMetadata = execution.metadata === undefined ? token.metadata : execution.metadata;
    const scheduleOutputsError = scheduleOutputs({ outputs, node, results, validation, outputMetadata, queue, scheduled, maxQueuedTokens, visits });
    if (scheduleOutputsError) return scheduleOutputsError;
    for (let index = scheduled.length - 1; index >= 0; index--) queue.push(scheduled[index]);
  }
  return { results, visits, stopped: results.some((item) => item.type === 'runtime-limit') };
}

function flowGraphBatch(emissions) {
  if (!Array.isArray(emissions)) throw new TypeError('Flow graph batch must be an array.');
  return { [BATCH]: emissions };
}

function flowGraphEmission(value, metadata) {
  return { [EMISSION]: { value, metadata } };
}

function boundedLimit(input, ceiling) {
  if (!Number.isSafeInteger(input) || input < 1) return ceiling;
  return Math.min(input, ceiling);
}

module.exports = { MAX_CONNECTIONS, MAX_NODES, MAX_QUEUED_TOKENS, MAX_VISITS, NODE_PORTS, flowGraphBatch, flowGraphEmission, runFlowGraph, validateFlowGraph };
