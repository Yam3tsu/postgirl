const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { scanSecrets } = require('./secrets.cjs');

const README = '# Postgirl workspace\n\nThis repository is managed by Postgirl. Do not edit its files manually.\n\nClone the repository and open its folder from Git workspaces in Postgirl.\n';
const FORMAT = 'postgirl-workspace';
const INVALID = 'This repository is not a Postgirl workspace.';
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 20000;
const CREDENTIALS = 'Possible credentials in the workspace. Replace them with local variables before sharing.';
const sections = {
  environments: 'environments', flows: 'flows', apiSpecs: 'api-specs', headerPresets: 'header-presets',
  history: 'history', runnerRuns: 'runner-runs', performanceRuns: 'performance-runs'
};
const scopes = ['collections', 'globals', ...Object.keys(sections)];
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
function requireFormat(valid) { if (!valid) throw new Error(INVALID); }
function key(id) {
  requireFormat(typeof id === 'string' && id.length > 0 && id.length <= 512);
  // Keep UUIDs legible and avoid reserved filenames or path separators on Windows.
  return /^[a-z0-9_-]{1,80}$/.test(id) && !/^(?:con|nul|prn|aux|com\d|lpt\d)$/.test(id)
    ? id : '~' + createHash('sha256').update(id).digest('hex');
}
function cleanRecord(record) {
  const { workspaceId, ...fields } = record;
  return fields;
}

