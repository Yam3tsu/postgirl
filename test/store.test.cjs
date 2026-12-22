const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const { makeTempDir } = require('./helpers.cjs');
const { createCookieJar, serializeCookieJar } = require('../backend/cookie-jar.cjs');

const storeModulePath = require.resolve('../backend/store.cjs');

function loadStore(safeStorage) {
  const originalLoad = Module._load;
  delete require.cache[storeModulePath];
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { safeStorage };
    return originalLoad.call(this, request, parent, isMain);
  };
  try { return require(storeModulePath); }
  finally { Module._load = originalLoad; }
}

function testStorage(backend = 'secret_service') {
  return {
    isEncryptionAvailable: () => backend !== 'unavailable',
    getSelectedStorageBackend: () => backend,
    encryptString: (text) => Buffer.from(`test-key:${text}`),
    decryptString: (bytes) => {
      const text = Buffer.from(bytes).toString();
      if (!text.startsWith('test-key:')) throw new Error('Invalid test ciphertext');
      return text.slice('test-key:'.length);
    }
  };
}

async function checkStoredSecrets(file) {
  const raw = await fs.readFile(file, 'utf8');
  for (const secret of ['global-secret', 'env-secret', 'collection-secret', 'sensitive-name-secret', 'named-cookie-secret', 'source-collection-secret', 'oauth-client-secret', 'pkce-access-secret', 'nested-auth-secret', 'edgegrid-access-secret', 'edgegrid-client-secret', 'edgegrid-shared-secret', 'oauth1-consumer-secret', 'oauth1-token-secret', 'oauth1-private-key', 'hawk-shared-secret', 'jwt-hmac-secret', 'jwt-private-key', 'mqtt-secret', 'grpc-secret', 'history-secret', 'mcp-env-secret', 'mcp-header-secret', 'Bearer header-secret', 'api-header-secret', 'client-key-secret', 'manual-cookie-secret', 'source-cookie-secret', 'mock-cookie-secret', 'history-header-secret', 'Bearer mock-match-secret', 'source-info-secret', 'source-auth-secret', 'root-source-auth', 'client-certificate-material', 'client-private-key-material', 'client-key-passphrase', 'cookie-jar-secret']) {
    const offset = raw.indexOf(secret);
    assert.equal(offset, -1, `${secret} must not be stored in plaintext; found: ${offset < 0 ? '' : raw.slice(Math.max(0, offset - 50), offset + secret.length + 50)}`);
  }
  assert.ok(JSON.parse(raw).mcpServers[0].envEncrypted);
  assert.ok(JSON.parse(raw).mcpServers[0].headersEncrypted);
  assert.ok(JSON.parse(raw).apiSpecs[0].sourceEncrypted);
  assert.ok(JSON.parse(raw).cookieJar.cookies[0].encryptedValue);
  assert.ok(JSON.parse(raw).globals[0].values[0].encryptedValue);
  assert.equal(raw.includes('securitySchemes'), false);
  assert.ok(JSON.parse(raw).collections[0].importSourceEncrypted);
  assert.ok(JSON.parse(raw).collections[0].variables[0].encryptedValue);
  assert.ok(JSON.parse(raw).collections[0].variables[1].encryptedValue);
  assert.ok(JSON.parse(raw).collections[0].variables[2].encryptedValue);
  assert.ok(JSON.parse(raw).collections[0].items[0].importSourceEncrypted);
  assert.ok(JSON.parse(raw).collections[0].items[1].auth.values[0].encryptedValue);
  assert.ok(JSON.parse(raw).collections[0].items[1].auth.values[1].encryptedValue);
  assert.ok(JSON.parse(raw).collections[0].items[1].auth.values[2].encryptedValue);
  for (const item of JSON.parse(raw).collections[0].items.slice(3)) {
    for (const authValue of item.auth.values) {
      if (authValue.key === 'authId') continue;
      assert.ok(authValue.encryptedValue);
    }
  }
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.readdir(path.dirname(file))).some((name) => name.endsWith('.tmp')), false);
}

