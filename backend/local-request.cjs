const library = require('./routes/collections.cjs');
const { cookieJarChanged, createCookieJar, deleteCookie, listCookies, serializeCookieJar, upsertCookie } = require('./cookie-jar.cjs');
const { createHash } = require('node:crypto');
const { ensureWorkspaceGlobals } = require('./globals.cjs');
const { exportCollectionV21 } = require('./collection.cjs');
const { now } = require('./store.cjs');
const { readJson, sendJson } = require('./http.cjs');
const { sendRequest } = require('./request.cjs');

const cookieJarManagers = new WeakMap();

function cookieJarManagerFor(store) {
  if (!store.state.cookieJar) store.state.cookieJar = serializeCookieJar(createCookieJar());
  let manager = cookieJarManagers.get(store);
  if (!manager || manager.serialized !== store.state.cookieJar) {
    manager = { serialized: store.state.cookieJar, jar: createCookieJar(store.state.cookieJar) };
    cookieJarManagers.set(store, manager);
  }
  return manager;
}

async function persistCookieJar(store, manager) {
  if (store.state.cookieJar !== manager.serialized) return false;
  const serialized = serializeCookieJar(manager.jar);
  if (!cookieJarChanged(manager.serialized, serialized)) return false;
  const previous = manager.serialized;
  store.state.cookieJar = serialized;
  manager.serialized = serialized;
  try { await store.save(); }
  catch (error) {
    store.state.cookieJar = previous;
    manager.serialized = previous;
    manager.jar = createCookieJar(previous);
    throw error;
  }
  return true;
}

function saveValue(state, environmentId, key, value) {
  const environment = state.environments.find((item) => item.id === environmentId);
  if (!environment) return;
  let entry = environment.values.find((item) => item.key === key);
  if (!entry) { entry = { key, enabled: true }; environment.values.push(entry); }
  entry.value = String(value);
}

function snapshotVariableValues(entries) {
  return new Map((entries || []).map((entry) => [entry.key, { value: String(entry.value ?? ''), enabled: entry.enabled !== false }]));
}

function variableMatchesSnapshot(entries, snapshot, key) {
  const before = snapshot.get(key);
  const current = (entries || []).find((entry) => entry.key === key);
  if (!before) return !current;
  return Boolean(current) && String(current.value ?? '') === before.value && (current.enabled !== false) === before.enabled;
}

function applyCollectionVariableValues(collection, values) {
  if (!collection) return [];
  collection.variables ||= [];
  const changed = [];
  for (const [key, rawValue] of Object.entries(values || {})) {
    const value = String(rawValue ?? '');
    let entry = collection.variables.find((item) => item.key === key);
    if (!entry) {
      entry = { key, value, enabled: true, secret: false };
      collection.variables.push(entry); changed.push(key); continue;
    }
    if (String(entry.value ?? '') !== value || entry.enabled === false) {
      entry.value = value; entry.enabled = true; changed.push(key);
    }
  }
  if (changed.length) {
    collection.updatedAt = now();
    collection.importSource ||= { info: {}, collection: {} };
    collection.importSource.collection ||= {};
    collection.importSource.collection.variable = exportCollectionV21(collection).variable;
  }
  return changed;
}

function applyGlobalVariableChanges(state, workspaceId, changes) {
  const record = ensureWorkspaceGlobals(state, workspaceId);
  const changed = [];
  for (const [key, rawValue] of Object.entries(changes || {})) {
    const index = record.values.findIndex((item) => item.key === key);
    if (rawValue === null) {
      if (index !== -1) { record.values.splice(index, 1); changed.push(key); }
      continue;
    }
    const value = String(rawValue ?? '');
    if (index === -1) {
      record.values.push({ key, value, enabled: true, type: 'default', secret: false });
      changed.push(key);
      continue;
    }
    const entry = record.values[index];
    if (String(entry.value ?? '') !== value || entry.enabled === false) {
      entry.value = value; entry.enabled = true; changed.push(key);
    }
  }
  if (changed.length) record.updatedAt = now();
  return changed;
}

function globalChangesForKeys(record, keys) {
  const values = new Map((record?.values || []).map((item) => [item.key, item.value]));
  return Object.fromEntries([...keys].map((key) => [key, values.has(key) ? values.get(key) : null]));
}

function authValue(auth, key) {
  return (auth?.values || []).find((item) => item.key === key)?.value ?? '';
}

function setOAuthTokens(auth, tokens) {
  if (!Array.isArray(auth?.values)) auth.values = [];
  const values = new Map(auth.values.map((item) => [item.key, item]));
  for (const [key, value] of Object.entries({
    accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || '',
    tokenType: tokens.tokenType || 'Bearer', expiresAt: tokens.expiresAt || ''
  })) {
    const entry = values.get(key) || { key };
    entry.value = String(value); delete entry.encryptedValue;
    if (!values.has(key)) auth.values.push(entry);
  }
}

function findStoredRequest(state, workspaceId, requestId) {
  if (!requestId) return null;
  for (const collection of state.collections.filter((item) => item.workspaceId === workspaceId)) {
    const found = library.locateItem(collection.items, requestId);
    if (found && !Array.isArray(found.item.item)) return found.item;
  }
  return null;
}

