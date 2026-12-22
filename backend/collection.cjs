const { id, now } = require('./store.cjs');
const COLLECTION_SCHEMA = 'urn:postgirl:collection/v2.1.0/collection.json';

function flattenItems(items, prefix = []) {
  const out = [];
  for (const item of items || []) {
    const next = [...prefix, item.name || ''];
    if (item.item) out.push(...flattenItems(item.item, next));
    else out.push({ ...item, displayPath: next.join(' / ') });
  }
  return out;
}

function preservedSource(item) {
  const source = structuredClone(item);
  delete source.item;
  if (source.request?.body?.mode === 'raw') delete source.request.body.raw;
  if (Array.isArray(source.response)) {
    source.response = source.response.map((response) => {
      const copy = { ...response };
      delete copy.body;
      return copy;
    });
  }
  return source;
}

function scriptFields(events) {
  function read(listen) {
    const event = Array.isArray(events) && events.find((entry) => entry?.listen === listen && !entry.disabled && !entry.script?.disabled);
    const exec = event?.script?.exec;
    return Array.isArray(exec) ? exec.join('\n') : typeof exec === 'string' ? exec : '';
  }
  return { preRequest: read('prerequest'), tests: read('test') };
}

function scriptEvents(source, current) {
  const events = Array.isArray(source.event) ? structuredClone(source.event) : [];
  const previous = scriptFields(events);
  for (const [listen, key] of [['prerequest', 'preRequest'], ['test', 'tests']]) {
    const value = current[key];
    if (value === undefined || value === previous[key]) continue;
    const event = events.find((entry) => entry?.listen === listen && !entry.disabled && !entry.script?.disabled);
    const script = { ...event?.script, type: event?.script?.type || 'text/javascript', exec: value.split('\n') };
    if (event) event.script = script;
    else events.push({ listen, script });
  }
  return events.length ? { event: events } : {};
}

const AUTH_FIELDS = new Map([
  ['bearer', ['token']],
  ['basic', ['username', 'password']],
  ['apikey', ['key', 'value', 'in']],
  ['awsv4', ['accessKey', 'secretKey', 'sessionToken', 'region', 'service', 'addAuthDataToQuery']],
  ['edgegrid', ['accessToken', 'clientToken', 'clientSecret', 'nonce', 'timestamp', 'baseURL', 'headersToSign', 'maxBodySize']],
  ['hawk', ['authId', 'authKey', 'algorithm', 'timestamp', 'nonce', 'includePayloadHash', 'delegation', 'app', 'extraData', 'user']],
  ['oauth1', ['consumerKey', 'consumerSecret', 'token', 'tokenSecret', 'signatureMethod', 'timestamp', 'nonce', 'version', 'realm', 'callback', 'verifier', 'privateKey', 'includeBodyHash', 'addParamsToHeader', 'addEmptyParamsToSign', 'disableHeaderEncoding']],
  ['digest', ['username', 'password', 'realm', 'nonce', 'algorithm', 'qop', 'nonceCount', 'clientNonce', 'opaque', 'disableRetryRequest']],
  ['jwt', ['algorithm', 'secret', 'privateKey', 'isSecretBase64Encoded', 'header', 'payload', 'addTokenTo', 'headerPrefix', 'queryParamKey']]
]);

function localAuthKey(type, field) {
  return type === 'apikey' && field === 'in' ? 'addTo' : field;
}

function parseCollectionAuth(source) {
  const type = source?.type;
  if (!AUTH_FIELDS.has(type)) return { type: 'none', values: [] };
  const entries = Array.isArray(source[type]) ? source[type] : [];
  const values = AUTH_FIELDS.get(type).map((field) => {
    let value = entries.find((entry) => entry.key === field)?.value ?? '';
    if (type === 'jwt' && ['header', 'payload'].includes(field) && value && typeof value === 'object') value = JSON.stringify(value);
    if (type === 'apikey' && field === 'in') value = value === 'query' ? 'query' : 'header';
    return { key: localAuthKey(type, field), value };
  });
  return { type, values };
}