async function checkRestoredValues(Store, file, apiSpecSource) {
  const loaded = await new Store(file).load();
  assert.equal(loaded.environments[1].values[0].value, 'env-secret');
  assert.equal(loaded.globals[0].values[0].value, 'global-secret');
  assert.equal(loaded.collections[0].items[0].auth.values[0].value, 'oauth-client-secret');
  assert.equal(loaded.collections[0].items[0].auth.values[1].value, 'pkce-access-secret');
  assert.equal(loaded.collections[0].items[1].auth.values[0].value, 'client-certificate-material');
  assert.equal(loaded.collections[0].items[1].auth.values[1].value, 'client-private-key-material');
  assert.equal(loaded.collections[0].items[1].auth.values[2].value, 'client-key-passphrase');
  assert.equal(loaded.collections[0].items[1].auth.values[3].value, 'public-ca-certificate');
  assert.equal(loaded.collections[0].items[0].headers.Authorization, 'Bearer header-secret');
  assert.equal(loaded.collections[0].items[0].headers['X-API-Key'], 'api-header-secret');
  assert.equal(loaded.collections[0].items[0].headers['X-Client-Key'], 'client-key-secret');
  assert.equal(loaded.collections[0].items[0].headers.Cookie, 'manual-cookie-secret');
  assert.equal(loaded.collections[0].items[0].mock.match.headers.Authorization, 'Bearer mock-match-secret');
  assert.equal(loaded.collections[0].items[0].mock.match.headers.Cookie, 'mock-cookie-secret');
  assert.equal(loaded.collections[0].importSource.info.clientSecret, 'source-info-secret');
  assert.equal(loaded.collections[0].importSource.collection.auth.bearer[0].value, 'root-source-auth');
  assert.equal(loaded.collections[0].variables[0].value, 'collection-secret');
  assert.equal(loaded.collections[0].variables[1].value, 'sensitive-name-secret');
  assert.equal(loaded.collections[0].variables[2].value, 'named-cookie-secret');
  assert.equal(loaded.collections[0].importSource.collection.variable[0].value, 'source-collection-secret');
  assert.equal(loaded.collections[0].items[0].importSource.request.auth.oauth2[0].value, 'source-auth-secret');
  assert.equal(loaded.collections[0].items[0].importSource.request.header[0].value, 'source-cookie-secret');
  assert.equal(loaded.collections[0].items[0].headers.Accept, 'application/json');
  assert.equal(loaded.collections[0].items[2].item[0].auth.values[0].value, 'nested-auth-secret');
  assert.deepEqual(loaded.collections[0].items.slice(3).map((item) => item.auth.values.map((entry) => entry.value)), [
    ['edgegrid-access-secret', 'edgegrid-client-secret', 'edgegrid-shared-secret'],
    ['oauth1-consumer-secret', 'oauth1-token-secret', 'oauth1-private-key'],
    ['public-hawk-id', 'hawk-shared-secret'],
    ['jwt-hmac-secret', 'jwt-private-key']
  ]);
  assert.equal(loaded.collections[0].items[0].mqtt.password, 'mqtt-secret');
  assert.equal(loaded.collections[0].items[0].grpc.metadata.token, 'grpc-secret');
  assert.equal(loaded.history[0].request.auth.values[0].value, 'history-secret');
  assert.equal(loaded.history[0].request.headers['X-Access-Token'], 'history-header-secret');
  assert.equal(loaded.mcpServers[0].headers.Authorization, 'mcp-header-secret');
  assert.equal(loaded.apiSpecs[0].source, apiSpecSource);
  assert.equal(loaded.cookieJar.cookies[0].value, 'cookie-jar-secret');
}

