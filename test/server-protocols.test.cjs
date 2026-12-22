const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const grpc = require('@grpc/grpc-js');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const protoLoader = require('@grpc/proto-loader');
const test = require('node:test');
const { Aedes } = require('aedes');
const { api, startHttpServer, withBackend } = require('./helpers.cjs');

test('backend exposes local MCP configuration and tool routes without returning credential maps', async (t) => {
  const { backend } = await withBackend(t);
  const fixture = path.join(__dirname, 'fixtures', 'mcp-stdio-server.cjs');
  const server = await api(backend.origin, '/api/mcp/servers', { body: { name: 'Fixture', transport: 'stdio', command: process.execPath, args: [fixture], env: {}, headers: {} } });
  let state = await api(backend.origin, '/api/state');
  assert.equal(state.mcpServers[0].name, 'Fixture');
  assert.equal(Object.hasOwn(state.mcpServers[0], 'env'), false);
  assert.equal(Object.hasOwn(state.mcpServers[0], 'headers'), false);
  const edited = await api(backend.origin, `/api/mcp/servers/${server.id}`, { method: 'PUT', body: { name: 'Fixture Edited' } });
  assert.equal(edited.id, server.id);
  state = await api(backend.origin, '/api/state');
  assert.equal(state.mcpServers[0].name, 'Fixture Edited');
  assert.equal(state.mcpServers[0].hasEnvironment, false);
  await assert.rejects(api(backend.origin, '/api/mcp/servers/missing', { method: 'PUT', body: { name: 'Missing' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, `/api/mcp/servers/${server.id}`, { method: 'PUT', body: { transport: 'http', url: 'file:///tmp/bad' } }), (error) => error.status === 400);
  const connected = await api(backend.origin, `/api/mcp/${server.id}/connect`, { body: {} });
  assert.equal(connected.tools.tools[0].name, 'echo');
  const called = await api(backend.origin, `/api/mcp/${server.id}/tools/call`, { body: { name: 'echo', arguments: { text: 'route' } } });
  assert.equal(called.content[0].text, 'echo:route');
  const resource = await api(backend.origin, `/api/mcp/${server.id}/resources/read`, { body: { uri: 'fixture://hello' } });
  assert.equal(resource.contents[0].text, 'fixture resource body');
  const prompt = await api(backend.origin, `/api/mcp/${server.id}/prompts/get`, { body: { name: 'greet', arguments: { who: 'UI' } } });
  assert.equal(prompt.messages[0].content.text, 'Hello UI');
  await api(backend.origin, `/api/mcp/servers/${server.id}`, { method: 'PUT', body: { name: 'Fixture Updated' } });
  await assert.rejects(api(backend.origin, `/api/mcp/${server.id}/catalog`), (error) => error.status === 400);
  await api(backend.origin, `/api/mcp/${server.id}/connect`, { body: {} });
  await api(backend.origin, `/api/mcp/${server.id}/disconnect`, { body: {} });
  await api(backend.origin, `/api/mcp/servers/${server.id}`, { method: 'DELETE' });
  state = await api(backend.origin, '/api/state'); assert.equal(state.mcpServers.length, 0);
  await assert.rejects(api(backend.origin, '/api/mcp/servers', { body: { name: 'Bad', transport: 'http', url: 'file:///tmp/a' } }), (error) => error.status === 400);
});

test('backend gRPC route invokes a local unary service and records protocol history', async (t) => {
  const { backend } = await withBackend(t);
  const proto = `syntax = "proto3"; package routefixture; service Greeter { rpc SayHello (HelloRequest) returns (HelloReply); rpc Chat (stream HelloRequest) returns (stream HelloReply); } message HelloRequest { string name = 1; } message HelloReply { string message = 1; }`;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-grpc-route-test-'));
  const protoPath = path.join(directory, 'routefixture.proto');
  await fs.writeFile(protoPath, proto);
  const server = new grpc.Server();
  const definition = protoLoader.loadSync(protoPath, { keepCase: true, defaults: true });
  const Greeter = grpc.loadPackageDefinition(definition).routefixture.Greeter;
  server.addService(Greeter.service, {
    sayHello(call, callback) { callback(null, { message: `Hello ${call.request.name}` }); },
    chat(call) { call.on('data', (request) => call.write({ message: `Hello ${request.name}` })); call.on('end', () => call.end()); }
  });
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, value) => error ? reject(error) : resolve(value)));
  t.after(async () => {
    await new Promise((resolve) => server.tryShutdown(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'gRPC variable scope' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'gRPC overrides' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [
    { key: 'grpcTarget', value: `127.0.0.1:${port}` }, { key: 'grpcName', value: 'Collection' }
  ] } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: environment.name, values: [{ key: 'grpcName', value: 'Environment' }] } });
  const result = await api(backend.origin, '/api/grpc', { body: {
    collectionId: collection.id, environmentId: environment.id,
    grpc: { target: '{{grpcTarget}}', proto, service: 'routefixture.Greeter', method: 'SayHello', message: { name: '{{grpcName}}' }, tls: false }
  } });
  assert.deepEqual(result.response, { message: 'Hello Environment' });
  const streamed = await api(backend.origin, '/api/grpc', { body: {
    collectionId: collection.id, environmentId: environment.id,
    grpc: { target: '{{grpcTarget}}', proto, service: 'routefixture.Greeter', method: 'Chat', messages: [{ name: '{{grpcName}}' }, { name: 'Second' }], tls: false }
  } });
  assert.equal(streamed.streamMode, 'bidirectional');
  assert.deepEqual(streamed.responses, [{ message: 'Hello Environment' }, { message: 'Hello Second' }]);
  await assert.rejects(api(backend.origin, '/api/grpc', { body: { collectionId: 'missing', target: 'localhost:1' } }), (error) => error.status === 404);
  const state = await api(backend.origin, '/api/state');
  const streamedHistory = state.history.find((item) => item.method === 'gRPC' && item.request.grpc.method === 'Chat');
  assert.equal(streamedHistory.request.collectionId, collection.id);
  assert.equal(streamedHistory.request.grpc.target, `127.0.0.1:${port}`);
  assert.equal(streamedHistory.request.grpc.messages[0].name, 'Environment');
  await assert.rejects(api(backend.origin, '/api/grpc', { body: {} }), (error) => error.status === 400);
});

