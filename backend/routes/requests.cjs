const protocols = require('./protocols.cjs');
const workspaces = require('./workspaces.cjs');
const { applyCollectionVariableValues, applyGlobalVariableChanges, saveValue, sendLocalRequest } = require('../local-request.cjs');
const { fromOpenApi } = require('../openapi.cjs');
const { id, now } = require('../store.cjs');
const { readJson, sendJson } = require('../http.cjs');

function apiSpecFields(body, previous) {
  const source = previous
    ? (body.source === undefined ? previous.source : body.source)
    : (body.source ?? body);
  const text = typeof source === 'string' ? source : JSON.stringify(source);
  if (Buffer.byteLength(text, 'utf8') > 10 * 1024 * 1024) throw new Error('API specification files are limited to 10 MiB.');
  const imported = fromOpenApi(text);
  const title = previous
    ? (body.name === undefined ? previous.name : body.name)
    : (body.name || imported.name || 'API specification');
  const name = String(title).trim().slice(0, 160);
  if (!name) throw new Error('API specification name is required.');
  return {
    name, version: imported.spec?.version || null, source: text,
    format: text.trimStart().startsWith('{') ? 'json' : 'yaml', updatedAt: now()
  };
}

async function handleSpecItem({ route, state, workspaceId, res, req, store }) {
  const segments = route.slice('/specs/'.length).split('/');
  const specId = segments[0];
  const spec = (state.apiSpecs || []).find((item) => item.id === specId && item.workspaceId === workspaceId);
  if (!spec) return sendJson(res, 404, { error: 'API specification not found.' });
  if (segments.length === 1 && req.method === 'GET') return sendJson(res, 200, { ...workspaces.apiSpecSummary(spec, state), source: spec.source });
  if (segments.length === 1 && req.method === 'PUT') {
    try {
      const body = await readJson(req, 12 * 1024 * 1024);
      await store.update(spec, apiSpecFields(body, spec));
      return sendJson(res, 200, workspaces.apiSpecSummary(spec, state));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (segments.length === 1 && req.method === 'DELETE') {
    await store.mutate((data) => {
      data.apiSpecs = data.apiSpecs.filter((item) => item.id !== specId);
      for (const collection of data.collections) if (collection.apiSpecId === specId) delete collection.apiSpecId;
    });
    return sendJson(res, 200, { ok: true });
  }
  if (segments.length === 2 && segments[1] === 'collections' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const collection = fromOpenApi(spec.source, { preferredContentType: body.preferredContentType });
      collection.workspaceId = workspaceId; collection.apiSpecId = spec.id;
      await store.append(state.collections, collection);
      return sendJson(res, 201, collection);
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

async function handleSpecs({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'GET' && route === '/specs') {
    const specs = (state.apiSpecs || []).filter((item) => item.workspaceId === workspaceId).map((item) => workspaces.apiSpecSummary(item, state));
    return sendJson(res, 200, { specs });
  }
  if (req.method === 'POST' && route === '/specs') {
    try {
      const body = await readJson(req, 12 * 1024 * 1024);
      const spec = { id: id(), workspaceId, createdAt: now(), ...apiSpecFields(body) };
      await store.append(state.apiSpecs, spec);
      return sendJson(res, 201, workspaces.apiSpecSummary(spec, state));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (route.startsWith('/specs/')) {
    return await handleSpecItem({ route, state, workspaceId, res, req, store });
  }
}

function saveEnvironmentChanges(input, environmentValues, state) {
  if (input.environmentId) for (const [key, value] of Object.entries(environmentValues)) {
    const before = state.environments.find((e) => e.id === input.environmentId)?.values.find((v) => v.key === key)?.value;
    if (before !== value) saveValue(state, input.environmentId, key, value);
  }
}

async function recordResponse({ input, result, workspaceId, state, store, res, oauthTokens }) {
  const historyEntry = {
    id: id(), method: String(input.method || 'GET').toUpperCase(), url: result.url || input.url,
    workspaceId, code: result.code, responseTime: result.responseTime, createdAt: now(), request: input
  };
  const previousHistory = state.history;
  const updatedHistory = [historyEntry, ...previousHistory];
  protocols.trimWorkspaceHistory(updatedHistory, workspaceId);
  state.history = updatedHistory;
  try { await store.save(); }
  catch (error) {
    if (state.history === updatedHistory) state.history = previousHistory;
    else state.history = state.history.filter((entry) => entry !== historyEntry);
    // HTTP has already completed. Do not suggest retrying a request
    // just because its sensitive headers couldn't be stored.
    result.historyWarning = `Response received. History was not saved. ${error.message}`;
  }
  return sendJson(res, 200, { ...result, historyId: result.historyWarning ? null : historyEntry.id, ...(oauthTokens ? { oauthTokens } : {}) });
}

async function handleSend({ req, res, route, store, state, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache }) {
  if (req.method === 'POST' && route === '/send') {
    const input = await readJson(req);
    if (input.environmentId && !state.environments.some((item) => item.id === input.environmentId && !item.builtIn && item.workspaceId === workspaceId)) {
      return sendJson(res, 404, { error: 'Environment not found' });
    }
    const collection = input.collectionId ? store.collection(input.collectionId, workspaceId) : null;
    if (input.collectionId && !collection) return sendJson(res, 404, { error: 'Collection not found' });
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    if (res.destroyed) return;
    try {
      const { result, collectionValues, environmentValues, globalChanges, oauthTokens } = await sendLocalRequest(input, state, {
        store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache, signal: controller.signal
      });
      if (controller.signal.aborted) return;
      saveEnvironmentChanges(input, environmentValues, state);
      applyCollectionVariableValues(collection, collectionValues);
      applyGlobalVariableChanges(state, workspaceId, globalChanges);
      if (result.skipped) {
        await store.save();
        return sendJson(res, 200, result);
      }
      return await recordResponse({ input, result, workspaceId, state, store, res, oauthTokens });
    } catch (error) {
      if (!res.destroyed) return sendJson(res, 400, { error: error.name === 'AbortError' ? 'Request timed out' : error.message });
    } finally {
      res.off('close', disconnect);
    }
  }
}

module.exports = { handleSend, handleSpecs };
