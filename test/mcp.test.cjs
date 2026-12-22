const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { McpManager, plainObject } = require('../backend/mcp.cjs');
const { startHttpServer } = require('./helpers.cjs');

const fixture = path.join(__dirname, 'fixtures', 'mcp-stdio-server.cjs');

test('McpManager connects stdio, discovers server capabilities, calls tools, reads resources and gets prompts', async (t) => {
  const manager = new McpManager(); t.after(() => manager.close());
  const result = await manager.connect({ id: 'stdio', transport: 'stdio', command: process.execPath, args: [fixture] });
  assert.equal(result.connected, true);
  assert.equal(result.serverInfo.name, 'test-mcp');
  assert.equal(result.tools.tools[0].name, 'echo');
  assert.equal(result.resources.resources[0].uri, 'fixture://hello');
  assert.equal(result.templates.resourceTemplates[0].uriTemplate, 'fixture://items/{id}');
  assert.equal(result.prompts.prompts[0].name, 'greet');
  assert.equal((await manager.callTool('stdio', 'echo', { text: 'unit' })).content[0].text, 'echo:unit');
  assert.equal((await manager.readResource('stdio', 'fixture://hello')).contents[0].text, 'fixture resource body');
  assert.equal((await manager.getPrompt('stdio', 'greet', { who: 'Ada' })).messages[0].content.text, 'Hello Ada');
  await assert.rejects(manager.callTool('stdio', 'large', {}), /2 MB display limit/);
  await manager.disconnect('stdio');
  await assert.rejects(manager.catalog('stdio'), /not connected/);
  await manager.disconnect('missing');
});

test('McpManager connects over Streamable HTTP with configured headers and closes the session', async (t) => {
  const seen = [];
  const remote = await startHttpServer((req, res) => {
    if (req.method === 'GET') { res.writeHead(405); return res.end(); }
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString()); seen.push({ method: message.method, auth: req.headers.authorization });
      if (message.method.startsWith('notifications/')) { res.writeHead(202); return res.end(); }
      let result;
      if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } };
      else if (message.method === 'tools/list') result = { tools: [{ name: 'hello', inputSchema: { type: 'object', properties: {} } }] };
      else if (message.method === 'tools/call') result = { content: [{ type: 'text', text: 'http result' }], isError: false };
      else if (message.method === 'ping') result = {};
      else result = {};
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  t.after(() => remote.close());
  const manager = new McpManager(); t.after(() => manager.close());
  const result = await manager.connect({ id: 'http', transport: 'http', url: `${remote.origin}/mcp`, headers: { Authorization: 'Bearer local-test' } });
  assert.equal(result.serverInfo.name, 'http-fixture');
  assert.equal(result.tools.tools[0].name, 'hello');
  assert.equal((await manager.callTool('http', 'hello', {})).content[0].text, 'http result');
  assert.ok(seen.some((item) => item.method === 'initialize' && item.auth === 'Bearer local-test'));
  await manager.disconnect('http');
});

test('MCP validation rejects unsupported transports and returns errors from an unavailable SSE server', async (t) => {
  const manager = new McpManager(); t.after(() => manager.close());
  await assert.rejects(manager.connect({ id: 'bad', transport: 'other' }), /transport must be/);
  const unavailable = await startHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  t.after(() => unavailable.close());
  await assert.rejects(manager.connect({ id: 'sse', transport: 'sse', url: `${unavailable.origin}/events` }));
  assert.deepEqual(plainObject(null, 'object'), {});
  assert.throws(() => plainObject([], 'object'), /JSON object/);
});
