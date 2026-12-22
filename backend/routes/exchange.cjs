const { id, now } = require('../store.cjs');
const { importCollectionV21, exportCollectionV21 } = require('../collection.cjs');
const { fromOpenApi, openApiMediaTypes } = require('../openapi.cjs');
const { parseCurl } = require('../curl.cjs');
const { fromHar } = require('../har.cjs');
const { fromGraphqlSchema } = require('../graphql-schema.cjs');
const { generateCodeSnippet, generateCurlSnippet } = require('../codegen.cjs');
const { createBackup, readBackup, MAX_BACKUP_ENVELOPE_BYTES } = require('../backup.cjs');
const { ensureWorkspaceGlobals, importGlobals, mergeGlobalValues, exportGlobals } = require('../globals.cjs');
const { importDataBackup, summarizeDataBackup } = require('../data-backup.cjs');
const { readJson, sendJson } = require('../http.cjs');

async function handleBackup({ req, res, route, store, state, runnerJobs }) {
  if (req.method === 'POST' && route === '/backup/export') {
    try {
      const body = await readJson(req, 4096);
      const { gitWorkspaces, ...portable } = state;
      return sendJson(res, 200, await createBackup(portable, body.passphrase));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && route === '/backup/import') {
    if (runnerJobs.hasActiveJobs()) return sendJson(res, 409, { error: 'Wait for active Collection Runner jobs before restoring a backup.' });
    try {
      const body = await readJson(req, MAX_BACKUP_ENVELOPE_BYTES + 4096);
      const restored = await readBackup(body.backup, body.passphrase);
      delete restored.gitWorkspaces;
      restored.globals ||= [];
      for (const workspace of restored.workspaces) ensureWorkspaceGlobals(restored, workspace.id);
      const previous = store.state;
      store.state = restored;
      try { await store.save(); }
      catch (error) { store.state = previous; throw error; }
      return sendJson(res, 200, { ok: true, workspaces: restored.workspaces.length, collections: restored.collections.length });
    } catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
  }
}

async function handleCodegen({ req, res, route }) {
  if (req.method === 'POST' && route === '/codegen/curl') {
    try {
      const body = await readJson(req, 12 * 1024 * 1024);
      return sendJson(res, 200, generateCurlSnippet(body.request, { shell: body.shell || 'posix' }));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (req.method === 'POST' && route === '/codegen') {
    try {
      const body = await readJson(req, 12 * 1024 * 1024);
      return sendJson(res, 200, generateCodeSnippet(body.request, { target: body.target || 'curl.posix' }));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

const importers = {
  '/import/collection': body => ({ collection: importCollectionV21(body) }),
  '/import/har': body => fromHar(body.source, { name: body.name }),
  '/import/openapi': body => ({ collection: fromOpenApi(body.source ?? body, { preferredContentType: body.preferredContentType }) }),
  '/import/graphql-schema': body => ({ collection: importCollectionV21(fromGraphqlSchema(body.source ?? body, body.options || {})) }),
  '/import/curl': body => parseCurl(body.source)
};

const importLimits = {
  '/import/har': 26 * 1024 * 1024,
  '/import/graphql-schema': 12 * 1024 * 1024,
  '/import/curl': 6 * 1024 * 1024 + 128
};

async function handleImport({ req, res, route, store, state, workspaceId }) {
  if (req.method !== 'POST') return;
  if (route === '/import/globals' || route === '/import/environment') {
    return importVariables({ req, res, route, store, state, workspaceId });
  }
  if (route === '/import/data-backup' || route === '/import/data-backup/inspect') {
    return importBackup(req, res, route, store);
  }
  if (route === '/import/openapi/media-types') {
    const body = await readJson(req);
    try { return sendJson(res, 200, { contentTypes: openApiMediaTypes(body.source ?? body) }); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (!Object.hasOwn(importers, route)) return;
  const body = await readJson(req, importLimits[route]);
  try {
    const imported = importers[route](body);
    imported.collection.workspaceId = workspaceId;
    await store.append(state.collections, imported.collection);
    // HAR and cURL include parser warnings alongside the collection.
    const withWarnings = route === '/import/har' || route === '/import/curl';
    return sendJson(res, 201, withWarnings ? imported : imported.collection);
  } catch (error) { return sendJson(res, 400, { error: error.message }); }
}

async function importBackup(req, res, route, store) {
  const body = await readJson(req, 26 * 1024 * 1024);
  const original = store.state;
  if (route.endsWith('/inspect')) {
    try { return sendJson(res, 200, summarizeDataBackup(body.source ?? body)); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  const draft = structuredClone(original);
  try {
    const result = importDataBackup(draft, draft.activeWorkspaceId, body.source ?? body);
    store.state = draft;
    await store.save();
    return sendJson(res, 201, result);
  } catch (error) {
    if (store.state === draft) store.state = original;
    return sendJson(res, 400, { error: error.message });
  }
}

async function importVariables({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'POST' && route === '/import/globals') {
    const body = await readJson(req);
    let incoming;
    try { incoming = importGlobals(body); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    const record = ensureWorkspaceGlobals(state, workspaceId);
    if (incoming.length) {
      const values = mergeGlobalValues(incoming, record.values);
      await store.update(record, { values, updatedAt: now() });
    }
    return sendJson(res, 200, { imported: incoming.length, values: record.values });
  }
  if (req.method === 'POST' && route === '/import/environment') {
    const body = await readJson(req);
    if (!body.name || !Array.isArray(body.values)) return sendJson(res, 400, { error: 'JSON non riconosciuto come Environment.' });
    const environment = {
      id: id(), workspaceId, name: String(body.name), createdAt: now(),
      values: body.values.map((item) => ({ key: String(item.key), value: String(item.value ?? ''), enabled: item.enabled !== false, secret: item.type === 'secret' }))
    };
    await store.append(state.environments, environment);
    return sendJson(res, 201, environment);
  }
}

async function handleExport({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'GET' && route.startsWith('/export/collection/')) {
    const collectionId = route.split('/')[3];
    const collection = store.collection(collectionId, workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
    return sendJson(res, 200, exportCollectionV21(collection));
  }
  if (req.method === 'GET' && route.startsWith('/export/environment/')) {
    const environmentId = route.split('/')[3];
    const environment = state.environments.find((item) => item.id === environmentId && item.workspaceId === workspaceId);
    if (!environment || environment.builtIn) return sendJson(res, 404, { error: 'Environment not found' });
    return sendJson(res, 200, {
      id: environment.id,
      name: environment.name,
      values: environment.values.map((item) => ({ key: item.key, value: item.value, enabled: item.enabled !== false, type: item.secret ? 'secret' : 'default' })),
      variableScope: 'environment'
    });
  }
  if (req.method === 'GET' && route === '/export/globals') {
    const record = ensureWorkspaceGlobals(state, workspaceId);
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    return sendJson(res, 200, exportGlobals(record, workspace));
  }
}

module.exports = { handleBackup, handleCodegen, handleImport, handleExport };
