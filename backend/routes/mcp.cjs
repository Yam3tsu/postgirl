const { id, now } = require('../store.cjs');
const { plainObject } = require('../mcp.cjs');
const { readJson, sendJson } = require('../http.cjs');

function mcpIdentity(body, existing) {
  const transport = String(body.transport || existing?.transport || 'stdio');
  if (!['stdio', 'http', 'sse'].includes(transport)) throw new Error('Choose stdio, Streamable HTTP, or legacy SSE.');
  const name = String(body.name === undefined ? existing?.name || '' : body.name).trim();
  if (!name) throw new Error('MCP server name is required.');
  const sameTransport = existing?.transport === transport;
  return { sameTransport, transport, name };
}

function mcpSettings(body, sameTransport, existing) {
  const env = Object.hasOwn(body, 'env') ? plainObject(body.env, 'Environment') : sameTransport ? structuredClone(existing?.env || {}) : {};
  const headers = Object.hasOwn(body, 'headers') ? plainObject(body.headers, 'Headers') : sameTransport ? structuredClone(existing?.headers || {}) : {};
  for (const [key, value] of Object.entries(env)) if (typeof value !== 'string') throw new Error(`Environment value “${key}” must be a string.`);
  for (const [key, value] of Object.entries(headers)) if (typeof value !== 'string') throw new Error(`Header “${key}” must be a string.`);
  return { env, headers };
}

function mcpArguments(transport, body, sameTransport, existing) {
  let args = [];
  if (transport === 'stdio') {
    if (Object.hasOwn(body, 'args') && !Array.isArray(body.args)) throw new Error('Arguments must be a JSON array of strings.');
    args = Object.hasOwn(body, 'args') ? body.args.map(String) : sameTransport ? structuredClone(existing?.args || []) : [];
  }
  return args;
}

function validateEndpoint(transport, server) {
  if (transport === 'stdio' && !server.command) throw new Error('Command is required for stdio.');
  if (transport !== 'stdio') {
    let endpoint;
    try { endpoint = new URL(server.url); } catch { throw new Error('Enter a valid MCP URL.'); }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('MCP URL must use HTTP or HTTPS and must not contain credentials.');
    server.url = endpoint.toString();
  }
}

function mcpField(value, previous) {
  return String(value === undefined ? previous || '' : value).trim();
}

function normalizeMcpServer(body, existing = null) {
  const { sameTransport, transport, name } = mcpIdentity(body, existing);
  const { env, headers } = mcpSettings(body, sameTransport, existing);
  const args = mcpArguments(transport, body, sameTransport, existing);
  const server = {
    ...(existing || {}), id: existing?.id || id(), name, transport,
    createdAt: existing?.createdAt || now(), updatedAt: now(),
    command: transport === 'stdio' ? mcpField(body.command, existing?.command) : undefined,
    args,
    cwd: transport === 'stdio' ? mcpField(body.cwd, existing?.cwd) : '',
    url: transport !== 'stdio' ? mcpField(body.url, sameTransport && existing?.url) : '',
    env: transport === 'stdio' ? env : {},
    headers: transport !== 'stdio' ? headers : {}
  };
  validateEndpoint(transport, server);
  return server;
}

async function callMcpResource(req, mcpRoute, res, mcpManager, server) {
  if (req.method === 'POST' && mcpRoute[2] === 'tools' && mcpRoute[3] === 'call') {
    const body = await readJson(req);
    return sendJson(res, 200, await mcpManager.callTool(server.id, body.name, body.arguments || {}));
  }
  if (req.method === 'POST' && mcpRoute[2] === 'resources' && mcpRoute[3] === 'read') {
    const body = await readJson(req);
    return sendJson(res, 200, await mcpManager.readResource(server.id, body.uri));
  }
  if (req.method === 'POST' && mcpRoute[2] === 'prompts' && mcpRoute[3] === 'get') {
    const body = await readJson(req);
    return sendJson(res, 200, await mcpManager.getPrompt(server.id, body.name, body.arguments || {}));
  }
}

async function handleMcpOperation(route, state, res, req, mcpManager) {
  const mcpRoute = route.split('/').filter(Boolean);
  if (mcpRoute[0] === 'mcp' && mcpRoute[1] && mcpRoute[1] !== 'servers') {
    const server = state.mcpServers.find((item) => item.id === mcpRoute[1]);
    if (!server) return sendJson(res, 404, { error: 'MCP server not found.' });
    try {
      if (req.method === 'POST' && mcpRoute[2] === 'connect') return sendJson(res, 200, await mcpManager.connect(server));
      if (req.method === 'POST' && mcpRoute[2] === 'disconnect') {
        await mcpManager.disconnect(server.id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && mcpRoute[2] === 'catalog') return sendJson(res, 200, await mcpManager.catalog(server.id));
      return await callMcpResource(req, mcpRoute, res, mcpManager, server);
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

async function handleMcp({ req, res, route, store, state, mcpManager }) {
  if (req.method === 'POST' && route === '/mcp/servers') {
    try {
      const body = await readJson(req);
      const server = normalizeMcpServer(body);
      await store.append(state.mcpServers, server);
      return sendJson(res, 201, { id: server.id, name: server.name, transport: server.transport });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'PUT' && route.startsWith('/mcp/servers/')) {
    const serverId = route.split('/')[3];
    const existing = state.mcpServers.find((server) => server.id === serverId);
    if (!existing) return sendJson(res, 404, { error: 'MCP server not found.' });
    try {
      const updated = normalizeMcpServer(await readJson(req), existing);
      await store.update(existing, updated);
      await mcpManager.disconnect(serverId).catch(() => {});
      return sendJson(res, 200, { id: updated.id, name: updated.name, transport: updated.transport });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'DELETE' && route.startsWith('/mcp/servers/')) {
    const serverId = route.split('/')[3];
    const exists = state.mcpServers.some((server) => server.id === serverId);
    if (!exists) return sendJson(res, 404, { error: 'MCP server not found.' });
    await store.update(state, { mcpServers: state.mcpServers.filter(server => server.id !== serverId) });
    await mcpManager.disconnect(serverId).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }
  return await handleMcpOperation(route, state, res, req, mcpManager);
}

module.exports = { handleMcp };
