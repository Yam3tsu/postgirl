const { normalizeHeaderPreset } = require('../header-presets.cjs');
const { id, now } = require('../store.cjs');
const { exportCollectionV21 } = require('../collection.cjs');
const { readJson, sendJson } = require('../http.cjs');

function validateCollectionVariables(value) {
  if (!Array.isArray(value) || value.length > 1000) throw new Error('Collection variables must be an array with at most 1000 entries.');
  const keys = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Each Collection variable must be an object.');
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    if (!key || key.length > 200) throw new Error('Collection variable names must contain 1 to 200 characters.');
    if (keys.has(key)) throw new Error(`Duplicate Collection variable: ${key}.`);
    keys.add(key);
    if (entry.value !== undefined && entry.value !== null && !['string', 'number', 'boolean'].includes(typeof entry.value)) throw new Error(`Collection variable “${key}” must have a scalar value.`);
    if (entry.description !== undefined && typeof entry.description !== 'string') throw new Error(`Collection variable “${key}” has an invalid description.`);
    return {
      key, value: String(entry.value ?? ''), enabled: entry.enabled !== false,
      secret: entry.secret === true,
      ...(entry.description !== undefined ? { description: entry.description } : {})
    };
  });
}

function locateItem(items, itemId, folderId = null) {
  for (let index = 0; index < (items || []).length; index++) {
    const item = items[index];
    if (item.id === itemId) return { items, index, item, folderId };
    if (Array.isArray(item.item)) {
      const nested = locateItem(item.item, itemId, item.id);
      if (nested) return nested;
    }
  }
  return null;
}

function findFolder(items, folderId) {
  const found = locateItem(items, folderId);
  return found && Array.isArray(found.item.item) ? found.item : null;
}

function containsItem(items, itemId) {
  return (items || []).some((item) => item.id === itemId || (Array.isArray(item.item) && containsItem(item.item, itemId)));
}

function updateScripts(target, body) {
  const keys = ['preRequest', 'tests'].filter((key) => Object.hasOwn(body, key));
  if (keys.some((key) => typeof body[key] !== 'string')) return false;
  for (const key of keys) target[key] = body[key];
  return true;
}

