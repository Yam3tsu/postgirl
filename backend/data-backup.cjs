const { variableScope } = require('../renderer/exchange.js');
const { normalizeHeaderPreset } = require('./header-presets.cjs');
const { importCollectionV21 } = require('./collection.cjs');
const { importGlobals, isGlobalsV1, isGlobalsV2, mergeGlobalValues, ensureWorkspaceGlobals } = require('./globals.cjs');
const { id, now } = require('./store.cjs');

const MAX_COLLECTIONS = 200;
const MAX_ENVIRONMENTS = 500;
const MAX_SECTION_ITEMS = 5000;
const SUPPORTED_SECTIONS = new Set(['version', 'collections', 'environments', 'globals', 'headerPresets', 'requests', 'runsInfo', 'events']);
const OPTIONAL_ARRAY_SECTIONS = ['environments', 'headerPresets', 'requests', 'runsInfo', 'events'];

function isDataBackup(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.hasOwn(value, 'version') && Object.hasOwn(value, 'collections'));
}

function validateSectionArray(document, key, maximum = MAX_SECTION_ITEMS) {
  if (document[key] === undefined) return [];
  if (!Array.isArray(document[key])) throw new Error(`Data Backup section “${key}” must be an array.`);
  if (document[key].length > maximum) throw new Error(`Data Backup section “${key}” exceeds the ${maximum} item limit.`);
  return document[key];
}

function normalizeDumpGlobals(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SECTION_ITEMS) throw new Error('Data Backup section “globals” must be a bounded array.');
  if (value.length === 0) return [];
  const documents = isGlobalsV1(value) ? [value] : value;
  const values = [];
  for (const document of documents) {
    if (!isGlobalsV1(document) && !isGlobalsV2(document)) throw new Error('Data Backup contains an invalid Globals document.');
    values.push(...importGlobals(document));
    if (values.length > MAX_SECTION_ITEMS) throw new Error('Data Backup Globals exceed the item limit.');
  }
  return values;
}

function normalizeEnvironment(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)
    || typeof document.name !== 'string' || !document.name.trim() || !Array.isArray(document.values)) {
    throw new Error('Data Backup contains an invalid Environment.');
  }
  if (document.values.length > MAX_SECTION_ITEMS) throw new Error('A Data Backup Environment exceeds the item limit.');
  const seen = new Set();
  const values = document.values.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Data Backup Environment entries must be objects.');
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    if (!key || key.length > 200) throw new Error('Data Backup Environment keys must contain 1 to 200 characters.');
    if (seen.has(key)) throw new Error(`Data Backup Environment contains duplicate key “${key}”.`);
    seen.add(key);
    if (entry.value !== undefined && entry.value !== null && !['string', 'number', 'boolean'].includes(typeof entry.value)) {
      throw new Error(`Data Backup Environment value “${key}” must be scalar.`);
    }
    if (entry.type !== undefined && typeof entry.type !== 'string') throw new Error(`Data Backup Environment type for “${key}” is invalid.`);
    if (entry.description !== undefined && typeof entry.description !== 'string') throw new Error(`Data Backup Environment description for “${key}” is invalid.`);
    return {
      key, value: String(entry.value ?? ''), enabled: entry.enabled !== false && entry.disabled !== true,
      secret: entry.type === 'secret', ...(entry.type ? { type: entry.type } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.contentType !== undefined ? { contentType: String(entry.contentType) } : {})
    };
  });
  return { name: document.name.trim().slice(0, 200), values };
}

function getUnsupportedSections(document, presetCount) {
  const unsupported = [];
  const labels = {
    headerPresets: 'Header presets', requests: 'Standalone requests', runsInfo: 'Collection runs', events: 'Run events'
  };
  for (const key of OPTIONAL_ARRAY_SECTIONS) {
    const count = Array.isArray(document[key]) ? document[key].length - (key === 'headerPresets' ? presetCount : 0) : 0;
    if (count > 0 && labels[key]) unsupported.push({ section: key, label: labels[key], count });
  }
  for (const key of Object.keys(document)) {
    if (SUPPORTED_SECTIONS.has(key)) continue;
    const value = document[key];
    if (value === null || value === undefined || value === '' || Array.isArray(value) && value.length === 0) continue;
    unsupported.push({ section: key, label: `Unrecognized section: ${key}`, count: Array.isArray(value) ? value.length : 1 });
  }
  return unsupported;
}

