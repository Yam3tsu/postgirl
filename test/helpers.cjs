const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createBackend } = require('../backend/server.cjs');

async function makeTempDir(prefix = 'postgirl-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function withBackend(t, prefix) {
  const directory = await makeTempDir(prefix);
  const backend = await createBackend({ dataPath: path.join(directory, 'local-store.json') });
  t.after(async () => {
    await backend.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { backend, directory };
}

async function api(origin, route, options = {}) {
  const response = await fetch(new URL(route, origin), {
    method: options.method || (options.body === undefined ? 'GET' : 'POST'),
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), { status: response.status, body });
  return body;
}

async function startHttpServer(handler, host = '127.0.0.1') {
  const http = require('node:http');
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return {
    server,
    origin: `http://${host}:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 15, label = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

module.exports = { makeTempDir, withBackend, api, startHttpServer, waitFor };
