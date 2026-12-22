const { id, now } = require('../store.cjs');
const { interpolate, interpolateDeep, globalVariablesMap, collectionVariablesMap, environmentMap } = require('../request.cjs');
const { executeGrpc } = require('../grpc.cjs');
const mqttRuntime = require('../mqtt.cjs');
const websocketRuntime = require('../websocket.cjs');
const { readJson, sendJson } = require('../http.cjs');

function protocolVariableScope(input, state, store, workspaceId) {
  const collectionId = input.collectionId || null;
  const environmentId = input.environmentId || state.activeEnvironmentId;
  if (collectionId && !store.collection(collectionId, workspaceId)) return { error: 'Collection not found', status: 404 };
  if (environmentId && !state.environments.some((item) => item.id === environmentId && !item.builtIn && item.workspaceId === workspaceId)) return { error: 'Environment not found', status: 404 };
  return {
    collectionId,
    environmentId,
    values: { ...globalVariablesMap(state, workspaceId), ...collectionVariablesMap(state, collectionId), ...environmentMap(state, environmentId) }
  };
}

function trimWorkspaceHistory(history, workspaceId) {
  const ownEntries = history.filter((item) => item.workspaceId === workspaceId);
  for (const entry of ownEntries.slice(200)) {
    const index = history.indexOf(entry);
    if (index >= 0) history.splice(index, 1);
  }
}