test('Store creates a schema-v2 file, atomically persists, and round-trips encrypted secrets', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'nested', 'store.json');
  const { Store, id, now } = loadStore(testStorage());
  const store = new Store(file);
  const state = await store.load();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.flows.length, 0);
  assert.equal(state.mcpServers.length, 0);
  assert.deepEqual(state.performanceRuns, []);
  assert.deepEqual(state.apiSpecs, []);
  assert.deepEqual(state.cookieJar.cookies, []);
  assert.equal(state.globals.length, 1);
  assert.match(id(), /^[0-9a-f-]{36}$/);
  assert.doesNotThrow(() => Date.parse(now()));

  const workspaceId = state.activeWorkspaceId;
  state.environments.push({ id: 'env', workspaceId, name: 'Secrets', values: [{ key: 'api', value: 'env-secret', secret: true }] });
  state.globals[0].values.push({ key: 'apiToken', value: 'global-secret', type: 'secret', secret: true });
  state.collections.push({ id: 'c', workspaceId, name: 'C', variables: [{ key: 'access', value: 'collection-secret', secret: true }, { key: 'apiToken', value: 'sensitive-name-secret' }, { key: 'cookie', value: 'named-cookie-secret' }], importSource: { info: { clientSecret: 'source-info-secret' }, collection: { auth: { type: 'bearer', bearer: [{ key: 'token', value: 'root-source-auth' }] }, variable: [{ key: 'custom', value: 'source-collection-secret', type: 'secret' }] } }, items: [
    { id: 'r', importSource: { request: { auth: { type: 'oauth2', oauth2: [{ key: 'clientSecret', value: 'source-auth-secret' }] }, header: [{ key: 'Cookie', value: 'source-cookie-secret' }] } }, auth: { type: 'oauth2code', values: [{ key: 'clientSecret', value: 'oauth-client-secret' }, { key: 'accessToken', value: 'pkce-access-secret' }] }, headers: { Authorization: 'Bearer header-secret', 'X-API-Key': 'api-header-secret', 'X-Client-Key': 'client-key-secret', Cookie: 'manual-cookie-secret', Accept: 'application/json' }, mock: { match: { headers: { Authorization: 'Bearer mock-match-secret', Cookie: 'mock-cookie-secret' } } }, mqtt: { username: 'mqtt-user', password: 'mqtt-secret' }, grpc: { metadata: { token: 'grpc-secret' } } },
    { id: 'mtls', auth: { type: 'mtls', values: [{ key: 'clientCertificate', value: 'client-certificate-material' }, { key: 'clientPrivateKey', value: 'client-private-key-material' }, { key: 'clientPassphrase', value: 'client-key-passphrase' }, { key: 'certificateAuthority', value: 'public-ca-certificate' }] } },
    { id: 'folder', item: [{ id: 'nested-r', auth: { type: 'basic', values: [{ key: 'password', value: 'nested-auth-secret' }] } }] },
    { id: 'edgegrid', auth: { type: 'edgegrid', values: [
      { key: 'accessToken', value: 'edgegrid-access-secret' }, { key: 'clientToken', value: 'edgegrid-client-secret' }, { key: 'clientSecret', value: 'edgegrid-shared-secret' }
    ] } },
    { id: 'oauth1', auth: { type: 'oauth1', values: [
      { key: 'consumerSecret', value: 'oauth1-consumer-secret' }, { key: 'tokenSecret', value: 'oauth1-token-secret' }, { key: 'privateKey', value: 'oauth1-private-key' }
    ] } },
    { id: 'hawk', auth: { type: 'hawk', values: [
      { key: 'authId', value: 'public-hawk-id' }, { key: 'authKey', value: 'hawk-shared-secret' }
    ] } },
    { id: 'jwt', auth: { type: 'jwt', values: [
      { key: 'secret', value: 'jwt-hmac-secret' }, { key: 'privateKey', value: 'jwt-private-key' }
    ] } }
  ] });
  state.history.push({ id: 'h', workspaceId, request: { headers: { 'X-Access-Token': 'history-header-secret' }, auth: { values: [{ key: 'password', value: 'history-secret' }] } } });
  state.mcpServers.push({ id: 'm', env: { TOKEN: 'mcp-env-secret' }, headers: { Authorization: 'mcp-header-secret' } });
  const apiSpecSource = '{"openapi":"3.0.3","components":{"securitySchemes":{"Key":{"type":"apiKey","name":"X-API-Key","in":"header"}}},"x-client-token":"api-spec-private-token"}';
  state.apiSpecs.push({ id: 'spec', workspaceId, name: 'Spec', source: apiSpecSource });
  const cookieJar = createCookieJar();
  cookieJar.setCookieSync('session=cookie-jar-secret; HttpOnly; Secure; Path=/', 'https://api.example.test/');
  state.cookieJar = serializeCookieJar(cookieJar);
  await store.save();

  await checkStoredSecrets(file);

  await checkRestoredValues(Store, file, apiSpecSource);
  const reloadedStore = new Store(file); await reloadedStore.load();
  assert.equal(reloadedStore.workspace().name, 'My Workspace');
  assert.equal(reloadedStore.collection('c').name, 'C');
});

