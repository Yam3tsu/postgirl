const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { createWebSocketManager, normalizeHeaders, applyAuth, MAX_SEND_BYTES } = require('../backend/websocket.cjs');
const { startHttpServer, waitFor } = require('./helpers.cjs');

test('WebSocket custom headers and auth schemes are interpolated and validated', () => {
  assert.deepEqual(normalizeHeaders({ 'x-test': 'ok', Cookie: 'a=b' }), { 'x-test': 'ok', Cookie: 'a=b' });
  assert.throws(() => normalizeHeaders({ 'bad\nheader': 'x' }), /header names/);
  assert.throws(() => normalizeHeaders({ 'bad header': 'x' }), /header names/);
  assert.throws(() => normalizeHeaders({ 'x-test': 'bad\r\nvalue' }), /invalid newline/);
  assert.throws(() => normalizeHeaders(Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`x-${index}`, 'v']))), /at most 100/);

  const variables = { user: 'alice', pass: 'wonderland', apiKey: 'k-123', apiValue: 'v-456' };
  const bearerHeaders = {};
  applyAuth('ws://example.test/socket', bearerHeaders, { type: 'bearer', values: [{ key: 'token', value: '{{apiKey}}' }] }, variables);
  assert.equal(bearerHeaders.authorization, 'Bearer k-123');
  const basicHeaders = {};
  applyAuth('ws://example.test/socket', basicHeaders, { type: 'basic', values: [{ key: 'username', value: '{{user}}' }, { key: 'password', value: '{{pass}}' }] }, variables);
  assert.equal(basicHeaders.authorization, `Basic ${Buffer.from('alice:wonderland').toString('base64')}`);
  const apiKeyHeaders = {};
  applyAuth('ws://example.test/socket', apiKeyHeaders, { type: 'apikey', values: [{ key: 'key', value: 'X-Client-Key' }, { key: 'value', value: '{{apiKey}}' }] }, variables);
  assert.equal(apiKeyHeaders['X-Client-Key'], 'k-123');
  const queryUrl = applyAuth('wss://example.test/socket?existing=1', {}, { type: 'apikey', values: [{ key: 'key', value: 'key' }, { key: 'value', value: '{{apiValue}}' }, { key: 'addTo', value: 'query' }] }, variables);
  assert.equal(new URL(queryUrl).searchParams.get('key'), 'v-456');
});

test('WebSocket manager connects locally, sends/receives bounded messages, and cleans up', async (t) => {
  const manager = createWebSocketManager();
  assert.equal(manager.disconnect(null), false);
  let terminatedWhileConnecting = false;
  const connecting = { id: 'connecting', client: { readyState: 0, terminate() { terminatedWhileConnecting = true; } } };
  assert.equal(manager.disconnect(connecting), true);
  assert.equal(terminatedWhileConnecting, true);
  const remote = await startHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const rejectRemote = await startHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const server = new WebSocketServer({ server: remote.server });
  let handshakeHeader;
  server.on('connection', (socket, request) => {
    handshakeHeader = request.headers['x-client-marker'];
    socket.on('message', (message) => socket.send(`echo:${message}`));
  });
  t.after(() => { manager.closeAll(); return new Promise((resolve) => server.close(resolve)); });
  t.after(() => remote.close());
  t.after(() => rejectRemote.close());

  await assert.rejects(manager.connect({ url: 'http://127.0.0.1' }), /ws:\/\/ or wss:\/\//);
  await assert.rejects(manager.connect({ url: `ws://${new URL(rejectRemote.origin).host}/no-upgrade` }), /Unexpected server response: 404/);
  const connected = await manager.connect({ url: `ws://${new URL(remote.origin).host}/socket`, headers: { 'x-client-marker': 'fixture' } });
  const connection = manager.get(connected.id);
  assert.equal(connection.status, 'open');
  assert.equal(handshakeHeader, 'fixture');
  await manager.send(connection, 'hello');
  await waitFor(() => connection.messages.length === 1, { label: 'WebSocket echo frame' });
  assert.equal(manager.drain(connection).messages[0].data, 'echo:hello');
  await assert.rejects(manager.send(connection, 'x'.repeat(MAX_SEND_BYTES + 1)), /limited to 1 MiB/);

  for (let index = 0; index < 205; index++) server.clients.values().next().value.send(`frame-${index}`);
  await waitFor(() => connection.messages.length === 200, { label: 'bounded WebSocket queue' });
  assert.equal(manager.drain(connection).messages.length, 200);
  assert.equal(manager.disconnect(connection), true);
  assert.equal(manager.get(connected.id), null);
  const finalConnection = await manager.connect({ url: `ws://${new URL(remote.origin).host}/socket` });
  manager.closeAll();
  assert.equal(manager.get(finalConnection.id), null);
});