async function handleOAuth({ req, res, route, oauthManager }) {
  if (req.method === 'POST' && route === '/oauth/authorize') {
    try {
      const config = await readJson(req, 1024 * 1024);
      return sendJson(res, 201, await oauthManager.start(config));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && route === '/oauth/refresh') {
    try {
      const input = await readJson(req, 1024 * 1024);
      return sendJson(res, 200, await oauthManager.refresh(input, input.refreshToken));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'GET' && route.startsWith('/oauth/sessions/')) {
    const sessionId = route.split('/')[3];
    const status = oauthManager.status(sessionId);
    return status ? sendJson(res, 200, status) : sendJson(res, 404, { error: 'OAuth authorization session not found.' });
  }
}

async function handleGrpc({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'POST' && route === '/grpc') {
    const body = await readJson(req);
    const scope = protocolVariableScope(body, state, store, workspaceId);
    if (scope.error) return sendJson(res, scope.status, { error: scope.error });
    const input = interpolateDeep(body.grpc || body, scope.values);
    try {
      const result = await executeGrpc(input);
      const entry = {
        id: id(), workspaceId, method: 'gRPC', url: `${result.target}/${result.service}/${result.method}`,
        responseTime: result.responseTime, createdAt: now(),
        request: { collectionId: body.collectionId || null, environmentId: body.environmentId || null, grpc: input }
      };
      state.history.unshift(entry); trimWorkspaceHistory(state.history, workspaceId); await store.save();
      return sendJson(res, 200, result);
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

async function connectWebSocket({ req, res, store, state, workspaceId, websocketManager }) {
  const body = await readJson(req);
  const scope = protocolVariableScope(body, state, store, workspaceId);
  if (scope.error) return sendJson(res, scope.status, { error: scope.error });
  const request = interpolateDeep(body.request || body, scope.values);
  let connection;
  let entry;
  try {
    const headers = { ...(request.headers || {}) };
    const target = websocketRuntime.applyAuth(request.url || '', headers, request.auth, scope.values);
    const result = await websocketManager.connect({ url: target, headers });
    connection = websocketManager.get(result.id);
    if (connection) connection.variableScope = { collectionId: scope.collectionId, environmentId: scope.environmentId };
    const historyRequest = structuredClone(body.request || body);
    historyRequest.method ||= 'WEBSOCKET';
    historyRequest.collectionId = body.collectionId || null;
    historyRequest.environmentId = body.environmentId || null;
    entry = {
      id: id(), workspaceId, method: 'WEBSOCKET', url: result.url,
      createdAt: now(), request: historyRequest
    };
    state.history.unshift(entry); trimWorkspaceHistory(state.history, workspaceId); await store.save();
    return sendJson(res, 200, result);
  } catch (error) {
    if (entry) state.history = state.history.filter((item) => item.id !== entry.id);
    if (connection) websocketManager.disconnect(connection);
    return sendJson(res, 400, { error: error.message });
  }
}

async function handleWebSocket({ req, res, route, store, state, workspaceId, websocketManager }) {
  if (req.method === 'POST' && route === '/websocket/connect') {
    return connectWebSocket({ req, res, store, state, workspaceId, websocketManager });
  }
  const websocketParts = route.split('/').filter(Boolean);
  if (websocketParts[0] === 'websocket' && websocketParts[1] && websocketParts[1] !== 'connect') {
    const connection = websocketManager.get(websocketParts[1]);
    if (!connection) return sendJson(res, 404, { error: 'WebSocket connection not found.' });
    try {
      if (req.method === 'POST' && websocketParts[2] === 'send') {
        const body = await readJson(req);
        const scope = protocolVariableScope(connection.variableScope || {}, state, store, workspaceId);
        if (scope.error) return sendJson(res, scope.status, { error: scope.error });
        return sendJson(res, 200, await websocketManager.send(connection, interpolate(body.message, scope.values)));
      }
      if (req.method === 'GET' && websocketParts[2] === 'messages') return sendJson(res, 200, websocketManager.drain(connection));
      if (req.method === 'DELETE' && websocketParts[2] === 'disconnect') {
        websocketManager.disconnect(connection);
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

async function connectMqtt({ req, res, store, state, workspaceId, mqttConnections }) {
  const body = await readJson(req);
  const scope = protocolVariableScope(body, state, store, workspaceId);
  if (scope.error) return sendJson(res, scope.status, { error: scope.error });
  try {
    const { collectionId: _collectionId, environmentId: _environmentId, ...mqttInput } = interpolateDeep(body, scope.values);
    const result = await mqttRuntime.connect(mqttInput, mqttConnections);
    const connection = mqttConnections.get(result.id);
    if (connection) connection.variableScope = { collectionId: scope.collectionId, environmentId: scope.environmentId };
    return sendJson(res, 200, result);
  }
  catch (error) { return sendJson(res, 400, { error: error.message }); }
}

async function handleMqtt({ req, res, route, store, state, workspaceId, mqttConnections }) {
  if (req.method === 'POST' && route === '/mqtt/connect') {
    return connectMqtt({ req, res, store, state, workspaceId, mqttConnections });
  }
  const mqttParts = route.split('/').filter(Boolean);
  if (mqttParts[0] === 'mqtt' && mqttParts[1] && mqttParts[1] !== 'connect') {
    const connection = mqttConnections.get(mqttParts[1]);
    if (!connection) return sendJson(res, 404, { error: 'MQTT connection not found.' });
    try {
      if (req.method === 'POST' && mqttParts[2] === 'subscribe') {
        const body = await readJson(req);
        const scope = protocolVariableScope(connection.variableScope || {}, state, store, workspaceId);
        if (scope.error) return sendJson(res, scope.status, { error: scope.error });
        return sendJson(res, 200, { grants: await mqttRuntime.subscribe(connection, interpolate(body.topic, scope.values), body.qos) });
      }
      if (req.method === 'POST' && mqttParts[2] === 'publish') {
        const body = await readJson(req);
        const scope = protocolVariableScope(connection.variableScope || {}, state, store, workspaceId);
        if (scope.error) return sendJson(res, scope.status, { error: scope.error });
        return sendJson(res, 200, await mqttRuntime.publish(connection, interpolate(body.topic, scope.values), interpolate(body.payload, scope.values), body));
      }
      if (req.method === 'GET' && mqttParts[2] === 'messages') {
        const messages = connection.messages.splice(0, connection.messages.length);
        return sendJson(res, 200, { messages, error: connection.error });
      }
      if (req.method === 'DELETE' && mqttParts[2] === 'disconnect') {
        mqttRuntime.disconnect(connection); mqttConnections.delete(connection.id);
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

module.exports = { handleOAuth, handleGrpc, handleWebSocket, handleMqtt, trimWorkspaceHistory };
