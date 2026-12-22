const { parseCollectionUrl } = require('./collection.cjs');
const { expect, responseAssertions } = require('./script-assertions.cjs');
const { scriptHeaderList, scriptRequestModel, applyScriptRequest } = require('./script-request.cjs');
const { scriptChain, executionContext, evaluateScript } = require('./script-execution.cjs');
const { createCookieJar } = require('./cookie-jar.cjs');
const { interpolate, interpolateDeep } = require('./request-input.cjs');
const { executeHttp, readResponseBody, OAuthClientCredentialsTokenCache, sharedOAuthClientCredentialsTokenCache } = require('./request-transport.cjs');
const { createScriptCookieApi } = require('./script-cookies.cjs');
const { globalVariablesMap } = require('./globals.cjs');
const MAX_SCRIPT_REQUESTS = 16;
const MAX_SCRIPT_WAIT_MS = 30000;
const SCRIPT_TEST_TIMEOUT_MS = 10000;

function scopeValue(scope, key) {
  return scope && Object.hasOwn(scope, key) ? scope[key] : undefined;
}

function setScopeValue(scope, key, value) {
  Object.defineProperty(scope, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function environmentMap(state, environmentId) {
  const environment = state.environments.find((item) => item.id === environmentId);
  return Object.fromEntries((environment?.values || [])
    .filter((item) => item.enabled !== false)
    .map((item) => [item.key, item.value]));
}

function collectionVariablesMap(state, collectionId) {
  const collection = state.collections?.find((item) => item.id === collectionId);
  return Object.fromEntries((collection?.variables || [])
    .filter((item) => item.enabled !== false)
    .map((item) => [item.key, item.value]));
}

class ScriptTaskTracker {
  constructor() { this.pending = new Set(); this.requestCount = 0; this.errors = []; }

  track(task, { captureError = false, script = false } = {}) {
    if (!script && ++this.requestCount > MAX_SCRIPT_REQUESTS) throw new Error(`Scripts may start at most ${MAX_SCRIPT_REQUESTS} asynchronous operations per request.`);
    const original = Promise.resolve(task);
    // A script can intentionally ignore pm.sendRequest's Promise. Attach a handler
    // to keep a transport rejection from becoming a process-level unhandled rejection.
    original.catch(() => {});
    const monitored = original.then(
      () => undefined,
      (error) => { if (captureError) this.errors.push(error); }
    );
    this.pending.add(monitored);
    monitored.then(() => this.pending.delete(monitored));
    return original;
  }

  get hasPending() { return this.pending.size > 0; }

  async wait() {
    const deadline = Date.now() + MAX_SCRIPT_WAIT_MS;
    while (this.pending.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Script asynchronous work exceeded ${MAX_SCRIPT_WAIT_MS} ms.`);
      const current = [...this.pending];
      let timer;
      await Promise.race([
        Promise.all(current),
        new Promise((resolve) => { timer = setTimeout(resolve, remaining); })
      ]);
      clearTimeout(timer);
      // Give reactions attached to returned Promise values a turn to enqueue more work.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (this.errors.length) throw this.errors[0];
  }
}

function trackedScriptCookieApi(cookieJar, responseCookies, tracker) {
  const api = createScriptCookieApi({ jar: cookieJar || createCookieJar(), responseCookies });
  const sourceJar = api.jar();
  const jar = Object.freeze(Object.fromEntries(['get', 'getAll', 'set', 'unset', 'clear'].map((method) => [method, (...args) => {
    const callbackIndex = args.findLastIndex((value) => typeof value === 'function');
    if (callbackIndex < 0) {
      const promise = sourceJar[method](...args);
      tracker.track(promise);
      return promise;
    }
    const callback = args[callbackIndex];
    let finish;
    const callbackTask = new Promise((resolve) => { finish = resolve; });
    args[callbackIndex] = (...callbackArgs) => {
      try {
        const returned = callback(...callbackArgs);
        if (returned && typeof returned.then === 'function') returned.then(finish, (error) => { tracker.errors.push(error); finish(); });
        else finish();
      } catch (error) { tracker.errors.push(error); finish(); }
    };
    try {
      sourceJar[method](...args);
      tracker.track(callbackTask);
    } catch (error) { finish(); throw error; }
    return undefined;
  }])));
  return Object.freeze({
    get: (name) => api.get(name),
    has: (name) => api.has(name),
    one: (name) => api.one(name),
    all: () => api.all(),
    toObject: () => api.toObject(),
    jar: () => jar
  });
}

function scriptRequestHeaders(source) {
  const headerSource = source.header || source.headers || [];
  const headers = Array.isArray(headerSource)
    ? Object.fromEntries(headerSource.filter((entry) => entry && entry.key && entry.disabled !== true).map((entry) => [String(entry.key), String(entry.value ?? '')]))
    : Object.fromEntries(Object.entries(headerSource).map(([key, item]) => [key, String(item ?? '')]));
  return headers;
}

function scriptBodyMode(mode) {
  if (mode === 'file') return 'binary';
  return ['urlencoded', 'formdata', 'graphql'].includes(mode) ? mode : 'raw';
}

function scriptRequestBody(source) {
  const body = source.body || null;
  const bodyMode = scriptBodyMode(body?.mode);
  const normalizedBody = bodyMode === 'raw' ? String(body?.raw ?? '') : '';
  let bodyData = [];
  let graphql = null;
  if (bodyMode === 'urlencoded') bodyData = (body.urlencoded || []).map((entry) => ({ key: String(entry.key || ''), value: String(entry.value ?? ''), enabled: entry.disabled !== true }));
  if (bodyMode === 'formdata') bodyData = (body.formdata || []).map((entry) => ({
    key: String(entry.key || ''), value: String(entry.value ?? ''), type: entry.type === 'file' ? 'file' : 'text',
    filename: Array.isArray(entry.src) ? String(entry.src[0] || '') : String(entry.src || ''), enabled: entry.disabled !== true
  }));
  if (bodyMode === 'graphql') {
    let variables;
    try { variables = typeof body.graphql?.variables === 'string' ? JSON.parse(body.graphql.variables || '{}') : (body.graphql?.variables || {}); }
    catch { throw new TypeError('pm.sendRequest GraphQL variables must contain valid JSON.'); }
    graphql = { query: String(body.graphql?.query || ''), variables };
  }
  return { bodyMode, normalizedBody, bodyData, graphql };
}

function scriptRequestAuth(source) {
  const authSource = source.auth || null;
  let auth = { type: 'none', values: [] };
  if (authSource && typeof authSource === 'object') {
    const authType = String(authSource.type || 'none').toLowerCase();
    const property = authType;
    const values = Array.isArray(authSource[property]) ? authSource[property] : Array.isArray(authSource.values) ? authSource.values : [];
    if (['bearer', 'basic', 'digest', 'jwt', 'apikey', 'awsv4', 'edgegrid', 'hawk', 'oauth1'].includes(authType)) {
      const mapped = values.map((entry) => ({ key: String(entry.key || ''), value: entry.value && typeof entry.value === 'object' ? JSON.stringify(entry.value) : String(entry.value ?? '') }));
      if (authType === 'apikey' && !mapped.some((entry) => entry.key === 'addTo')) mapped.push({ key: 'addTo', value: values.find((entry) => entry.key === 'in')?.value === 'query' ? 'query' : 'header' });
      auth = { type: authType, values: mapped };
    }
  }
  return auth;
}

function normalizeScriptRequest(value) {
  if (typeof value === 'string') return { method: 'GET', url: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('pm.sendRequest expects a URL string or a Request object.');
  const source = typeof value.toJSON === 'function' ? value.toJSON() : value;
  const { url, query: parameters } = parseCollectionUrl(source.url);
  const query = parameters.filter((item) => item.key && item.enabled);
  const headers = scriptRequestHeaders(source);
  const { bodyMode, normalizedBody, bodyData, graphql } = scriptRequestBody(source);
  const auth = scriptRequestAuth(source);
  if (bodyMode === 'binary') throw new TypeError('pm.sendRequest does not support local file body references; select file bytes in the request editor.');
  return { name: String(source.name || 'pm.sendRequest'), method: String(source.method || 'GET').toUpperCase(), url, query, headers, bodyMode, body: normalizedBody, bodyData, graphql, auth };
}

function scriptResponseModel(result, cookieJar, tracker = new ScriptTaskTracker()) {
  const headers = scriptHeaderList(result.headers);
  const cookies = trackedScriptCookieApi(cookieJar, result.cookies || [], tracker);
  const response = {
    code: result.code,
    status: result.status,
    responseTime: result.responseTime,
    responseSize: result.size,
    downloadedBytes: result.size,
    truncated: Boolean(result.truncated),
    headers,
    body: result.body,
    cookies,
    url: result.url,
    ok: result.ok,
    text: () => result.body,
    json: () => JSON.parse(result.body),
    reason: () => result.status,
    details: () => ({ code: result.code, status: result.status, responseTime: result.responseTime, responseSize: result.size })
  };
  return responseAssertions(response);
}

function attachScriptApis(pm, tracker, input, state, values, options) {
  pm.request = scriptRequestModel(input);
  pm.sendRequest = (request, callback) => {
    if (callback !== undefined && typeof callback !== 'function') throw new TypeError('pm.sendRequest callback must be a function.');
    let normalized;
    try { normalized = normalizeScriptRequest(request); }
    catch (error) {
      const failed = Promise.reject(error);
      if (typeof callback === 'function') {
        tracker.track(failed.then(() => undefined, (requestError) => callback.call(pm, requestError)), { captureError: true });
        return pm;
      }
      tracker.track(failed);
      return failed;
    }
    const requestOptions = structuredClone(normalized);
    Object.assign(normalized, {
      workspaceId: input.workspaceId || state.activeWorkspaceId,
      environmentId: input.environmentId || state.activeEnvironmentId,
      collectionId: input.collectionId || '',
      iterationData: values,
      timeout: Math.min(Math.max(Number(input.timeout) || 30000, 1000), 30000)
    });
    const promise = sendRequest(normalized, state, { ...options, nested: true }).then(({ result }) => scriptResponseModel(result, options.cookieJar, tracker));
    if (typeof callback === 'function') {
      const callbackTask = promise.then(
        (response) => callback.call(pm, null, response, { ...requestOptions, cookies: response.cookies }),
        (error) => callback.call(pm, error)
      );
      tracker.track(callbackTask, { captureError: true });
      return pm;
    }
    tracker.track(promise);
    return promise;
  };
}

function pmGlobalContext(globalValues, variables, higherScopes, changes, allGlobalKeys = Object.keys(globalValues)) {
  const recordChange = (key, value) => setScopeValue(changes, key, value);
  const set = (key, value) => {
    if (key == null || String(key) === '') return;
    const name = String(key); const text = String(value ?? '');
    setScopeValue(globalValues, name, text);
    recordChange(name, text);
    if (!higherScopes(name)) setScopeValue(variables, name, text);
  };
  const unset = (key) => {
    if (key == null || String(key) === '') return;
    const name = String(key);
    delete globalValues[name]; recordChange(name, null);
    if (!higherScopes(name)) delete variables[name];
  };
  const clear = () => {
    for (const key of new Set([...allGlobalKeys, ...Object.keys(globalValues)])) unset(key);
  };
  return {
    get: (key) => scopeValue(globalValues, key),
    set,
    unset,
    clear,
    has: (key) => Object.hasOwn(globalValues, key),
    replaceIn: (text) => interpolate(text, globalValues)
  };
}

function pmTestContext(response, results, scopes, runtime) {
  const { variables, environment, iterationData, collectionVariables, collectionSet, globals, globalChanges, globalKeys } = scopes;
  const tracker = runtime.tracker || new ScriptTaskTracker();
  const cookieJar = runtime.sendOptions?.cookieJar || createCookieJar();
  const locals = runtime.locals || {};
  const view = (scope) => ({
    get: (key) => scopeValue(scope, key), has: (key) => Object.hasOwn(scope, key),
    toObject: () => ({ ...scope }), replaceIn: (text) => interpolate(text, scope)
  });
  const restore = (key) => {
    delete locals[key];
    const fallback = [iterationData, environment, collectionVariables, globals].find((scope) => Object.hasOwn(scope, key));
    if (fallback) setScopeValue(variables, key, fallback[key]);
    else delete variables[key];
  };
  const reserve = (name) => {
    if (results.length >= 100) throw new RangeError('A script may report at most 100 tests.');
    return String(name || 'Test');
  };
  const pm = {
    ...executionContext(runtime, response ? 'test' : 'prerequest'),
    response: response ? scriptResponseModel(response, cookieJar, tracker) : undefined,
    cookies: trackedScriptCookieApi(cookieJar, response?.cookies || [], tracker),
    environment: {
      ...view(environment),
      set(key, value) {
        setScopeValue(environment, key, value);
        if (!Object.hasOwn(iterationData, key) && !Object.hasOwn(locals, key)) setScopeValue(variables, key, value);
      }
    },
    globals: pmGlobalContext(globals, variables,
      (key) => [locals, iterationData, environment, collectionVariables].some((scope) => Object.hasOwn(scope, key)), globalChanges, globalKeys),
    collectionVariables: { ...view(collectionVariables), set: collectionSet },
    iterationData: view(iterationData),
    variables: {
      ...view(variables),
      set(key, value) { setScopeValue(locals, key, value); setScopeValue(variables, key, value); },
      unset: restore, clear() { Object.keys(locals).forEach(restore); }
    },
    expect,
    test: (name, callback) => {
      const testName = reserve(name);
      if (typeof callback !== 'function') { results.push({ name: testName, passed: true }); return pm; }
      if (callback.length > 0) {
        const entry = { name: testName, passed: false };
        results.push(entry);
        const task = new Promise((resolve) => {
          let finished = false;
          const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            entry.error = 'Async test callback did not complete within 10000 ms.';
            resolve();
          }, SCRIPT_TEST_TIMEOUT_MS);
          const done = (error) => {
            if (finished) return;
            finished = true; clearTimeout(timer);
            if (error) entry.error = error.message || String(error);
            else entry.passed = true;
            resolve();
          };
          try {
            const returned = callback(done);
            if (returned && typeof returned.then === 'function') returned.catch(done);
          } catch (error) { done(error); }
        });
        tracker.track(task);
        return pm;
      }
      const entry = { name: testName, passed: true };
      results.push(entry);
      const fail = (error) => { entry.passed = false; entry.error = error?.message || String(error); };
      try {
        const returned = callback();
        if (returned && typeof returned.then === 'function') tracker.track(Promise.resolve(returned).catch(fail));
      } catch (error) { fail(error); }
      return pm;
    }
  };
  pm.test.skip = (name) => { results.push({ name: reserve(name), passed: true, skipped: true }); return pm; };
  pm.test.index = () => results.length;
  if (runtime.input && runtime.state) attachScriptApis(pm, tracker, runtime.input, runtime.state, variables, runtime.sendOptions || {});
  return { pm, tracker };
}

async function runPreRequest(script, runtime, scopes) {
  const results = [];
  const { pm, tracker } = pmTestContext(null, results, scopes, runtime);
  evaluateScript(script, pm, tracker);
  if (tracker.hasPending) await tracker.wait();
  if (!runtime.execution.skipped) runtime.input = applyScriptRequest(runtime.input, pm.request);
  return results;
}

// Preserve the positional API used by callers running standalone scripts.
function runTests(script, response, variables, ...args) {
  const [
    environment = variables, iterationData = {}, collectionVariables = {}, collectionSet = () => {},
    globals = {}, globalChanges = {}, globalKeys = Object.keys(globals), runtime = {}
  ] = args;
  const scopes = { variables, environment, iterationData, collectionVariables, collectionSet, globals, globalChanges, globalKeys };
  return runResponseScript(script, response, scopes, runtime);
}

function runResponseScript(script, response, scopes, runtime) {
  const results = [];
  if (!script?.trim()) return results;
  const { pm, tracker } = pmTestContext(response, results, scopes, runtime);
  function scriptError(error) {
    results.push({ name: 'Script', passed: false, error: error?.message || String(error) });
    return results;
  }
  try { evaluateScript(script, pm, tracker); }
  catch (error) { scriptError(error); }
  if (tracker.hasPending) return tracker.wait().then(() => results, scriptError);
  return results;
}

function createRequestScopes(input, state, locals) {
  const workspaceId = input.workspaceId || state.activeWorkspaceId;
  const globalRecord = (state.globals || []).find((item) => item.workspaceId === workspaceId);
  const globalValues = globalVariablesMap(state, workspaceId);
  const globalKeys = (globalRecord?.values || []).map((item) => item.key);
  const environment = environmentMap(state, input.environmentId || state.activeEnvironmentId);
  const iterationData = input.iterationData && typeof input.iterationData === 'object' && !Array.isArray(input.iterationData) ? input.iterationData : {};
  const collectionValues = collectionVariablesMap(state, input.collectionId);
  const values = { ...globalValues, ...collectionValues, ...environment, ...iterationData, ...locals };
  const globalChanges = {};
  const setCollectionVariable = (key, value) => {
    if (key == null || String(key) === '') return;
    const name = String(key); const text = String(value ?? '');
    setScopeValue(collectionValues, name, text);
    if (!Object.hasOwn(environment, name) && !Object.hasOwn(iterationData, name) && !Object.hasOwn(locals, name)) setScopeValue(values, name, text);
  };
  const scopes = {
    variables: values, environment, iterationData, collectionVariables: collectionValues,
    collectionSet: setCollectionVariable, globals: globalValues, globalChanges, globalKeys
  };
  return { scopes, values, collectionValues, environment, globalValues, globalChanges };
}

async function sendRequest(input, state, options = {}) {
  const { run = {}, nested = false, beforeSend, oauthClientCredentialsCache = sharedOAuthClientCredentialsTokenCache, signal, cookieJar } = options;
  const locals = run.locals || {};
  const { scopes, values, collectionValues, environment, globalValues, globalChanges } = createRequestScopes(input, state, locals);
  const execution = {};
  const chain = nested ? [] : scriptChain(input, state);
  const runtime = { ...run, input, chain, state, execution, locals, sendOptions: { oauthClientCredentialsCache, signal, cookieJar } };
  const tests = [];
  const output = { values, collectionValues, environmentValues: environment, globalValues, globalChanges, execution };
  for (const owner of chain) {
    if (!owner.preRequest?.trim()) continue;
    runtime.owner = owner;
    tests.push(...await runPreRequest(owner.preRequest, runtime, scopes));
    if (execution.skipped) return { ...output, result: { skipped: true, tests } };
  }
  input = runtime.input;
  signal?.throwIfAborted();
  if (beforeSend) await beforeSend(input);
  const result = await executeHttp(input, values, { ...options, oauthClientCredentialsCache });
  for (const owner of chain) {
    if (owner.tests?.trim()) tests.push(...await runResponseScript(owner.tests, result, scopes, { ...runtime, owner }));
  }
  result.tests = tests;
  return { result, ...output };
}

module.exports = { sendRequest, interpolate, interpolateDeep, environmentMap, collectionVariablesMap, globalVariablesMap, runTests, readResponseBody, OAuthClientCredentialsTokenCache };