async function handleCollections({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'POST' && route === '/collections') {
    const body = await readJson(req);
    const collection = { id: id(), workspaceId, name: body.name || 'New Collection', items: [], variables: [], createdAt: now(), updatedAt: now() };
    await store.append(state.collections, collection);
    return sendJson(res, 201, collection);
  }
  if (req.method === 'DELETE' && route.startsWith('/collections/')) {
    const collectionId = route.split('/')[2];
    const exists = state.collections.some((item) => item.id === collectionId && item.workspaceId === workspaceId);
    if (!exists) return sendJson(res, 404, { error: 'Collection not found' });
    const collections = state.collections.filter(item => item.id !== collectionId || item.workspaceId !== workspaceId);
    await store.update(state, { collections });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'PATCH' && route.startsWith('/collections/')) {
    const collectionId = route.split('/')[2];
    const collection = store.collection(collectionId, workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
    const body = await readJson(req);
    const changes = { name: String(body.name || collection.name).trim(), updatedAt: now() };
    if (!updateScripts(changes, body)) return sendJson(res, 400, { error: 'Scripts must be strings.' });
    if (Object.hasOwn(body, 'variables')) {
      try { changes.variables = validateCollectionVariables(body.variables); }
      catch (error) { return sendJson(res, 400, { error: error.message }); }
      const source = collection.importSource || { info: {} };
      const { variable } = exportCollectionV21({ ...collection, ...changes });
      changes.importSource = { ...source, collection: { ...source.collection, variable } };
    }
    await store.update(collection, changes);
    return sendJson(res, 200, collection);
  }
}

async function createFolder(req, res, store, workspaceId) {
  const body = await readJson(req);
  const collection = store.collection(body.collectionId, workspaceId);
  if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
  const name = String(body.name || '').trim();
  if (!name) return sendJson(res, 400, { error: 'Folder name is required' });
  const parent = body.parentId ? findFolder(collection.items, body.parentId) : null;
  if (body.parentId && !parent) return sendJson(res, 404, { error: 'Parent folder not found' });
  const folder = { id: id(), name, item: [], createdAt: now(), updatedAt: now() };
  (parent?.item || collection.items).push(folder);
  collection.updatedAt = now();
  await store.save();
  return sendJson(res, 201, folder);
}

async function handleFolders({ req, res, route, store, workspaceId }) {
  if (req.method === 'POST' && route === '/folders') return createFolder(req, res, store, workspaceId);
  if ((req.method === 'PATCH' || req.method === 'PUT') && route.startsWith('/folders/')) {
    const [, , collectionId, folderId] = route.split('/');
    const collection = store.collection(collectionId, workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
    const folder = findFolder(collection.items, folderId);
    if (!folder) return sendJson(res, 404, { error: 'Folder not found' });
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (!updateScripts(folder, body)) return sendJson(res, 400, { error: 'Scripts must be strings.' });
    if (name) folder.name = name;
    folder.updatedAt = now(); collection.updatedAt = now();
    await store.save();
    return sendJson(res, 200, folder);
  }
  if (req.method === 'DELETE' && route.startsWith('/folders/')) {
    const [, , collectionId, folderId] = route.split('/');
    const collection = store.collection(collectionId, workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
    const found = locateItem(collection.items, folderId);
    if (!found || !Array.isArray(found.item.item)) return sendJson(res, 404, { error: 'Folder not found' });
    found.items.splice(found.index, 1);
    collection.updatedAt = now(); await store.save();
    return sendJson(res, 200, { ok: true });
  }
}

function moveDestination(body, source, sourceCollection, targetCollection) {
  const targetFolderId = body.targetFolderId || null;
  const targetFolder = targetFolderId ? findFolder(targetCollection.items, targetFolderId) : null;
  if (targetFolderId && !targetFolder) return { status: 404, error: 'Target folder not found' };
  if (sourceCollection === targetCollection && Array.isArray(source.item.item) && targetFolderId
    && (source.item.id === targetFolderId || containsItem(source.item.item, targetFolderId))) {
    return { status: 400, error: 'A folder cannot be moved into itself or a descendant' };
  }
  const targetItems = targetFolder?.item || targetCollection.items;
  const beforeItem = body.beforeItemId ? locateItem(targetCollection.items, body.beforeItemId) : null;
  if (body.beforeItemId && (!beforeItem || beforeItem.items !== targetItems)) {
    return { status: 404, error: 'Insertion target not found in the destination folder' };
  }
  return { targetItems, beforeItem, targetFolderId };
}

async function handleMove({ req, res, route, store, workspaceId }) {
  if (req.method === 'POST' && route === '/items/move') {
    const body = await readJson(req);
    const sourceCollectionId = body.sourceCollectionId || body.collectionId;
    const targetCollectionId = body.targetCollectionId || body.collectionId;
    const sourceCollection = store.collection(sourceCollectionId, workspaceId);
    const targetCollection = store.collection(targetCollectionId, workspaceId);
    if (!sourceCollection || !targetCollection) return sendJson(res, 404, { error: 'Collection not found' });
    const source = locateItem(sourceCollection.items, body.itemId);
    if (!source) return sendJson(res, 404, { error: 'Item not found' });
    const destination = moveDestination(body, source, sourceCollection, targetCollection);
    if (destination.error) return sendJson(res, destination.status, { error: destination.error });
    const { targetItems, beforeItem, targetFolderId } = destination;
    if (beforeItem?.item === source.item) {
      return sendJson(res, 200, { ok: true, itemId: source.item.id, sourceCollectionId, targetCollectionId, folderId: targetFolderId, index: source.index });
    }
    source.items.splice(source.index, 1);
    const targetIndex = beforeItem ? targetItems.indexOf(beforeItem.item) : targetItems.length;
    targetItems.splice(targetIndex < 0 ? targetItems.length : targetIndex, 0, source.item);
    source.item.updatedAt = now(); sourceCollection.updatedAt = now(); targetCollection.updatedAt = now();
    await store.save();
    return sendJson(res, 200, { ok: true, itemId: source.item.id, sourceCollectionId, targetCollectionId, folderId: targetFolderId, index: targetIndex < 0 ? targetItems.length - 1 : targetIndex });
  }
}

function presetOperation(method, presetId) {
  if (method === 'POST' && !presetId) return 'create';
  if (method === 'DELETE' && presetId) return 'remove';
  if (method === 'PUT' && presetId) return 'update';
}

async function handlePresets({ req, res, route, store, state, workspaceId }) {
  const presets = state.headerPresets ||= [];
  const presetId = route.slice('/header-presets/'.length);
  const index = presets.findIndex((item) => item.id === presetId && item.workspaceId === workspaceId);
  if (presetId && index < 0) return sendJson(res, 404, { error: 'Header preset not found.' });
  if (req.method === 'GET' && presetId) return sendJson(res, 200, presets[index]);
  const operation = presetOperation(req.method, presetId);
  if (!operation) return sendJson(res, 405, { error: 'Unsupported preset operation.' });
  let updated;
  if (operation !== 'remove') {
    const body = await readJson(req, 512 * 1024);
    try { updated = { id: presetId || id(), workspaceId, ...normalizeHeaderPreset(body) }; }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    if (presets.some((item) => item.workspaceId === workspaceId && item.id !== presetId && item.name.toLowerCase() === updated.name.toLowerCase())) {
      return sendJson(res, 409, { error: 'Choose a unique preset name.' });
    }
  }
  const next = presets.slice();
  if (operation === 'create') next.push(updated);
  else if (operation === 'remove') next.splice(index, 1);
  else next[index] = updated;
  try { await store.update(state, { headerPresets: next }); }
  catch (error) { return sendJson(res, 400, { error: error.message }); }
  return sendJson(res, operation === 'create' ? 201 : 200, updated || { ok: true });
}

async function saveRequest(store, collection, request, existing, destination) {
  const previous = existing?.items[existing.index];
  const previousUpdate = collection.updatedAt;
  if (existing && existing.items === destination) destination[existing.index] = request;
  else {
    if (existing) existing.items.splice(existing.index, 1);
    destination.push(request);
  }
  collection.updatedAt = now();
  try { await store.save(); }
  catch (error) {
    // A refused save (for example no OS keyring) must not leave the
    // unsaved request in memory and break every subsequent store write.
    const index = destination.indexOf(request);
    if (index >= 0) {
      destination.splice(index, 1);
      if (previous) existing.items.splice(existing.index, 0, previous);
      collection.updatedAt = previousUpdate;
    }
    throw error;
  }
}

async function deleteRequest(route, res, store, workspaceId) {
  const [, , collectionId, requestId] = route.split('/');
  const collection = store.collection(collectionId, workspaceId);
  if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
  const found = locateItem(collection.items, requestId);
  if (found && !Array.isArray(found.item.item)) found.items.splice(found.index, 1);
  collection.updatedAt = now();
  await store.save();
  return sendJson(res, 200, { ok: true });
}

function requestDestination(collection, existing, body) {
  const folderId = Object.hasOwn(body, 'folderId') ? body.folderId || null : existing?.folderId || null;
  const destination = folderId ? findFolder(collection.items, folderId)?.item : collection.items;
  return { folderId, destination };
}

async function handleRequests({ req, res, route, store, workspaceId, shared }) {
  if (req.method === 'POST' && route === '/requests') {
    const body = await readJson(req);
    if (body.gitRevision !== undefined && body.gitRevision !== shared.status(workspaceId)?.revision) {
      return sendJson(res, 409, { error: 'Git updated this workspace. Review the saved request before saving again.' });
    }
    const collection = store.collection(body.collectionId, workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
    const request = body.request || {};
    if (!updateScripts({}, request)) return sendJson(res, 400, { error: 'Scripts must be strings.' });
    request.id ||= id();
    request.name ||= request.url || 'Request';
    request.updatedAt = now();
    const existing = locateItem(collection.items, request.id);
    const { folderId, destination } = requestDestination(collection, existing, body);
    if (!destination) return sendJson(res, 404, { error: 'Folder not found' });
    try { await saveRequest(store, collection, request, existing, destination); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    return sendJson(res, 200, { ...request, folderId });
  }
  if (req.method === 'DELETE' && route.startsWith('/requests/')) return deleteRequest(route, res, store, workspaceId);
}

module.exports = { locateItem, handleCollections, handleFolders, handleMove, handlePresets, handleRequests };