function backupVariables(document) {
  const environments = [];
  const globals = normalizeDumpGlobals(document.globals);
  for (const raw of document.environments || []) {
    const isGlobal = raw && typeof raw === 'object' && !Array.isArray(raw)
      && (variableScope(raw) === 'globals' || /\s- globals$/i.test(String(raw.name || '')));
    if (isGlobal) {
      const globalDocument = { ...raw, variableScope: 'globals', name: raw.name || 'Globals' };
      globals.push(...importGlobals(globalDocument));
    } else environments.push(normalizeEnvironment(raw));
  }
  if (environments.length > MAX_ENVIRONMENTS) throw new Error(`Data Backup supports at most ${MAX_ENVIRONMENTS} Environments.`);
  if (globals.length > MAX_SECTION_ITEMS) throw new Error('Data Backup Globals exceed the item limit.');
  return { environments, globals };
}

function prepareDataBackup(document) {
  if (!isDataBackup(document) || document.version !== 1 || !Array.isArray(document.collections)) {
    throw new Error('JSON non riconosciuto come Data Backup v1.');
  }
  if (document.collections.length > MAX_COLLECTIONS) throw new Error(`Data Backup supports at most ${MAX_COLLECTIONS} Collections.`);
  for (const key of OPTIONAL_ARRAY_SECTIONS) validateSectionArray(document, key);
  const { environments, globals } = backupVariables(document);
  const headerPresets = [];
  for (const preset of document.headerPresets || []) {
    try { headerPresets.push(normalizeHeaderPreset(preset)); }
    catch { /* Invalid presets are counted individually in the import preview. */ }
  }
  const collections = document.collections.map((value) => importCollectionV21(value));
  return {
    collections,
    environments,
    globals,
    headerPresets,
    unsupported: getUnsupportedSections(document, headerPresets.length),
    counts: { collections: collections.length, environments: environments.length, globals: globals.length,
      ...(headerPresets.length ? { headerPresets: headerPresets.length } : {}) }
  };
}

function uniqueCollectionName(name, usedNames) {
  const base = String(name || 'Imported Collection').trim().slice(0, 200) || 'Imported Collection';
  if (!usedNames.has(base.toLocaleLowerCase())) {
    usedNames.add(base.toLocaleLowerCase());
    return base;
  }
  let suffix = ' (Imported)';
  let candidate = `${base.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
  let index = 2;
  while (usedNames.has(candidate.toLocaleLowerCase())) {
    suffix = ` (Imported ${index++})`;
    candidate = `${base.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
  }
  usedNames.add(candidate.toLocaleLowerCase());
  return candidate;
}

function summarizeDataBackup(document) {
  const prepared = prepareDataBackup(document);
  return { version: 1, counts: prepared.counts, unsupported: prepared.unsupported };
}

function importDataBackup(state, workspaceId, document) {
  const prepared = prepareDataBackup(document);
  const usedNames = new Set(state.collections.filter((item) => item.workspaceId === workspaceId).map((item) => String(item.name || '').toLocaleLowerCase()));
  let copiedCollections = 0;
  for (const collection of prepared.collections) {
    const originalName = collection.name;
    collection.name = uniqueCollectionName(collection.name, usedNames);
    if (collection.name !== originalName) {
      copiedCollections++;
      if (collection.importSource?.info) collection.importSource.info.name = collection.name;
    }
    collection.workspaceId = workspaceId;
  }
  const createdAt = now();
  const environments = prepared.environments.map((environment) => ({ id: id(), workspaceId, createdAt, ...environment }));
  const globalsRecord = ensureWorkspaceGlobals(state, workspaceId);
  if (prepared.globals.length) {
    globalsRecord.values = mergeGlobalValues(prepared.globals, globalsRecord.values);
    globalsRecord.updatedAt = createdAt;
  }
  state.headerPresets ||= [];
  const names = new Set(state.headerPresets.filter((preset) => preset.workspaceId === workspaceId).map((preset) => preset.name.toLocaleLowerCase()));
  for (const preset of prepared.headerPresets) {
    state.headerPresets.push({ id: id(), workspaceId, ...preset, name: uniqueCollectionName(preset.name, names) });
  }
  state.collections.push(...prepared.collections);
  state.environments.push(...environments);
  return {
    imported: { ...prepared.counts },
    copiedCollections,
    collectionIds: prepared.collections.map((item) => item.id),
    environmentIds: environments.map((item) => item.id),
    globalValues: globalsRecord.values,
    unsupported: prepared.unsupported
  };
}

module.exports = { isDataBackup, prepareDataBackup, summarizeDataBackup, importDataBackup, uniqueCollectionName };
