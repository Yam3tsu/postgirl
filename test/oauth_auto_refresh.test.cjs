const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');

const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'test-keychain',
  encryptString: (value) => Buffer.from(`auto-refresh-test:${value}`),
  decryptString: (value) => {
    const text = Buffer.from(value).toString();
    if (!text.startsWith('auto-refresh-test:')) throw new Error('Invalid test ciphertext');
    return text.slice('auto-refresh-test:'.length);
  }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { safeStorage };
  return originalLoad.call(this, request, parent, isMain);
};
const { createBackend } = require('../backend/server.cjs');
Module._load = originalLoad;

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function api(origin, route, body, method) {
  const response = await fetch(new URL(route, origin), {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}

function setValue(auth, key, value) {
  const entry = auth.values.find((item) => item.key === key);
  if (entry) entry.value = String(value);
  else auth.values.push({ key, value: String(value) });
}

test('OAuth Authorization Code refreshes automatically, coalesces parallel sends, and persists rotated secrets', async (t) => {
  let refreshCalls = 0;
  const seenRefreshTokens = [];
  const apiAuthorizations = [];
  const tokenServer = await listen((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      assert.equal(form.get('client_secret'), 'private-client-secret');
      assert.equal(form.get('grant_type'), 'refresh_token');
      seenRefreshTokens.push(form.get('refresh_token'));
      refreshCalls++;
      if (refreshCalls > 1) await new Promise((resolve) => setTimeout(resolve, 60));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `access-${refreshCalls + 1}`, refresh_token: `refresh-${refreshCalls + 1}`, token_type: 'Bearer', expires_in: 3600 }));
    });
  });
  const apiServer = await listen((req, res) => {
    apiAuthorizations.push(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-oauth-auto-refresh-'));
  const backend = await createBackend({ dataPath: path.join(directory, 'local-store.json') });
  t.after(async () => {
    await backend.close(); await tokenServer.close(); await apiServer.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const collection = await api(backend.origin, '/api/collections', { name: 'OAuth local' });
  const request = await api(backend.origin, '/api/requests', { collectionId: collection.id, request: {
    name: 'protected resource', method: 'GET', url: apiServer.origin,
    auth: { type: 'oauth2code', values: [
      { key: 'tokenUrl', value: `${tokenServer.origin}/token` }, { key: 'clientId', value: 'local-client' },
      { key: 'clientSecret', value: 'private-client-secret' }, { key: 'clientAuth', value: 'body' },
      { key: 'accessToken', value: 'expired-access' }, { key: 'refreshToken', value: 'refresh-1' },
      { key: 'tokenType', value: 'Bearer' }, { key: 'expiresAt', value: String(Date.now() - 1000) }
    ] }
  } });

  const first = await api(backend.origin, '/api/send', request);
  assert.equal(first.code, 200);
  assert.equal(apiAuthorizations.at(-1), 'Bearer access-2');
  assert.deepEqual(first.oauthTokens, { accessToken: 'access-2', refreshToken: 'refresh-2', tokenType: 'Bearer', expiresAt: Number(first.oauthTokens.expiresAt) });
  assert.deepEqual(seenRefreshTokens, ['refresh-1']);

  let state = await api(backend.origin, '/api/state');
  let saved = state.collections[0].items[0];
  assert.equal(saved.auth.values.find((item) => item.key === 'refreshToken').value, 'refresh-2');
  const unknownExpiry = structuredClone(saved);
  setValue(unknownExpiry.auth, 'expiresAt', '');
  await api(backend.origin, '/api/send', unknownExpiry);
  assert.equal(refreshCalls, 1, 'an absent expiry must not be interpreted as an expired token');
  const parallelRequest = structuredClone(saved);
  setValue(parallelRequest.auth, 'expiresAt', Date.now() - 1);
  const [parallelA, parallelB] = await Promise.all([
    api(backend.origin, '/api/send', parallelRequest), api(backend.origin, '/api/send', structuredClone(parallelRequest))
  ]);
  assert.equal(parallelA.oauthTokens.accessToken, 'access-3');
  assert.equal(parallelB.oauthTokens.accessToken, 'access-3');
  assert.equal(refreshCalls, 2, 'two overlapping sends must make one refresh exchange');
  assert.deepEqual(seenRefreshTokens, ['refresh-1', 'refresh-2']);
  assert.deepEqual(apiAuthorizations.slice(-2), ['Bearer access-3', 'Bearer access-3']);

  state = await api(backend.origin, '/api/state'); saved = state.collections[0].items[0];
  assert.equal(saved.auth.values.find((item) => item.key === 'refreshToken').value, 'refresh-3');
  const flow = await api(backend.origin, '/api/flows', { name: 'OAuth Flow' });
  await api(backend.origin, `/api/flows/${flow.id}`, { steps: [{ collectionId: collection.id, requestId: request.id }] }, 'PUT');
  setValue(saved.auth, 'expiresAt', Date.now() - 1);
  await api(backend.origin, '/api/requests', { collectionId: collection.id, request: saved });
  const run = await api(backend.origin, '/api/run', { collectionId: collection.id });
  assert.equal(run.results[0].code, 200);
  assert.equal(refreshCalls, 3);

  state = await api(backend.origin, '/api/state'); saved = state.collections[0].items[0];
  setValue(saved.auth, 'expiresAt', Date.now() - 1);
  await api(backend.origin, '/api/requests', { collectionId: collection.id, request: saved });
  const flowRun = await api(backend.origin, `/api/flows/${flow.id}/run`, {});
  assert.equal(flowRun.results[0].code, 200);
  assert.equal(refreshCalls, 4);

  const disk = await fs.readFile(path.join(directory, 'local-store.json'), 'utf8');
  for (const secret of ['private-client-secret', 'access-2', 'refresh-2', 'access-3', 'refresh-3', 'access-5', 'refresh-5']) {
    assert.equal(disk.includes(secret), false, `saved token ${secret} must be encrypted at rest`);
  }
});
