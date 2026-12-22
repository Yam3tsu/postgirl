const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');

const testSafeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'secret_service',
  encryptString: (text) => Buffer.from(`test-cookie-key:${text}`),
  decryptString: (bytes) => {
    const text = Buffer.from(bytes).toString();
    if (!text.startsWith('test-cookie-key:')) throw new Error('Invalid test cookie ciphertext');
    return text.slice('test-cookie-key:'.length);
  }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { safeStorage: testSafeStorage };
  return originalLoad.call(this, request, parent, isMain);
};
const { createBackend } = require('../backend/server.cjs');
Module._load = originalLoad;

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function call(origin, route, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(route, origin), {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status, data });
  return data;
}

test('cookie routes persist encrypted values and HTTP sends capture, reuse, bypass, and delete cookies', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-cookie-server-'));
  const storePath = path.join(directory, 'store.json');
  const observed = [];
  const remoteServer = http.createServer((request, response) => {
    observed.push({ path: request.url, cookie: request.headers.cookie || '' });
    if (request.url === '/issue') response.setHeader('set-cookie', 'session=server-secret; HttpOnly; Path=/');
    if (request.url === '/disabled') response.setHeader('set-cookie', 'ignored=disabled; Path=/');
    response.setHeader('content-type', 'text/plain');
    response.end(request.headers.cookie || '(no cookies)');
  });
  const remoteOrigin = await listen(remoteServer);
  let backend = await createBackend({ dataPath: storePath });
  t.after(async () => {
    await backend.close();
    await new Promise((resolve) => remoteServer.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  assert.deepEqual((await call(backend.origin, '/api/cookies')).cookies, []);
  await call(backend.origin, '/api/cookies', { method: 'POST', body: {
    url: `${remoteOrigin}/`, key: 'local', value: 'locally-set', path: '/', httpOnly: true
  } });
  const managed = await call(backend.origin, `/api/cookies?domain=${encodeURIComponent(new URL(remoteOrigin).hostname)}`);
  assert.deepEqual(managed.cookies.map((cookie) => [cookie.key, cookie.value]), [['local', 'locally-set']]);
  await call(backend.origin, '/api/cookies', { method: 'PUT', body: {
    previous: { domain: new URL(remoteOrigin).hostname, path: '/', key: 'local' },
    cookie: { url: `${remoteOrigin}/`, key: 'local', value: 'local-updated', path: '/', httpOnly: true }
  } });
  const persisted = await fs.readFile(storePath, 'utf8');
  assert.doesNotMatch(persisted, /locally-set/);
  assert.match(persisted, /encryptedValue/);

  const issue = await call(backend.origin, '/api/send', { method: 'POST', body: { url: `${remoteOrigin}/issue`, method: 'GET' } });
  assert.deepEqual(issue.cookies, ['session=server-secret; HttpOnly; Path=/']);
  const next = await call(backend.origin, '/api/send', { method: 'POST', body: { url: `${remoteOrigin}/next`, method: 'GET' } });
  assert.equal(next.body, 'local=local-updated; session=server-secret');
  const disabled = await call(backend.origin, '/api/send', { method: 'POST', body: { url: `${remoteOrigin}/disabled`, method: 'GET', disableCookies: true } });
  assert.equal(disabled.body, '(no cookies)');
  const afterDisabled = await call(backend.origin, '/api/send', { method: 'POST', body: { url: `${remoteOrigin}/after-disabled`, method: 'GET' } });
  assert.equal(afterDisabled.body, 'local=local-updated; session=server-secret');
  assert.deepEqual(observed.map((item) => item.cookie), [
    'local=local-updated',
    'local=local-updated; session=server-secret',
    '',
    'local=local-updated; session=server-secret'
  ]);

  await call(backend.origin, '/api/cookies/delete', { method: 'POST', body: { domain: new URL(remoteOrigin).hostname, path: '/', key: 'local' } });
  assert.deepEqual((await call(backend.origin, '/api/cookies')).cookies.map((cookie) => cookie.key), ['session']);

  await backend.close();
  backend = await createBackend({ dataPath: storePath });
  assert.equal((await call(backend.origin, '/api/cookies')).cookies[0].value, 'server-secret');
});