const privateKey = /password|passphrase|authorization|cookie|secret|token|api[-_]?key|client[-_]?key|private[-_]?key|clientCertificate|accessKey|authKey|^username$/i;
const template = /^\s*(?:\w+\s+)?\{\{[^{}]+\}\}\s*$/;
function checkUrl(value) {
  const address = value.split('#', 1)[0];
  const userInfo = address.match(/^(?:[a-z][\w+.-]*:)?\/\/([^/?#]+)@/i)?.[1];
  if (userInfo && !userInfo.split(':').every(part => template.test(part))) throw new Error(CREDENTIALS);
  const query = address.indexOf('?');
  if (query < 0) return;
  for (const [key, field] of new URLSearchParams(address.slice(query + 1))) {
    if (field && privateKey.test(key) && !template.test(field)) throw new Error(CREDENTIALS);
  }
}
function localValue(parent, name, value, context) {
  if (value == null || value === '' || object(value) || Array.isArray(value) || template.test(value)) return false;
  if (name === 'value' && (parent.secret || parent.type === 'secret' || privateKey.test(parent.key)
    || context === 'auth' && /^(?:value|key|id|clientId)$/.test(parent.key))) return true;
  return typeof value === 'string' && (privateKey.test(name) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value));
}

// A null slot is local to each clone. Preserve a matching local value when
// applying an unrelated upstream change, without exporting it to Git.
function project(value, previous, restoring = false, context = '', depth = 0) {
  requireFormat(depth < 100);
  if (Array.isArray(value)) {
    const byKey = new Map((Array.isArray(previous) ? previous : []).filter(object).map(row => [row.id ?? row.key, row]));
    return value.map((child, index) => project(child, child?.id || child?.key ? byKey.get(child.id ?? child.key) : previous?.[index], restoring, context, depth + 1));
  }
  if (!object(value)) return value;
  const result = {};
  for (const [name, field] of Object.entries(value)) {
    requireFormat(!['__proto__', 'constructor', 'prototype'].includes(name));
    requireFormat(!/^(?:encryptedValue|encryptedHeaders|(?:[a-z][a-z0-9]*Source|username|password|source)Encrypted)$/.test(name));
    if (typeof field === 'string' && /^(?:url|raw|requestUrl)$/i.test(name)) checkUrl(field);
    const old = previous?.[name];
    if (restoring && field === null && localValue(value, name, old, context)) result[name] = old;
    else if (localValue(value, name, field, context)) result[name] = null;
    else result[name] = project(field, old, restoring, name === 'auth' ? 'auth' : context, depth + 1);
  }
  return result;
}

function snapshot(state, workspaceId, repositoryId = workspaceId, raw = false) {
  const ws = state.workspaces.find(item => item.id === workspaceId);
  if (!ws) throw new Error('Workspace no longer exists.');
  const own = name => (state[name] || []).filter(record => record.workspaceId === workspaceId);
  const files = {
    'workspace.json': { format: FORMAT, version: 1, id: repositoryId, name: ws.name, createdAt: ws.createdAt },
    'globals.json': cleanRecord(own('globals')[0])
  };
  function add(file, record) {
    if (Object.hasOwn(files, file)) throw new Error('Duplicate workspace record. Check the item IDs.');
    files[file] = record;
  }
  own('collections').forEach((collection, position) => {
    const root = 'collections/' + key(collection.id) + '/';
    const { items, ...metadata } = cleanRecord(collection);
    add(root + 'collection.json', { position, collection: metadata });
    function walk(items, parentId, depth) {
      requireFormat(depth < 70);
      items.forEach((entry, position) => {
        const location = { parentId, position };
        if (Array.isArray(entry.item)) {
          const { item, ...folder } = entry;
          add(root + 'folders/' + key(entry.id) + '.json', { ...location, folder });
          walk(item, entry.id, depth + 1);
        } else add(root + 'requests/' + key(entry.id) + '.json', { ...location, request: entry });
      });
    }
    walk(items, null, 0);
  });
  for (const [name, directory] of Object.entries(sections)) {
    own(name).forEach((record, position) => {
      const row = cleanRecord(record);
      const ordered = !['history', 'runnerRuns', 'performanceRuns'].includes(name);
      add(directory + '/' + key(row.id) + '.json', ordered ? { position, record: row } : { record: row });
    });
  }
  const normalized = JSON.parse(JSON.stringify(files));
  return raw ? normalized : project(normalized);
}

function pairs(value) {
  return Array.isArray(value) && value.every(row => object(row) && typeof row.key === 'string');
}
function checkRequest(record) {
  requireFormat(object(record) && typeof record.url === 'string' && (record.method === undefined || typeof record.method === 'string')
    && (record.headers == null || object(record.headers)) && (record.query == null || pairs(record.query))
    && (record.bodyData == null || pairs(record.bodyData)) && (record.variables == null || pairs(record.variables))
    && (record.auth == null || (object(record.auth) && (record.auth.values == null || pairs(record.auth.values)))));
}
function registerCollection({ doc, slug, leaf, positioned, workspaceId, data, collections }) {
  requireFormat(object(doc.collection) && key(doc.collection.id) === slug && !leaf && typeof doc.collection.name === 'string');
  requireFormat(doc.collection.variables == null || pairs(doc.collection.variables));
  const collection = positioned({ ...doc.collection, workspaceId, items: [] }, doc.position);
  data.collections.push(collection);
  collections.set(slug, { collection, nodes: new Map() });
}

function registerCollectionItem({ collections, slug, kind, doc, leaf, positioned }) {
  const group = collections.get(slug);
  const folder = kind === 'folders';
  const record = folder ? doc.folder : doc.request;
  requireFormat(group && (folder || kind === 'requests') && object(record) && !Object.hasOwn(record, 'item')
    && key(record.id) + '.json' === leaf && !group.nodes.has(record.id)
    && (doc.parentId === null || typeof doc.parentId === 'string'));
  if (!folder) checkRequest(record);
  group.nodes.set(record.id, { parent: doc.parentId, item: positioned(folder ? { ...record, item: [] } : record, doc.position) });
}

function registerRecord({ byDirectory, directory, kind, doc, slug, workspaceId, positioned, data }) {
  const name = byDirectory.get(directory);
  requireFormat(name && !kind && object(doc.record) && key(doc.record.id) + '.json' === slug);
  const item = { ...doc.record, workspaceId };
  if (name === 'environments') requireFormat(!item.builtIn && pairs(item.values));
  if (name === 'flows') requireFormat(Array.isArray(item.steps));
  if (name === 'headerPresets') requireFormat(pairs(item.headers));
  if (name === 'apiSpecs') requireFormat(typeof item.source === 'string');
  if (name === 'history') {
    requireFormat(typeof item.method === 'string' && typeof item.url === 'string');
    if (item.method === 'gRPC') requireFormat(object(item.request?.grpc));
    else checkRequest(item.request);
  }
  if (['history', 'runnerRuns', 'performanceRuns'].includes(name)) requireFormat(typeof item.createdAt === 'string');
  else positioned(item, doc.position);
  data[name].push(item);
}

function assembleCollections(collections, order) {
  for (const { collection, nodes } of collections.values()) {
    for (const { item, parent } of nodes.values()) {
      const target = parent === null ? collection.items : nodes.get(parent)?.item.item;
      requireFormat(Array.isArray(target));
      target.push(item);
    }
    let count = 0;
    function sort(items, depth) {
      requireFormat(depth < 70);
      items.sort(order);
      for (const item of items) { count++; if (item.item) sort(item.item, depth + 1); }
    }
    sort(collection.items, 0);
    requireFormat(count === nodes.size);
  }
}

function decode(files, workspaceId, previous) {
  const manifest = files['workspace.json'];
  requireFormat(manifest?.format === FORMAT && manifest.version === 1 && key(manifest.id)
    && typeof manifest.name === 'string' && manifest.name.trim() && typeof manifest.createdAt === 'string');
  requireFormat(object(files['globals.json']) && pairs(files['globals.json'].values) && key(files['globals.json'].id));
  const data = Object.fromEntries(scopes.map(name => [name, []]));
  const docs = project(files, previous, true);
  data.globals.push({ ...docs['globals.json'], workspaceId });
  const collections = new Map();
  const byDirectory = new Map(Object.entries(sections).map(([name, dir]) => [dir, name]));
  const positions = new Map();
  const order = (a, b) => positions.get(a) - positions.get(b) || (a.id < b.id ? -1 : 1);
  const positioned = (entry, position) => {
    requireFormat(Number.isSafeInteger(position) && position >= 0);
    positions.set(entry, position);
    return entry;
  };
  for (const [filename, doc] of Object.entries(docs).sort(([a], [b]) => a < b ? -1 : 1)) {
    if (filename === 'workspace.json' || filename === 'globals.json') continue;
    const [directory, slug, kind, leaf] = filename.split('/');
    requireFormat(object(doc));
    if (directory === 'collections') {
      if (kind === 'collection.json') {
        registerCollection({ doc, slug, leaf, positioned, workspaceId, data, collections });
      } else {
        registerCollectionItem({ collections, slug, kind, doc, leaf, positioned });
      }
      continue;
    }
    registerRecord({ byDirectory, directory, kind, doc, slug, workspaceId, positioned, data });
  }
  assembleCollections(collections, order);
  for (const name of scopes) {
    if (['history', 'runnerRuns', 'performanceRuns'].includes(name)) {
      data[name].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || order(a, b));
    } else data[name].sort(order);
  }
  return data;
}

function validate(files) {
  requireFormat(Object.keys(files).length <= MAX_FILES);
  let bytes = Buffer.byteLength(README);
  for (const doc of Object.values(files)) {
    bytes += Buffer.byteLength(JSON.stringify(doc, null, 2)) + 1;
    requireFormat(bytes <= MAX_BYTES);
  }
  const id = files['workspace.json']?.id;
  const data = decode(files, id);
  const canonical = snapshot({ ...data, workspaces: [files['workspace.json']] }, id);
  // Concurrent insertions may have the same ordering hint. Normalize ties on read.
  for (const [file, doc] of Object.entries(canonical)) {
    if (Object.hasOwn(doc, 'position')) doc.position = files[file]?.position;
  }
  requireFormat(same(files, canonical));
  for (const doc of Object.values(files)) {
    if (scanSecrets({ collections: [{ items: [doc] }] }).length) throw new Error(CREDENTIALS);
  }
}

function install(state, workspaceId, files) {
  const workspace = state.workspaces.find(item => item.id === workspaceId);
  const previous = workspace ? snapshot(state, workspaceId, workspaceId, true) : undefined;
  const data = decode(files, workspaceId, previous);
  const metadata = files['workspace.json'];
  if (workspace) Object.assign(workspace, { name: metadata.name, createdAt: metadata.createdAt });
  else state.workspaces.push({ id: workspaceId, name: metadata.name, createdAt: metadata.createdAt });
  for (const scope of scopes) {
    state[scope] = [...(state[scope] || []).filter(item => item.workspaceId !== workspaceId), ...data[scope]];
  }
  if (state.activeWorkspaceId === workspaceId && !data.environments.some(env => env.id === state.activeEnvironmentId)) {
    state.activeEnvironmentId = null;
  }
}

module.exports = { snapshot, validate, install, decode, scopes, README, FORMAT, INVALID, MAX_BYTES, MAX_FILES };