test('Store migrates v1 workspace ownership, upgrades missing arrays, and rejects unsupported schema versions', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { Store } = loadStore(testStorage());
  const file = path.join(directory, 'legacy.json');
  const legacy = {
    schemaVersion: 1,
    workspaces: [{ id: 'legacy-workspace', name: 'Legacy', createdAt: '2020-01-01T00:00:00.000Z' }],
    activeWorkspaceId: 'legacy-workspace', collections: [{ id: 'legacy-collection', items: [] }],
    flows: [{ id: 'legacy-flow', steps: [] }],
    environments: [{ id: 'legacy-environment', values: [] }, { id: 'none', builtIn: true, values: [] }],
    history: [{ id: 'legacy-history', request: {} }]
  };
  await fs.writeFile(file, JSON.stringify(legacy));
  const state = await new Store(file).load();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.collections[0].workspaceId, 'legacy-workspace');
  assert.equal(state.flows[0].workspaceId, 'legacy-workspace');
  assert.equal(state.environments[0].workspaceId, 'legacy-workspace');
  assert.equal(state.environments[1].workspaceId, undefined);
  assert.equal(state.globals.find((item) => item.workspaceId === 'legacy-workspace').values.length, 0);
  assert.equal(state.history[0].workspaceId, 'legacy-workspace');
  assert.deepEqual(state.performanceRuns, []);
  assert.deepEqual(state.apiSpecs, []);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).schemaVersion, 2);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).performanceRuns, []);
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, workspaces: [], collections: [], environments: [], history: [] }));
  const emptyLegacyState = await new Store(file).load();
  assert.equal(emptyLegacyState.workspaces.length, 1);
  assert.equal(emptyLegacyState.workspaces[0].name, 'My Workspace');
  assert.deepEqual(emptyLegacyState.flows, []);
  assert.deepEqual(emptyLegacyState.mcpServers, []);
  assert.deepEqual(emptyLegacyState.performanceRuns, []);
  assert.deepEqual(emptyLegacyState.apiSpecs, []);
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, workspaces: [{ id: 'v2-workspace', name: 'V2', createdAt: '2020-01-01T00:00:00.000Z' }], activeWorkspaceId: 'v2-workspace', collections: [], flows: [], environments: [], history: [] }));
  const oldV2State = await new Store(file).load();
  assert.deepEqual(oldV2State.performanceRuns, []);
  assert.deepEqual(oldV2State.apiSpecs, []);
  assert.equal(oldV2State.globals.length, 1);
  assert.equal(oldV2State.globals[0].workspaceId, 'v2-workspace');
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 999 }));
  await assert.rejects(new Store(file).load(), /Unsupported local data version/);
});

test('Store refuses to persist secrets without an OS keystore or with basic_text', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'store.json');
  const { Store } = loadStore(testStorage('unavailable'));
  const store = new Store(file); await store.load();
  store.state.environments.push({ id: 'e', values: [{ key: 'token', value: 'secret', secret: true }] });
  await assert.rejects(store.save(), /secure storage is unavailable/);
  store.state.environments.pop();
  store.state.collections.push({ id: 'source', importSource: { request: { auth: { type: 'oauth2', oauth2: [{ key: 'clientSecret', value: 'source-secret' }] } } }, items: [] });
  await assert.rejects(store.save(), /source data contains secrets/);
  store.state.collections.pop();
  store.state.apiSpecs.push({ id: 'spec', source: '{"openapi":"3.0.3","token":"secret"}' });
  await assert.rejects(store.save(), /API specification documents cannot be saved safely/);
  store.state.apiSpecs.pop();
  store.state.cookieJar.cookies.push({ key: 'sid', value: 'cookie-secret', domain: 'example.test', path: '/', hostOnly: true });
  await assert.rejects(store.save(), /cookie values cannot be saved safely/);
  store.state.cookieJar.cookies.pop();
  store.state.collections.push({ id: 'collection-variable', variables: [{ key: 'private', value: 'secret', secret: true }], items: [] });
  await assert.rejects(store.save(), /secret Collection variables cannot be saved safely/);
  store.state.collections.pop();
  store.state.globals[0].values.push({ key: 'private', value: 'global-secret', secret: true });
  await assert.rejects(store.save(), /secret Global variables cannot be saved safely/);
  const { Store: BasicTextStore } = loadStore(testStorage('basic_text'));
  const basicStore = new BasicTextStore(path.join(directory, 'basic.json'));
  const basicState = await basicStore.load();
  basicState.mcpServers.push({ id: 'mcp', env: { TOKEN: 'secret' }, headers: {} });
  await assert.rejects(basicStore.save(), /secure storage is unavailable/);
});

test('header preset values with sensitive keys are encrypted even when the row is disabled', async (t) => {
  const directory = await makeTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'presets.json');
  const { Store } = loadStore(testStorage());
  const store = new Store(file);
  const state = await store.load();
  state.headerPresets.push({ id: 'preset', workspaceId: state.activeWorkspaceId, name: 'Example',
    headers: [{ key: 'Authorization', value: 'sensitive-fixture', enabled: false }] });
  await store.save();
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /sensitive-fixture/);
  assert.deepEqual((await new Store(file).load()).headerPresets, state.headerPresets);
});

