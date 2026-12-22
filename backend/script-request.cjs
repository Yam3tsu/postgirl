// Adapt the editor's maps and rows to the subset of the SDK used by scripts.
// Changes are applied only to the per-send copy, after all pre-request work.
function propertyList(source, headers = false) {
  const rows = [];
  const keyOf = (key) => headers ? String(key).toLowerCase() : String(key);
  const matches = (entry, key) => keyOf(entry.key) === keyOf(key);
  function normalize(entry) {
    if (typeof entry === 'string') {
      const index = entry.indexOf(headers ? ':' : '=');
      entry = { key: index < 0 ? entry : entry.slice(0, index).trim(), value: index < 0 ? '' : entry.slice(index + 1).trim() };
    }
    if (!entry || !entry.key) throw new TypeError('Expected a non-empty key.');
    return { key: String(entry.key), value: String(entry.value ?? '') };
  }
  function add(entry) {
    if (entry?.disabled === true || entry?.enabled === false) return;
    if (rows.length >= 10000) throw new RangeError('Script lists are limited to 10000 entries.');
    const row = normalize(entry);
    Object.defineProperties(row, {
      toString: { value: () => row.value }, valueOf: { value: () => row.value }
    });
    rows.push(row);
    return row;
  }
  if (Array.isArray(source)) {
    for (const entry of source) if (entry?.key) add(entry);
  } else {
    for (const [key, value] of Object.entries(source || {})) if (key) add({ key, value });
  }
  const one = (name) => rows.find((entry) => matches(entry, name));
  return {
    add, one, get: (name) => one(name)?.value, has: (name) => Boolean(one(name)),
    all: () => rows.slice(), each: (callback) => rows.forEach((entry, index) => callback(entry, index)),
    count: () => rows.length, idx: (index) => rows[index],
    upsert(entry) {
      const row = normalize(entry);
      const current = one(row.key);
      if (!current) return add(row);
      current.value = row.value;
      return current;
    },
    remove(name) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (typeof name === 'function' ? name(rows[i]) : matches(rows[i], name?.key ?? name)) rows.splice(i, 1);
      }
    },
    clear: () => { rows.length = 0; },
    toJSON: () => rows.map(({ key, value }) => ({ key, value })),
    toObject() {
      const keys = new Map();
      for (const { key, value } of rows) {
        const previous = keys.get(keyOf(key));
        if (headers && previous) previous[1] += ', ' + value;
        else keys.set(keyOf(key), [key, value]);
      }
      return Object.fromEntries(keys.values());
    }
  };
}

function scriptHeaderList(headers) {
  return propertyList(headers, true);
}

function scriptUrl(raw, parameters = []) {
  const [base, search = '', fragment = ''] = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/.exec(raw).slice(1);
  const original = [...new URLSearchParams(search)].map(([key, value]) => ({ key, value }));
  const query = propertyList([...original, ...parameters]);
  const initial = JSON.stringify(query);
  function toString() {
    if (!parameters.length && JSON.stringify(query) === initial) return raw;
    const search = new URLSearchParams(query.all().map(({ key, value }) => [key, value])).toString();
    return base + (search ? '?' + search : '') + fragment;
  }
  function addQueryParams(values) {
    if (typeof values === 'string') {
      for (const [key, value] of new URLSearchParams(values)) query.add({ key, value });
    } else for (const entry of Array.isArray(values) ? values : [values]) query.add(entry);
  }
  function removeQueryParams(names) {
    for (const name of Array.isArray(names) ? names : [names]) query.remove(name);
  }
  return {
    query, addQueryParams, removeQueryParams, toString, valueOf: toString, get raw() { return toString(); },
    apply() {
      if (JSON.stringify(query) === initial) return { url: raw, query: parameters };
      return { url: base + fragment, query: query.toJSON() };
    }
  };
}

function scriptBody(input) {
  let model;
  if (input.graphql) model = { mode: 'graphql', graphql: structuredClone(input.graphql) };
  else if (['urlencoded', 'formdata'].includes(input.bodyMode)) model = { mode: input.bodyMode, [input.bodyMode]: structuredClone(input.bodyData || []) };
  else if (input.bodyMode === 'binary') model = { mode: 'file' };
  else model = { mode: 'raw', raw: input.body ?? '' };
  Object.defineProperties(model, {
    update: { value(data) {
      if (typeof data === 'string') data = { mode: 'raw', raw: data };
      const mode = data?.mode || 'raw';
      if (!['raw', 'urlencoded', 'formdata', 'graphql'].includes(mode)) throw new TypeError('Unsupported script body mode.');
      model.mode = mode;
      model[mode] = data[mode];
    } },
    toString: { value: () => model.mode === 'raw' ? String(model.raw) : JSON.stringify(model[model.mode]) }
  });
  return model;
}

function scriptRequestModel(input) {
  const request = {
    method: String(input.method || 'GET').toUpperCase(),
    url: scriptUrl(String(input.url || ''), input.query),
    headers: scriptHeaderList(input.headers),
    body: scriptBody(input),
    auth: structuredClone(input.auth || { type: 'none', values: [] }),
    addHeader: (entry) => request.headers.add(entry),
    removeHeader: (name) => request.headers.remove(name),
    upsertHeader: (entry) => request.headers.upsert(entry),
    addQueryParams: (values) => request.url.addQueryParams(values),
    removeQueryParams: (names) => request.url.removeQueryParams(names),
    toJSON: () => ({
      method: request.method, url: String(request.url), header: request.headers.toJSON(),
      body: structuredClone(request.body), auth: structuredClone(request.auth)
    })
  };
  return request;
}

function applyScriptRequest(input, request) {
  const { body, url } = request;
  const updated = {
    ...input, method: String(request.method).toUpperCase(), headers: request.headers.toObject(),
    ...(typeof url === 'string' ? { url, query: [] } : url.apply()),
    auth: structuredClone(request.auth), graphql: null, body: '', bodyMode: 'raw'
  };
  if (body?.mode === 'graphql') updated.graphql = structuredClone(body.graphql);
  else if (body?.mode === 'file' && input.bodyMode === 'binary') updated.bodyMode = 'binary';
  else if (['urlencoded', 'formdata'].includes(body?.mode)) {
    updated.bodyMode = body.mode;
    updated.bodyData = structuredClone(body[body.mode]).map((row) => ({ ...row, enabled: row.enabled !== false && !row.disabled }));
  } else if (body?.mode && body.mode !== 'raw') throw new TypeError('Unsupported script body mode.');
  else updated.body = String(body?.raw ?? (typeof body === 'string' ? body : ''));
  return updated;
}

module.exports = { scriptHeaderList, scriptRequestModel, applyScriptRequest };