// Keep template braces intact until the selected scopes have been interpolated.
function parseCollectionUrl(source) {
  if (typeof source === 'string') return { url: source, query: [] };
  const query = Array.isArray(source?.query) ? source.query.filter(Boolean).map((entry) => ({
    key: String(entry.key ?? ''), value: String(entry.value ?? ''), enabled: entry.disabled !== true
  })) : [];
  let url = String(source?.raw || '');
  if (!url && source?.host) {
    const host = Array.isArray(source.host) ? source.host.join('.') : String(source.host);
    const protocol = source.protocol ? String(source.protocol).replace(/:$/, '') + '://' : '';
    const path = Array.isArray(source.path) ? source.path.map((part) => part?.value ?? part).join('/') : String(source.path || '');
    url = protocol + host + (source.port ? ':' + source.port : '')
      + (path ? '/' + path.replace(/^\//, '') : '') + (source.hash ? '#' + source.hash : '');
  }
  if (query.length) url = url.replace(/^([^?#]*)[?][^#]*/, '$1');
  return { url, query };
}

function importRequestBody(request) {
  let body = '';
  let bodyMode = request.body?.mode === 'urlencoded' ? 'urlencoded' : request.body?.mode === 'formdata' ? 'formdata' : 'raw';
  let bodyData = [];
  if (request.body?.mode === 'raw') body = request.body.raw || '';
  if (request.body?.mode === 'urlencoded') bodyData = (request.body.urlencoded || []).map((entry) => ({ key: String(entry.key || ''), value: String(entry.value ?? ''), type: 'text', enabled: entry.disabled !== true }));
  if (request.body?.mode === 'formdata') bodyData = (request.body.formdata || []).map((entry) => ({
    key: String(entry.key || ''), value: String(entry.value ?? ''), type: entry.type === 'file' ? 'file' : 'text',
    filename: Array.isArray(entry.src) ? String(entry.src[0] || '') : String(entry.src || ''), enabled: entry.disabled !== true
  }));
  const graphql = request.body?.mode === 'graphql'
    ? { query: request.body.graphql?.query || '', variables: JSON.parse(request.body.graphql?.variables || '{}') }
    : null;
  return { bodyMode, body, bodyData, graphql };
}

function importSupport(sourceAuth, request) {
  const auth = parseCollectionAuth(sourceAuth);
  const authUnsupported = Boolean(sourceAuth?.type && !AUTH_FIELDS.has(sourceAuth.type) && !['noauth', 'none'].includes(sourceAuth.type));
  const supportedBodyModes = ['raw', 'urlencoded', 'formdata', 'graphql'];
  const bodyUnsupported = Boolean(request.body?.mode && !supportedBodyModes.includes(request.body.mode));
  return { auth, authUnsupported, bodyUnsupported };
}

function importExamples(item) {
  const examples = (item.response || []).map((response, index) => ({
    id: id(), name: response.name || `Example ${index + 1}`, status: response.code || 200,
    headers: Object.fromEntries((response.header || []).map((header) => [header.key, header.value])), body: response.body || ''
  }));
  return examples;
}

function importItem(item, inheritedAuth) {
  if (Array.isArray(item.item)) return { id: id(), name: item.name || 'Folder', ...scriptFields(item.event), importSource: preservedSource(item), item: item.item.map((child) => importItem(child, item.auth || inheritedAuth)) };
  const request = typeof item.request === 'string' ? { url: item.request } : item.request || {};
  const sourceAuth = request.auth || inheritedAuth;
  const { url, query } = parseCollectionUrl(request.url);
  const headers = Object.fromEntries((request.header || []).filter((h) => !h.disabled).map((h) => [h.key, h.value]));
  const { bodyMode, body, bodyData, graphql } = importRequestBody(request);
  const { auth, authUnsupported, bodyUnsupported } = importSupport(sourceAuth, request);
  const examples = importExamples(item);
  return {
    id: id(), name: item.name || url || 'Request', method: request.method || 'GET', url,
    query, headers, bodyMode, body, bodyData, graphql, auth, ...scriptFields(item.event),
    disableCookies: item.protocolProfileBehavior?.disableCookies === true,
    followRedirects: item.protocolProfileBehavior?.followRedirects !== false,
    importSource: preservedSource(item), importAuthUnsupported: authUnsupported, importAuthInherited: !request.auth, importBodyUnsupported: bodyUnsupported,
    ...(examples.length ? { mock: { ...examples[0], examples, selectedExampleId: examples[0].id } } : {}),
    updatedAt: now()
  };
}

function exportItemAuth(item, sourceRequest) {
  const auth = item.importAuthUnsupported && !item.importAuthChanged && item.auth?.type === 'none'
    ? sourceRequest.auth
    : item.importAuthInherited && !item.importAuthChanged ? undefined
    : AUTH_FIELDS.has(item.auth?.type)
      ? mergeSupportedAuth(sourceRequest.auth, item.auth)
      : item.auth?.type === 'none' && !item.importAuthChanged && ['noauth', 'none'].includes(sourceRequest.auth?.type)
        ? structuredClone(sourceRequest.auth)
        : { type: 'noauth' };
  return auth;
}

function exportRequestTarget(sourceRequest, item, auth) {
  const headers = mergeCollectionHeaders(sourceRequest.header, item.headers || {});
  const sourceUrl = sourceRequest.url;
  const query = mergeCollectionQuery(sourceUrl?.query, item.query || []);
  const url = typeof sourceUrl === 'object' && sourceUrl
    ? { ...sourceUrl, raw: item.url || '', query }
    : { raw: item.url || '', query };
  const request = {
    ...sourceRequest,
    method: item.method || 'GET',
    header: headers,
    url,
    ...(auth !== undefined ? { auth } : {})
  };
  return request;
}

function preserveUnsupportedBody(item) {
  return item.importBodyUnsupported && !item.importBodyChanged && item.bodyMode === 'raw' && !item.body;
}

function exportRequestBody(item, request, sourceRequest) {
  if (preserveUnsupportedBody(item)) request.body = structuredClone(sourceRequest.body);
  else if (item.graphql) request.body = { ...sourceRequest.body, mode: 'graphql', graphql: { ...sourceRequest.body?.graphql, query: item.graphql.query || '', variables: JSON.stringify(item.graphql.variables || {}) } };
  else if (item.bodyMode === 'urlencoded') request.body = { ...sourceRequest.body, mode: 'urlencoded', urlencoded: mergeCollectionQuery(sourceRequest.body?.urlencoded, item.bodyData || []) };
  else if (item.bodyMode === 'formdata') request.body = { ...sourceRequest.body, mode: 'formdata', formdata: mergeCollectionForm(sourceRequest.body?.formdata, item.bodyData || []) };
  else if (item.bodyMode === 'raw' && (sourceRequest.body || item.body)) request.body = { ...sourceRequest.body, mode: 'raw', raw: item.body || '' };
  else if (item.body) request.body = { ...sourceRequest.body, mode: item.bodyMode || 'raw', raw: item.body };
  else if (sourceRequest.body) request.body = structuredClone(sourceRequest.body);
}

function exportExamples(item, source) {
  const examples = Array.isArray(item.mock?.examples) && item.mock.examples.length ? item.mock.examples : item.mock ? [item.mock] : [];
  const response = examples.map((example, index) => ({
    ...(source.response?.[index] || {}),
    name: example.name || `Example ${index + 1}`, code: example.status || 200, status: String(example.status || 200),
    header: Object.entries(example.headers || {}).map(([key, value]) => ({ key, value: String(value) })),
    body: example.body || ''
  }));
  return response;
}

function exportProtocolProfile(source, item) {
  const sourceProfile = source.protocolProfileBehavior;
  const protocolProfileBehavior = sourceProfile && typeof sourceProfile === 'object' ? structuredClone(sourceProfile) : {};
  if (item.followRedirects === false || Object.hasOwn(protocolProfileBehavior, 'followRedirects')) {
    protocolProfileBehavior.followRedirects = item.followRedirects !== false;
  }
  if (item.disableCookies === true || Object.hasOwn(protocolProfileBehavior, 'disableCookies')) {
    protocolProfileBehavior.disableCookies = item.disableCookies === true;
  }
  return { sourceProfile, protocolProfileBehavior };
}

function exportItem(item) {
  const source = structuredClone(item.importSource || {});
  if (Array.isArray(item.item)) return { ...source, ...scriptEvents(source, item), name: item.name, item: item.item.map(exportItem) };
  const sourceRequest = typeof source.request === 'string' ? { url: source.request } : source.request || {};
  const auth = exportItemAuth(item, sourceRequest);
  const request = exportRequestTarget(sourceRequest, item, auth);
  exportRequestBody(item, request, sourceRequest);
  const response = exportExamples(item, source);
  const { sourceProfile, protocolProfileBehavior } = exportProtocolProfile(source, item);
  return {
    ...source, name: item.name || 'Request', request, response,
    ...(sourceProfile || item.disableCookies === true || item.followRedirects === false ? { protocolProfileBehavior } : {}),
    ...scriptEvents(source, item)
  };
}

function parseJwtField(type, key, value) {
  if (type === 'jwt' && ['header', 'payload'].includes(key) && typeof value === 'string') {
    try { value = JSON.parse(value); } catch { /* Keep malformed JSON visible for the caller to repair. */ }
  }
  return value;
}

function mergeSupportedAuth(sourceAuth, currentAuth) {
  const type = currentAuth.type;
  const property = type;
  const keys = AUTH_FIELDS.get(type);
  const sourceValues = Array.isArray(sourceAuth?.[property]) ? sourceAuth[property] : [];
  const valueFor = (key) => {
    let value = currentAuth.values?.find((entry) => entry.key === localAuthKey(type, key))?.value;
    if (type === 'apikey' && key === 'in') return value === 'query' ? 'query' : 'header';
    value = parseJwtField(type, key, value);
    if (sourceValues.find((entry) => entry.key === key)?.type === 'boolean') return value === true || String(value) === 'true';
    if (type === 'jwt' && ['header', 'payload'].includes(key) && value && typeof value === 'object') return value;
    if (type === 'edgegrid' && key === 'maxBodySize' && value !== '' && Number.isFinite(Number(value))) return Number(value);
    return String(value ?? '');
  };
  const originalValueFor = (key) => sourceValues.find((entry) => entry.key === key)?.value
    ?? (type === 'apikey' && key === 'in' ? 'header' : '');
  const comparable = (key, value) => type === 'jwt' && ['header', 'payload'].includes(key) && value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  if (sourceAuth?.type === type && keys.every((key) => comparable(key, valueFor(key)) === comparable(key, originalValueFor(key)))) return structuredClone(sourceAuth);

  const merged = sourceAuth?.type === type ? structuredClone(sourceAuth) : { type };
  const present = new Set();
  merged[property] = sourceValues.map((entry) => {
    if (!keys.includes(entry.key)) return structuredClone(entry);
    if (present.has(entry.key)) return structuredClone(entry);
    present.add(entry.key);
    return { ...structuredClone(entry), value: valueFor(entry.key) };
  });
  for (const key of keys) if (!present.has(key)) merged[property].push({ key, value: valueFor(key) });
  return merged;
}

function mergeCollectionHeaders(source, current) {
  const sourceHeaders = source || [];
  const originalValues = {};
  for (const header of sourceHeaders) if (!header.disabled && header.key) originalValues[header.key] = String(header.value ?? '');
  const currentValues = Object.fromEntries(Object.entries(current).map(([key, value]) => [key, String(value)]));
  const sameKeys = Object.keys(originalValues).length === Object.keys(currentValues).length
    && Object.keys(originalValues).every((key) => Object.hasOwn(currentValues, key));
  if (sameKeys && Object.entries(originalValues).every(([key, value]) => currentValues[key] === value)) return structuredClone(sourceHeaders);
  const lastIndex = new Map();
  sourceHeaders.forEach((header, index) => { if (!header.disabled && header.key) lastIndex.set(header.key, index); });
  const result = sourceHeaders.flatMap((original, index) => {
    if (original.disabled) return [structuredClone(original)];
    if (!Object.hasOwn(currentValues, original.key)) return [];
    if (lastIndex.get(original.key) !== index) return [structuredClone(original)];
    return [{ ...original, key: original.key, value: currentValues[original.key] }];
  });
  for (const [key, value] of Object.entries(currentValues)) if (!lastIndex.has(key)) result.push({ key, value });
  return result;
}

function mergeCollectionQuery(source, current) {
  const unused = (source || []).map((item) => structuredClone(item));
  return current.map((entry) => {
    const index = unused.findIndex((item) => String(item.key || '') === String(entry.key || '') && String(item.value ?? '') === String(entry.value ?? ''));
    const original = index >= 0 ? unused.splice(index, 1)[0] : {};
    return { ...original, key: String(entry.key || ''), value: String(entry.value ?? ''), disabled: entry.enabled === false || entry.disabled === true };
  });
}

function mergeCollectionForm(source, current) {
  const unused = (source || []).map((item) => structuredClone(item));
  return current.map((entry) => {
    const index = unused.findIndex((item) => String(item.key || '') === String(entry.key || ''));
    const original = index >= 0 ? unused.splice(index, 1)[0] : {};
    return entry.type === 'file'
      ? { ...original, key: entry.key, type: 'file', src: entry.filename || '', disabled: entry.enabled === false }
      : { ...original, key: entry.key, type: 'text', value: entry.value || '', disabled: entry.enabled === false };
  });
}

function exportCollectionV21(collection) {
  const sourceInfo = { ...collection.importSource?.info };
  // Retire identifiers tied to a previous schema host. Keep custom metadata.
  const producer = /^https?:\/\/schema\.get([a-z0-9]+)\.com\/json\/collection\//i.exec(sourceInfo.schema)?.[1];
  if (producer) {
    delete sourceInfo['_' + producer + '_id'];
    delete sourceInfo['_' + producer + '_exporter_id'];
  }
  const sourceCollection = collection.importSource?.collection || {};
  return {
    ...sourceCollection, ...scriptEvents(sourceCollection, collection),
    info: {
      ...sourceInfo,
      id: collection.id,
      name: collection.name,
      schema: COLLECTION_SCHEMA
    },
    ...(Array.isArray(collection.variables) ? { variable: mergeCollectionVariables(sourceCollection.variable, collection.variables) } : {}),
    item: (collection.items || []).map(exportItem)
  };
}

function importCollectionV21(value) {
  const collection = value.collection || value;
  if (!collection.info?.name || !Array.isArray(collection.item)) throw new Error('JSON non riconosciuto come Collection v2.1.');
  const sourceCollection = structuredClone(collection);
  delete sourceCollection.info; delete sourceCollection.item;
  const variables = Array.isArray(collection.variable) ? collection.variable.map((entry) => ({
    key: String(entry.key || ''), value: String(entry.value ?? ''), enabled: entry.disabled !== true,
    secret: entry.type === 'secret', ...(entry.description ? { description: String(entry.description) } : {})
  })) : [];
  return { id: id(), name: collection.info.name, variables, ...scriptFields(collection.event), importSource: { info: structuredClone(collection.info), collection: sourceCollection }, items: collection.item.map((item) => importItem(item, collection.auth)), createdAt: now(), updatedAt: now() };
}

function mergeCollectionVariables(source, current) {
  const unused = (source || []).map((entry) => structuredClone(entry));
  return current.map((entry) => {
    const index = unused.findIndex((item) => String(item.key || '') === String(entry.key || ''));
    const original = index >= 0 ? unused.splice(index, 1)[0] : {};
    const merged = {
      ...original,
      key: String(entry.key || ''), value: String(entry.value ?? ''),
      ...(entry.secret ? { type: 'secret' } : original.type === 'secret' ? { type: 'string' } : {}),
    };
    if (entry.enabled === false) merged.disabled = true;
    else if (Object.hasOwn(original, 'disabled')) merged.disabled = false;
    if (entry.description !== undefined) merged.description = entry.description;
    return merged;
  });
}

module.exports = { COLLECTION_SCHEMA, flattenItems, parseCollectionUrl, importCollectionV21, exportCollectionV21 };