test('a keyring error on an encrypted request header cannot reset or partly open an existing profile', async t => {
  const directory = await makeTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'local-store.json');
  const { Store } = loadStore(testStorage());
  const original = new Store(file);
  const state = await original.load();
  state.collections.push({ id: 'one', workspaceId: state.activeWorkspaceId,
    items: [{ id: 'two', headers: { Authorization: 'test-only' } }] });
  await original.save();
  const before = await fs.readFile(file);
  const { Store: Locked } = loadStore({
    ...testStorage(), decryptString() { throw Object.assign(new Error('Unavailable'), { code: 'ENOENT' }); }
  });
  const locked = new Locked(file);
  await assert.rejects(locked.load(), { code: 'ERR_PROFILE_DECRYPT' });
  assert.equal(locked.state, null);
  for (const backend of ['unavailable', 'basic_text']) {
    const { Store: Unavailable } = loadStore(testStorage(backend));
    await assert.rejects(new Unavailable(file).load(), { code: 'ERR_PROFILE_DECRYPT', message: /keyring/ });
  }
  assert.deepEqual(await fs.readFile(file), before);
  assert.equal((await new Store(file).load()).collections[0].items[0].headers.Authorization, 'test-only');
});

test('older imported requests reopen with source data, without rewriting the store until save', async t => {
  const root = await makeTempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'local-store.json');
  const storage = testStorage();
  const { Store } = loadStore(storage);
  const state = await new Store(file).load();
  const source = { request: { header: [{ key: 'Authorization', value: 'sample-auth-value' }] } };
  const encrypted = storage.encryptString(JSON.stringify(source)).toString('base64');
  const legacy = { desktopSourceEncrypted: encrypted, desktopAuthUnsupported: true, desktopBodyChanged: false,
    headers: { desktopSource: 'header' }, dataSource: { label: 'extra' }, dataAuthChanged: true };
  state.collections.push({ desktopSource: { info: {}, collection: {} }, items: [
    { desktopSource: { name: 'Folder' }, item: [legacy] }
  ] });
  state.history.push({ request: legacy });
  const saved = JSON.stringify(state);
  await fs.writeFile(file, saved);
  const store = new Store(file);
  const reopened = await store.load();
  assert.equal(await fs.readFile(file, 'utf8'), saved);
  assert.deepEqual(reopened.collections[0].importSource, { info: {}, collection: {} });
  const folder = reopened.collections[0].items[0];
  assert.deepEqual(folder.importSource, { name: 'Folder' });
  assert.deepEqual(folder.item[0], { importSource: source, importAuthUnsupported: true, importBodyChanged: false,
    headers: { desktopSource: 'header' }, dataSource: { label: 'extra' }, dataAuthChanged: true });
  assert.deepEqual(reopened.history[0].request, folder.item[0]);
  await store.save();
  const raw = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(raw, /sample-auth-value|desktopSourceEncrypted/);
  assert.equal(JSON.parse(raw).history[0].request.importSourceEncrypted, encrypted);
  assert.deepEqual((await new Store(file).load()).collections, reopened.collections);

  legacy.importSource = source;
  const ambiguous = JSON.stringify(state);
  await fs.writeFile(file, ambiguous);
  await assert.rejects(new Store(file).load(), /Ambiguous collection import metadata/);
  assert.equal(await fs.readFile(file, 'utf8'), ambiguous);
});

test('a failed disk write rejects its caller and leaves subsequent saves usable', async t => {
  const directory = await makeTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'local-store.json');
  const { Store } = loadStore(testStorage());
  const store = new Store(file);
  const state = await store.load();
  const original = await fs.readFile(file, 'utf8');
  let saved = 0;
  store.onSaved = () => saved++;
  state.settings.theme = 'pending';
  // Simulate an unavailable destination without changing permissions or mocking fs.
  store.filePath = path.join(file, 'store.json');
  await assert.rejects(store.save());
  assert.equal(await fs.readFile(file, 'utf8'), original);
  assert.equal(saved, 0);
  store.filePath = file;
  const first = store.save();
  state.settings.theme = 'light';
  await Promise.all([first, store.save()]);
  assert.equal((await new Store(file).load()).settings.theme, 'light');
  assert.equal(saved, 2);
});