function sameOAuthClient(savedAuth, inputAuth) {
  return savedAuth?.type === 'oauth2code' && ['tokenUrl', 'clientId', 'clientSecret', 'clientAuth'].every((key) => authValue(savedAuth, key) === authValue(inputAuth, key));
}

async function refreshRequestAuth(input, { store, workspaceId, oauthManager, oauthRefreshes }) {
  let oauthTokens = null;
  const auth = input.auth;
  if (auth?.type === 'oauth2code') {
    const savedRequest = findStoredRequest(store.state, workspaceId, input.id);
    const savedAuth = sameOAuthClient(savedRequest?.auth, auth) ? savedRequest.auth : null;
    let refreshToken = authValue(auth, 'refreshToken');
    const savedRefreshTokenAtStart = savedAuth ? authValue(savedAuth, 'refreshToken') : '';
    if (savedAuth) {
      const savedRefreshToken = authValue(savedAuth, 'refreshToken');
      if (savedRefreshToken && savedRefreshToken !== refreshToken) {
        const savedTokens = {
          accessToken: authValue(savedAuth, 'accessToken'), refreshToken: savedRefreshToken,
          tokenType: authValue(savedAuth, 'tokenType') || 'Bearer', expiresAt: authValue(savedAuth, 'expiresAt')
        };
        setOAuthTokens(auth, savedTokens);
        oauthTokens = savedTokens;
        refreshToken = savedRefreshToken;
      }
    }
    const expiryValue = String(authValue(auth, 'expiresAt')).trim();
    const expiresAt = expiryValue ? Number(expiryValue) : Number.NaN;
    if (refreshToken && Number.isFinite(expiresAt) && expiresAt <= Date.now() + 15000) {
      const config = {
        tokenUrl: authValue(auth, 'tokenUrl'), clientId: authValue(auth, 'clientId'),
        clientSecret: authValue(auth, 'clientSecret'), scope: authValue(auth, 'scope'), clientAuth: authValue(auth, 'clientAuth')
      };
      const key = createHash('sha256').update(JSON.stringify([workspaceId, config, refreshToken])).digest('hex');
      let pending = oauthRefreshes.get(key);
      if (!pending) {
        pending = oauthManager.refresh(config, refreshToken);
        oauthRefreshes.set(key, pending);
      }
      try {
        const refreshed = await pending;
        setOAuthTokens(auth, refreshed); oauthTokens = refreshed;
        if (savedAuth && savedRefreshTokenAtStart === refreshToken) {
          setOAuthTokens(savedAuth, refreshed);
          await store.save();
        }
      } finally { if (oauthRefreshes.get(key) === pending) oauthRefreshes.delete(key); }
    }
  }
  return oauthTokens;
}

async function sendLocalRequest(input, runtimeState, options) {
  const { store, workspaceId, oauthClientCredentialsCache, signal, run } = options;
  const cookieManager = cookieJarManagerFor(store);
  let oauthTokens = null;
  const sent = await sendRequest({ ...input, workspaceId }, runtimeState, {
    oauthClientCredentialsCache, signal, run, cookieJar: cookieManager.jar,
    beforeSend: async (request) => { oauthTokens = await refreshRequestAuth(request, options); }
  });
  try { await persistCookieJar(store, cookieManager); }
  catch (error) { sent.result.cookieJarWarning = `The response arrived, but its cookies were not saved: ${error.message}`; }
  return { ...sent, oauthTokens };
}

async function handleCookies({ req, res, url, route, store }) {
  if (req.method === 'GET' && route === '/cookies') {
    try {
      const manager = cookieJarManagerFor(store);
      return sendJson(res, 200, { cookies: listCookies(manager.jar, url.searchParams.get('domain') || '') });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && route === '/cookies') {
    try {
      const body = await readJson(req, 16 * 1024);
      const manager = cookieJarManagerFor(store);
      upsertCookie(manager.jar, body);
      await persistCookieJar(store, manager);
      return sendJson(res, 200, { cookies: listCookies(manager.jar, body.domain || '') });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'PUT' && route === '/cookies') {
    try {
      const body = await readJson(req, 16 * 1024);
      const manager = cookieJarManagerFor(store);
      const replacementJar = createCookieJar(manager.serialized);
      await deleteCookie(replacementJar, body.previous);
      upsertCookie(replacementJar, body.cookie);
      manager.jar = replacementJar;
      await persistCookieJar(store, manager);
      return sendJson(res, 200, { cookies: listCookies(manager.jar) });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && route === '/cookies/delete') {
    try {
      const body = await readJson(req, 16 * 1024);
      const manager = cookieJarManagerFor(store);
      await deleteCookie(manager.jar, body);
      await persistCookieJar(store, manager);
      return sendJson(res, 200, { cookies: listCookies(manager.jar) });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

module.exports = { applyCollectionVariableValues, applyGlobalVariableChanges, globalChangesForKeys, handleCookies, saveValue, sendLocalRequest, snapshotVariableValues, variableMatchesSnapshot };