test('backend MQTT routes connect, publish, drain messages and disconnect using a local fixture broker', async (t) => {
  const { backend } = await withBackend(t);
  const broker = await Aedes.createBroker();
  const tcpServer = net.createServer(broker.handle);
  await new Promise((resolve, reject) => { tcpServer.once('error', reject); tcpServer.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    await new Promise((resolve) => broker.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
  });
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'MQTT variable scope' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'MQTT overrides' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [
    { key: 'mqttBroker', value: `mqtt://127.0.0.1:${tcpServer.address().port}` }, { key: 'mqttTopic', value: 'route/echo' }, { key: 'mqttPayload', value: 'collection-value' }
  ] } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: environment.name, values: [{ key: 'mqttPayload', value: 'from-environment' }] } });
  const connected = await api(backend.origin, '/api/mqtt/connect', { body: { collectionId: collection.id, environmentId: environment.id, broker: '{{mqttBroker}}', clientId: 'backend-route-test' } });
  await api(backend.origin, `/api/mqtt/${connected.id}/subscribe`, { body: { topic: '{{mqttTopic}}', qos: 1 } });
  await api(backend.origin, `/api/mqtt/${connected.id}/publish`, { body: { topic: '{{mqttTopic}}', payload: '{{mqttPayload}}', qos: 1 } });
  let drained = { messages: [] };
  for (let attempt = 0; attempt < 100 && drained.messages.length === 0; attempt++) {
    drained = await api(backend.origin, `/api/mqtt/${connected.id}/messages`);
    if (!drained.messages.length) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(drained.messages[0]?.topic, 'route/echo');
  assert.equal(drained.messages[0]?.payload, 'from-environment');
  assert.deepEqual((await api(backend.origin, `/api/mqtt/${connected.id}/messages`)).messages, []);
  await api(backend.origin, `/api/mqtt/${connected.id}/disconnect`, { method: 'DELETE' });
  await assert.rejects(api(backend.origin, `/api/mqtt/${connected.id}/messages`), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/mqtt/connect', { body: { broker: 'http://127.0.0.1' } }), (error) => error.status === 400);
});

test('backend exposes the local OAuth PKCE browser flow and token session status', async (t) => {
  const { backend } = await withBackend(t);
  let tokenForm;
  const provider = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      tokenForm = new URLSearchParams(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"access_token":"route-pkce-token","expires_in":60}');
    });
  });
  t.after(() => provider.close());
  const started = await api(backend.origin, '/api/oauth/authorize', { body: {
    authorizeUrl: `${provider.origin}/authorize`, tokenUrl: `${provider.origin}/token`, clientId: 'local-client', clientAuth: 'body'
  } });
  const authUrl = new URL(started.authorizeUrl);
  const callbackUrl = new URL(started.redirectUri); callbackUrl.searchParams.set('code', 'route-code'); callbackUrl.searchParams.set('state', authUrl.searchParams.get('state'));
  const callback = await fetch(callbackUrl);
  assert.equal(callback.status, 200);
  const status = await api(backend.origin, `/api/oauth/sessions/${started.id}`);
  assert.equal(status.status, 'complete'); assert.equal(status.result.accessToken, 'route-pkce-token');
  assert.equal(tokenForm.get('grant_type'), 'authorization_code'); assert.equal(tokenForm.get('code'), 'route-code');
  await assert.rejects(api(backend.origin, '/api/oauth/authorize', { body: { authorizeUrl: 'file:///tmp/a', tokenUrl: 'https://token.test', clientId: 'x' } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/oauth/sessions/missing'), (error) => error.status === 404);
});

test('backend reuses a client-credentials token across concurrent performance requests in one Collection', async (t) => {
  const { backend } = await withBackend(t);
  let tokenRequests = 0;
  const provider = await startHttpServer(async (_req, res) => {
    tokenRequests++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `backend-access-${tokenRequests}`, expires_in: 3600 }));
  });
  const received = [];
  const apiServer = await startHttpServer((req, res) => {
    received.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => Promise.all([provider.close(), apiServer.close()]));
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'OAuth token reuse' } });
  const auth = { type: 'oauth2', values: [
    { key: 'tokenUrl', value: `${provider.origin}/token` }, { key: 'clientId', value: 'shared-client' },
    { key: 'clientSecret', value: 'shared-secret' }, { key: 'scope', value: 'inventory.read' }
  ] };
  const report = await api(backend.origin, '/api/performance', { body: {
    request: { collectionId: collection.id, method: 'GET', url: `${apiServer.origin}/load`, auth },
    durationMs: 1000, concurrency: 2
  } });
  assert.ok(report.completed > 1);
  assert.equal(received.length, report.completed);
  assert.equal(new Set(received).size, 1);
  assert.equal(received[0], 'Bearer backend-access-1');
  assert.equal(tokenRequests, 1);
});
