const { variableScope } = require('../renderer/exchange.js');
const { randomUUID } = require('node:crypto');

const MAX_VARIABLES = 1000;
const MAX_KEY_LENGTH = 200;

function isGlobalsV2(document) {
  return Boolean(document && typeof document === 'object' && !Array.isArray(document)
    && Object.hasOwn(document, 'values') && Array.isArray(document.values)
    && Object.hasOwn(document, 'name') && variableScope(document) === 'globals');
}

function isGlobalsV1(document) {
  return Array.isArray(document) && document.every((entry) => entry && typeof entry === 'object'
    && !Array.isArray(entry) && Object.hasOwn(entry, 'key') && Object.hasOwn(entry, 'value'));
}

function validateGlobalValue(entry, key) {
  if (entry.value !== undefined && entry.value !== null && !['string', 'number', 'boolean'].includes(typeof entry.value)) {
    throw new Error(`Global variable “${key}” must have a scalar value.`);
  }
  if (entry.type !== undefined && typeof entry.type !== 'string') throw new Error(`Global variable “${key}” has an invalid type.`);
  if (entry.contentType !== undefined && typeof entry.contentType !== 'string') throw new Error(`Global variable “${key}” has an invalid content type.`);
  if (entry.description !== undefined && typeof entry.description !== 'string') throw new Error(`Global variable “${key}” has an invalid description.`);
}

function normalizeGlobalsValues(values) {
  if (!Array.isArray(values) || values.length > MAX_VARIABLES) {
    throw new Error(`Globals must contain at most ${MAX_VARIABLES} variables.`);
  }
  const seen = new Set();
  const result = [];
  for (const entry of values) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Each Global variable must be an object.');
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    if (!key || key.length > MAX_KEY_LENGTH) throw new Error(`Global variable names must contain 1 to ${MAX_KEY_LENGTH} characters.`);
    if (seen.has(key)) continue;
    seen.add(key);
    validateGlobalValue(entry, key);
    result.push({
      key,
      value: String(entry.value ?? ''),
      type: entry.type || 'default',
      enabled: entry.enabled !== false,
      secret: entry.type === 'secret' || entry.secret === true,
      ...(entry.contentType !== undefined ? { contentType: entry.contentType } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {})
    });
  }
  return result;
}

function importGlobals(document) {
  if (!isGlobalsV1(document) && !isGlobalsV2(document)) {
    throw new Error('JSON non riconosciuto come Globals v1 o v2.');
  }
  return normalizeGlobalsValues(isGlobalsV1(document) ? document : document.values);
}

function mergeGlobalValues(incoming, existing) {
  const merged = [];
  const seen = new Set();
  for (const entry of [...incoming, ...existing]) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    merged.push(entry);
  }
  return merged;
}

function createWorkspaceGlobals(workspaceId) {
  return { id: randomUUID(), workspaceId, values: [] };
}

function ensureWorkspaceGlobals(state, workspaceId) {
  state.globals ||= [];
  let record = state.globals.find((item) => item.workspaceId === workspaceId);
  if (!record) {
    record = createWorkspaceGlobals(workspaceId);
    state.globals.push(record);
  }
  record.values ||= [];
  return record;
}

function exportGlobals(record, workspace) {
  const values = (record?.values || []).map((item) => ({
    key: item.key,
    value: item.value ?? '',
    type: item.secret || item.type === 'secret' ? 'secret' : (item.type || 'default'),
    enabled: item.enabled !== false,
    ...(item.contentType !== undefined ? { contentType: item.contentType } : {}),
    ...(item.description !== undefined ? { description: item.description } : {})
  }));
  return {
    id: record?.id,
    name: `${workspace?.name || 'My Workspace'} Globals`,
    values,
    variableScope: 'globals',
    exportedAt: new Date().toISOString(),
    exportedUsing: `Postgirl/${require('../package.json').version}`
  };
}

function globalVariablesMap(state, workspaceId = state.activeWorkspaceId) {
  const record = (state.globals || []).find((item) => item.workspaceId === workspaceId);
  return Object.fromEntries((record?.values || [])
    .filter((item) => item.enabled !== false)
    .map((item) => [item.key, item.value]));
}

module.exports = {
  MAX_VARIABLES,
  isGlobalsV1,
  isGlobalsV2,
  normalizeGlobalsValues,
  importGlobals,
  mergeGlobalValues,
  createWorkspaceGlobals,
  ensureWorkspaceGlobals,
  exportGlobals,
  globalVariablesMap
};
