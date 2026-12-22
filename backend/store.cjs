const { normalizeStoreImports } = require('./import-metadata.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const yaml = require('js-yaml');
const { createCookieJar, serializeCookieJar } = require('./cookie-jar.cjs');
const { createWorkspaceGlobals, ensureWorkspaceGlobals } = require('./globals.cjs');
let safeStorage;
try { safeStorage = require('electron').safeStorage; } catch {}

const now = () => new Date().toISOString();
const id = () => randomUUID();
const secureStorageReady = () => Boolean(safeStorage?.isEncryptionAvailable?.()
  && (!safeStorage.getSelectedStorageBackend || safeStorage.getSelectedStorageBackend() !== 'basic_text'));

function decryptValue(encoded) {
  try {
    if (!secureStorageReady()) throw new Error('OS secure storage is unavailable.');
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  } catch (cause) {
    const error = new Error('Unable to open encrypted data. Check that the original OS keyring is unlocked. Your workspace file has not been changed.', { cause });
    error.code = 'ERR_PROFILE_DECRYPT';
    throw error;
  }
}

function transformAuthFields(item, direction) {
  for (const entry of item.auth?.values || []) {
    const sensitive = ['token', 'password', 'value', 'username', 'secret', 'clientSecret', 'client_secret', 'clientToken', 'consumerSecret', 'tokenSecret', 'privateKey', 'authKey', 'accessToken', 'refreshToken', 'clientCertificate', 'clientPrivateKey', 'clientPassphrase'].includes(entry.key);
    if (!sensitive) continue;
    if (direction === 'encrypt' && entry.value != null) {
      if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; authentication secrets cannot be saved safely.');
      entry.encryptedValue = safeStorage.encryptString(String(entry.value)).toString('base64');
      delete entry.value;
    }
    if (direction === 'decrypt' && entry.encryptedValue) {
      entry.value = decryptValue(entry.encryptedValue);
      delete entry.encryptedValue;
    }
  }
}

function transformMqtt(item, direction) {
  if (item.mqtt) {
    for (const key of ['username', 'password']) {
      const encryptedKey = `${key}Encrypted`;
      if (direction === 'encrypt' && item.mqtt[key] != null && item.mqtt[key] !== '') {
        if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; MQTT credentials cannot be saved safely.');
        item.mqtt[encryptedKey] = safeStorage.encryptString(String(item.mqtt[key])).toString('base64');
        delete item.mqtt[key];
      }
      if (direction === 'decrypt' && item.mqtt[encryptedKey]) {
        item.mqtt[key] = decryptValue(item.mqtt[encryptedKey]);
        delete item.mqtt[encryptedKey];
      }
    }
  }
}

function transformAuth(items, direction) {
  for (const item of items || []) {
    if (Array.isArray(item.items)) transformAuth(item.items, direction);
    transformImportSource(item, direction);
    transformCollectionVariables(item.variables, direction);
    if (Array.isArray(item.item)) { transformAuth(item.item, direction); continue; }
    transformAuthFields(item, direction);
    transformSensitiveHeaders(item, direction);
    transformMqtt(item, direction);
    if (item.grpc) {
      if (direction === 'encrypt' && item.grpc.metadata && Object.keys(item.grpc.metadata).length) {
        if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; gRPC metadata cannot be saved safely.');
        item.grpc.metadataEncrypted = safeStorage.encryptString(JSON.stringify(item.grpc.metadata)).toString('base64');
        delete item.grpc.metadata;
      }
      if (direction === 'decrypt' && item.grpc.metadataEncrypted) {
        item.grpc.metadata = JSON.parse(decryptValue(item.grpc.metadataEncrypted));
        delete item.grpc.metadataEncrypted;
      }
    }
  }
}

function transformCollectionVariables(variables, direction, scope = 'Collection') {
  for (const variable of variables || []) {
    const sensitiveName = /authorization|api[-_]?key|client[-_]?key|password|secret|cookie|access[-_]?token|refresh[-_]?token|token/i.test(String(variable.key || ''));
    if (!variable.secret && !sensitiveName) continue;
    if (direction === 'encrypt' && variable.value != null) {
      if (!secureStorageReady()) throw new Error(`OS secure storage is unavailable; secret ${scope} variables cannot be saved safely.`);
      variable.encryptedValue = safeStorage.encryptString(String(variable.value)).toString('base64');
      delete variable.value;
    }
    if (direction === 'decrypt' && variable.encryptedValue) {
      variable.value = decryptValue(variable.encryptedValue);
      delete variable.encryptedValue;
    }
  }
}

function transformImportSource(item, direction) {
  if (direction === 'encrypt' && item.importSource) {
    if (containsSensitiveSource(item.importSource)) {
      if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; imported collection source data contains secrets that cannot be saved safely.');
      item.importSourceEncrypted = safeStorage.encryptString(JSON.stringify(item.importSource)).toString('base64');
      delete item.importSource;
    }
  }
  if (direction === 'decrypt' && item.importSourceEncrypted) {
    item.importSource = JSON.parse(decryptValue(item.importSourceEncrypted));
    delete item.importSourceEncrypted;
  }
}

function containsSensitiveSource(value, inheritedSensitive = false) {
  if (Array.isArray(value)) return value.some((item) => containsSensitiveSource(item, inheritedSensitive));
  if (!value || typeof value !== 'object') return inheritedSensitive && value != null && String(value) !== '';
  const entries = Object.entries(value);
  const sensitiveKey = (key) => key.toLowerCase() === 'auth' || /authorization|api[-_]?key|client[-_]?key|password|secret|cookie|access[-_]?token|refresh[-_]?token|token/i.test(key);
  const namedSecret = entries.some(([key, item]) => sensitiveKey(key) && item != null && String(item) !== '');
  const secretTyped = entries.some(([key, item]) => key.toLowerCase() === 'type' && String(item).toLowerCase() === 'secret')
    && entries.some(([key, item]) => key.toLowerCase() === 'value' && item != null && String(item) !== '');
  const valueKey = entries.find(([key]) => key.toLowerCase() === 'key')?.[1];
  const pairedSecret = typeof valueKey === 'string' && sensitiveKey(valueKey)
    && entries.some(([key, item]) => key.toLowerCase() === 'value' && item != null && String(item) !== '');
  return namedSecret || secretTyped || pairedSecret || entries.some(([key, item]) => containsSensitiveSource(item, inheritedSensitive || sensitiveKey(key)));
}

function transformSensitiveHeaders(item, direction) {
  const isSensitive = (name) => /authorization|api[-_]?key|client[-_]?key|(?:access[-_]?)?token|secret|cookie/i.test(name);
  transformHeaderMap(item, direction, isSensitive, 'request');
  transformHeaderMap(item.mock?.match, direction, isSensitive, 'mock matching');
}

function transformHeaderMap(container, direction, isSensitive, label) {
  if (!container) return;
  if (direction === 'encrypt') {
    for (const [name, value] of Object.entries(container.headers || {})) {
      if (!isSensitive(name) || value == null || value === '') continue;
      if (!secureStorageReady()) throw new Error(`OS secure storage is unavailable; ${label} header secrets cannot be saved safely.`);
      container.encryptedHeaders ||= {};
      container.encryptedHeaders[name] = safeStorage.encryptString(String(value)).toString('base64');
      delete container.headers[name];
    }
    if (!Object.keys(container.encryptedHeaders || {}).length) delete container.encryptedHeaders;
    return;
  }
  for (const [name, encoded] of Object.entries(container.encryptedHeaders || {})) {
    container.headers ||= {};
    container.headers[name] = decryptValue(encoded);
  }
  delete container.encryptedHeaders;
}

function transformHistory(history, direction) {
  for (const entry of history || []) if (entry.request) transformAuth([entry.request], direction);
}

function transformMcpServers(servers, direction) {
  for (const server of servers || []) {
    for (const key of ['env', 'headers']) {
      const encryptedKey = `${key}Encrypted`;
      if (direction === 'encrypt' && server[key] && Object.keys(server[key]).length) {
        if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; MCP environment and header values cannot be saved safely.');
        server[encryptedKey] = safeStorage.encryptString(JSON.stringify(server[key])).toString('base64');
        delete server[key];
      }
      if (direction === 'decrypt' && server[encryptedKey]) {
        server[key] = JSON.parse(decryptValue(server[encryptedKey]));
        delete server[encryptedKey];
      }
    }
  }
}

function transformApiSpecs(specs, direction) {
  for (const spec of specs || []) {
    if (direction === 'encrypt' && typeof spec.source === 'string' && apiSpecContainsSensitive(spec.source)) {
      if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; API specification documents cannot be saved safely.');
      spec.sourceEncrypted = safeStorage.encryptString(spec.source).toString('base64');
      delete spec.source;
    }
    if (direction === 'decrypt' && spec.sourceEncrypted) {
      spec.source = decryptValue(spec.sourceEncrypted);
      delete spec.sourceEncrypted;
    }
  }
}

function transformCookieJar(cookieJar, direction) {
  if (!cookieJar || !Array.isArray(cookieJar.cookies)) throw new Error('Local cookie jar has an invalid format.');
  for (const cookie of cookieJar.cookies) {
    if (direction === 'encrypt' && Object.hasOwn(cookie, 'value')) {
      if (!secureStorageReady()) throw new Error('OS secure storage is unavailable; cookie values cannot be saved safely.');
      cookie.encryptedValue = safeStorage.encryptString(String(cookie.value)).toString('base64');
      delete cookie.value;
    }
    if (direction === 'decrypt' && cookie.encryptedValue) {
      cookie.value = decryptValue(cookie.encryptedValue);
      delete cookie.encryptedValue;
    }
  }
}

function apiSpecContainsSensitive(source) {
  try {
    const document = JSON.parse(source);
    return containsSensitiveSource(document);
  } catch {}
  try { return containsSensitiveSource(yaml.load(source)); }
  catch { return true; }
}

function freshStore() {
  const workspaceId = id();
  return {
    schemaVersion: 2,
    workspaces: [{ id: workspaceId, name: 'My Workspace', createdAt: now() }],
    activeWorkspaceId: workspaceId,
    cookieJar: serializeCookieJar(createCookieJar()),
    collections: [],
    flows: [],
    mcpServers: [],
    apiSpecs: [],
    globals: [createWorkspaceGlobals(workspaceId)],
    environments: [{ id: id(), name: 'No Environment', values: [], builtIn: true }],
    activeEnvironmentId: null,
    history: [],
    performanceRuns: [],
    runnerRuns: [],
    headerPresets: [],
    settings: { theme: 'dark' }
  };
}

function restoreStoreFields(state) {
  state.flows ||= [];
  state.mcpServers ||= [];
  state.history ||= [];
  state.performanceRuns ||= [];
  state.runnerRuns ||= [];
  state.headerPresets ||= [];
  for (const preset of state.headerPresets) transformCollectionVariables(preset.headers, 'decrypt', 'preset');
  state.apiSpecs ||= [];
  state.environments ||= [];
  if (!Array.isArray(state.globals)) state.globals = [];
  for (const workspace of state.workspaces || []) ensureWorkspaceGlobals(state, workspace.id);
  state.cookieJar ||= serializeCookieJar(createCookieJar());
  transformCookieJar(state.cookieJar, 'decrypt');
  state.cookieJar = serializeCookieJar(createCookieJar(state.cookieJar));
  for (const environment of state.environments || []) {
    for (const value of environment.values || []) {
      if (value.encryptedValue) {
        value.value = decryptValue(value.encryptedValue);
        delete value.encryptedValue;
      }
    }
  }
  normalizeStoreImports(state);
  transformAuth(state.collections, 'decrypt');
  for (const record of state.globals) transformCollectionVariables(record.values, 'decrypt', 'Global');
  transformHistory(state.history, 'decrypt');
  transformMcpServers(state.mcpServers, 'decrypt');
  transformApiSpecs(state.apiSpecs, 'decrypt');
}

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = null;
    this.writeQueue = Promise.resolve();
  }

  async load() {
    // A standalone CLI file run has its own disposable store and cookie jar.
    if (this.filePath === null) {
      this.state = freshStore();
      return this.state;
    }
    let source;
    try { source = await fs.readFile(this.filePath, 'utf8'); }
    catch (error) {
      // Only a missing store may be initialized. A keyring failure must
      // never turn an existing workspace into an empty one.
      if (error.code !== 'ENOENT') throw error;
      this.state = freshStore();
      await this.save();
      return this.state;
    }
    try {
      this.state = JSON.parse(source);
      if (![1, 2].includes(this.state.schemaVersion)) throw new Error('Unsupported local data version');
      const needsMigration = this.state.schemaVersion === 1;
      if (needsMigration) this.migrateV1();
      restoreStoreFields(this.state);
      if (needsMigration) await this.save();
    } catch (error) {
      this.state = null;
      throw error;
    }
    return this.state;
  }

  migrateV1() {
    const state = this.state;
    state.workspaces ||= [];
    if (!state.workspaces.length) {
      const workspaceId = id();
      state.workspaces.push({ id: workspaceId, name: 'My Workspace', createdAt: now() });
      state.activeWorkspaceId = workspaceId;
    }
    if (!state.workspaces.some((item) => item.id === state.activeWorkspaceId)) state.activeWorkspaceId = state.workspaces[0].id;
    const workspaceId = state.activeWorkspaceId;
    state.collections ||= [];
    state.flows ||= [];
    state.environments ||= [];
    state.history ||= [];
    state.mcpServers ||= [];
    state.apiSpecs ||= [];
    state.globals ||= [];
    for (const item of [...state.collections, ...state.flows, ...state.environments, ...state.history, ...state.apiSpecs]) {
      if (!item.builtIn && !item.workspaceId) item.workspaceId = workspaceId;
    }
    for (const workspace of state.workspaces) ensureWorkspaceGlobals(state, workspace.id);
    state.schemaVersion = 2;
  }

  async save(notify = true) {
    if (this.filePath === null) {
      if (notify) this.onSaved?.();
      return;
    }
    const diskState = structuredClone(this.state);
    diskState.cookieJar ||= serializeCookieJar(createCookieJar());
    for (const environment of diskState.environments || []) {
      for (const value of environment.values || []) {
        if (value.secret && value.value != null) {
          if (!secureStorageReady()) throw new Error('System secure storage is unavailable; secret values cannot be saved safely.');
          value.encryptedValue = safeStorage.encryptString(String(value.value || '')).toString('base64');
          delete value.value;
        }
      }
    }
    for (const record of diskState.globals || []) transformCollectionVariables(record.values, 'encrypt', 'Global');
    for (const preset of diskState.headerPresets || []) transformCollectionVariables(preset.headers, 'encrypt', 'preset');
    transformAuth(diskState.collections, 'encrypt');
    transformHistory(diskState.history, 'encrypt');
    transformMcpServers(diskState.mcpServers, 'encrypt');
    transformApiSpecs(diskState.apiSpecs, 'encrypt');
    transformCookieJar(diskState.cookieJar, 'encrypt');
    const snapshot = JSON.stringify(diskState, null, 2);
    const file = this.filePath;
    const write = this.writeQueue.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporaryPath = `${file}.${process.pid}.tmp`;
      try {
        await fs.writeFile(temporaryPath, snapshot, { mode: 0o600 });
        await fs.rename(temporaryPath, file);
      } catch (error) {
        await fs.unlink(temporaryPath).catch(() => {});
        throw error;
      }
    });
    // Report this write's error to its caller while allowing the queue to continue.
    this.writeQueue = write.catch(() => {});
    await write;
    if (notify) this.onSaved?.();
  }

  async update(record, changes, notify = true) {
    const previous = { ...record };
    Object.assign(record, changes);
    try { await this.save(notify); }
    catch (error) {
      // Keep any later edits to this record while undoing the refused changes.
      for (const [key, value] of Object.entries(changes)) {
        if (record[key] !== value) continue;
        if (Object.hasOwn(previous, key)) record[key] = previous[key];
        else delete record[key];
      }
      throw error;
    }
  }

  async append(records, item) {
    records.push(item);
    try { await this.save(); }
    catch (error) {
      // Remove only this insertion if another edit happened while saving.
      const index = records.indexOf(item);
      if (index >= 0) records.splice(index, 1);
      throw error;
    }
  }

  async mutate(callback) {
    const result = await callback(this.state);
    await this.save();
    return result;
  }

  workspace() {
    return this.state.workspaces.find((item) => item.id === this.state.activeWorkspaceId)
      || this.state.workspaces[0];
  }

  collection(collectionId, workspaceId = this.workspace()?.id) {
    return this.state.collections.find((item) => item.id === collectionId && item.workspaceId === workspaceId);
  }
}

module.exports = { Store, id, now };
