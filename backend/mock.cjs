const { flattenItems } = require('./collection.cjs');
const { globalVariablesMap } = require('./request.cjs');
const { readRequestText, sendJson } = require('./http.cjs');
const { testMockRegex } = require('../renderer/mock-regex.js');

async function handleMock(req, res, url, store) {
  const workspaceId = store.workspace()?.id;
  const parts = url.pathname.split('/').filter(Boolean);
  let found;
  let exampleOverride = url.searchParams.get('example');
  if (parts[1] === 'collection') {
    const collection = store.collection(parts[2], workspaceId);
    if (!collection) return sendJson(res, 404, { error: 'Mock collection not found' });
    const path = `/${parts.slice(3).join('/')}`;
    const variables = mockVariables(store, collection);
    const routes = flattenItems(collection.items).filter((item) => item.mock && mockRouteMatches(item, req.method, path, url.searchParams, variables));
    let bodyText = '';
    if (routes.some((item) => {
      const match = item.mock.match || {};
      return Object.hasOwn(match, 'body') || Object.hasOwn(match, 'jsonPath') || Object.hasOwn(match.regex || {}, 'body');
    })) {
      try { bodyText = await readRequestText(req, 1024 * 1024, 'Mock request body exceeds 1 MiB.'); }
      catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
    }
    const candidates = routes
      .filter((item) => mockCriteriaMatches(item.mock.match || {}, req.headers, bodyText, variables))
      .map((item, order) => ({ item, order, routeScore: mockRouteScore(item, url.searchParams, variables), matchScore: mockCriteriaScore(item.mock.match || {}) }))
      .sort((left, right) => right.routeScore - left.routeScore || right.matchScore - left.matchScore || left.order - right.order);
    if (candidates[0]) found = { collection, item: candidates[0].item };
  } else {
    const requestId = parts[1];
    const all = store.state.collections.filter((collection) => collection.workspaceId === workspaceId)
      .flatMap((collection) => flattenItems(collection.items).map((item) => ({ collection, item })));
    found = all.find(({ item }) => item.id === requestId && item.mock);
  }
  if (!found) return sendJson(res, 404, { error: 'Mock example not found' });
  const mockConfig = found.item.mock;
  const examples = Array.isArray(mockConfig.examples) && mockConfig.examples.length ? mockConfig.examples : [mockConfig];
  exampleOverride ||= req.headers['x-mock-response-id'] || req.headers['x-mock-response-name'];
  const mock = exampleOverride
    ? examples.find((item) => item.id === exampleOverride || item.name === exampleOverride)
    : examples.find((item) => item.id === mockConfig.selectedExampleId) || examples[0];
  if (!mock) return sendJson(res, 404, { error: 'Mock response example not found' });
  res.writeHead(mock.status || 200, mock.headers || { 'content-type': 'application/json' });
  res.end(mock.body || '');
}

function mockVariables(store, collection) {
  const workspaceId = store.workspace()?.id;
  const environment = store.state.environments.find((item) => item.id === store.state.activeEnvironmentId
    && (item.builtIn || item.workspaceId === workspaceId));
  const variables = new Map(Object.entries(globalVariablesMap(store.state, workspaceId))
    .map(([key, value]) => [key, String(value ?? '')]));
  for (const item of collection?.variables || []) {
    if (item.enabled !== false) variables.set(item.key, String(item.value ?? ''));
  }
  for (const item of environment?.values || []) {
    if (item.enabled !== false) variables.set(item.key, String(item.value ?? ''));
  }
  return Object.fromEntries(variables);
}

function resolveMockValue(value, variables) {
  return String(value).replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, key) => Object.hasOwn(variables, key.trim()) ? variables[key.trim()] : match);
}

function matchesJsonSubset(actual, expected, variables) {
  if (typeof expected === 'string') return actual === resolveMockValue(expected, variables);
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((value, index) => index < actual.length && matchesJsonSubset(actual[index], value, variables));
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && matchesJsonSubset(actual[key], value, variables));
  }
  return actual === expected;
}

function parseMockJsonPath(path) {
  if (typeof path !== 'string' || path.length > 256 || !path.startsWith('$')) return null;
  const tokens = [];
  let offset = 1;
  while (offset < path.length && tokens.length < 32) {
    if (path[offset] === '.') {
      const match = path.slice(offset + 1).match(/^[A-Za-z_$][\w$-]*/);
      if (!match) return null;
      tokens.push({ key: match[0] });
      offset += match[0].length + 1;
      continue;
    }
    if (path[offset] === '[') {
      const match = path.slice(offset).match(/^\[(\d{1,6}|\*)\]/);
      if (!match) return null;
      tokens.push(match[1] === '*' ? { wildcard: true } : { index: Number(match[1]) });
      offset += match[0].length;
      continue;
    }
    return null;
  }
  return offset === path.length && tokens.length > 0 ? tokens : null;
}

function resolvePathValues(actual, tokens) {
  let values = [actual];
  let wildcardSeen = false;
  let visited = 0;
  for (const token of tokens) {
    const next = [];
    for (const value of values) {
      if (++visited > 10_000) return null;
      if (token.wildcard) {
        wildcardSeen = true;
        if (!Array.isArray(value)) continue;
        if (next.length + value.length > 10_000) return null;
        next.push(...value);
      } else if (token.index !== undefined) {
        if (Array.isArray(value) && Object.hasOwn(value, token.index)) next.push(value[token.index]);
        else if (!wildcardSeen) return null;
      } else if (value && typeof value === 'object' && Object.hasOwn(value, token.key)) next.push(value[token.key]);
      else if (!wildcardSeen) return null;
    }
    values = next;
    if (!values.length) return null;
  }
  return values;
}

function matchesMockJsonPath(actual, pathRules, variables) {
  if (!pathRules || typeof pathRules !== 'object' || Array.isArray(pathRules)) return false;
  return Object.entries(pathRules).every(([path, expected]) => {
    const tokens = parseMockJsonPath(path);
    let operator = 'any';
    let expectedValue = expected;
    if (expected !== null && typeof expected === 'object') {
      const operators = Object.keys(expected);
      if (Array.isArray(expected) || operators.length !== 1 || !['all', 'none'].includes(operators[0])) return false;
      operator = operators[0];
      expectedValue = expected[operator];
      if (expectedValue !== null && typeof expectedValue === 'object') return false;
    }
    if (!tokens) return false;
    const values = resolvePathValues(actual, tokens);
    if (!values) return false;
    const wanted = typeof expectedValue === 'string' ? resolveMockValue(expectedValue, variables) : expectedValue;
    if (operator === 'all') return values.every((value) => Object.is(value, wanted));
    if (operator === 'none') return values.every((value) => !Object.is(value, wanted));
    return values.some((value) => Object.is(value, wanted));
  });
}

function matchesMockRegex(criteria, incomingHeaders, variables, bodyText) {
  const regex = criteria.regex;
  if (!regex || typeof regex !== 'object' || Array.isArray(regex)
    || Object.keys(regex).some((key) => !['headers', 'body'].includes(key))) return false;
  if (regex.headers != null) {
    if (!regex.headers || typeof regex.headers !== 'object' || Array.isArray(regex.headers)) return false;
    for (const [name, pattern] of Object.entries(regex.headers)) {
      const actual = incomingHeaders[String(name).toLowerCase()];
      if (actual === undefined) return false;
      const values = Array.isArray(actual) ? actual : [actual];
      const resolved = resolveMockValue(pattern, variables);
      if (typeof pattern !== 'string' || !values.some((value) => testMockRegex(resolved, value))) return false;
    }
  }
  if (Object.hasOwn(regex, 'body')) {
    if (typeof regex.body !== 'string' || !testMockRegex(resolveMockValue(regex.body, variables), bodyText)) return false;
  }
  return true;
}

function mockCriteriaMatches(criteria, incomingHeaders, bodyText, variables) {
  for (const [name, expected] of Object.entries(criteria.headers || {})) {
    const actual = incomingHeaders[String(name).toLowerCase()];
    if (actual === undefined) return false;
    const values = Array.isArray(actual) ? actual : [actual];
    const wanted = resolveMockValue(expected, variables);
    if (wanted !== '' && !values.includes(wanted)) return false;
  }
  if (Object.hasOwn(criteria, 'regex')) {
    if (!matchesMockRegex(criteria, incomingHeaders, variables, bodyText)) return false;
  }
  if (Object.hasOwn(criteria, 'body') || Object.hasOwn(criteria, 'jsonPath')) {
    let actual;
    try { actual = JSON.parse(bodyText); } catch { return false; }
    if (Object.hasOwn(criteria, 'jsonPath') && !matchesMockJsonPath(actual, criteria.jsonPath, variables)) return false;
    if (!Object.hasOwn(criteria, 'body')) return true;
    if (typeof criteria.body === 'string') {
      if (bodyText !== resolveMockValue(criteria.body, variables)) return false;
    } else {
      if (!matchesJsonSubset(actual, criteria.body, variables)) return false;
    }
  }
  return true;
}

function mockCriteriaScore(criteria) {
  let score = Object.keys(criteria.headers || {}).length + Object.keys(criteria.jsonPath || {}).length * 2;
  score += Object.keys(criteria.regex?.headers || {}).length * 2 + (Object.hasOwn(criteria.regex || {}, 'body') ? 1 : 0);
  const countLeaves = (value) => {
    if (Array.isArray(value)) return value.reduce((total, item) => total + countLeaves(item), 0) || 1;
    if (value && typeof value === 'object') return Object.values(value).reduce((total, item) => total + countLeaves(item), 0) || 1;
    return 1;
  };
  if (Object.hasOwn(criteria, 'body')) score += countLeaves(criteria.body);
  return score;
}

function mockRouteDetails(raw, variables = {}) {
  let value = String(raw || '').trim();
  const startsWithBaseVariable = /^\{\{\s*[^{}]+?\s*\}\}/.test(value);
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  value = value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, key) => Object.hasOwn(variables, key.trim()) ? String(variables[key.trim()]) : match);
  if (startsWithBaseVariable && !hasExplicitScheme) {
    const baseVariable = String(raw || '').match(/^\{\{\s*([^{}]+?)\s*\}\}/)?.[1]?.trim();
    if (baseVariable && !Object.hasOwn(variables, baseVariable)) value = value.replace(/^\{\{\s*[^{}]+?\s*\}\}(?=\/|$)/, '') || '/';
  }
  try {
    const parsed = new URL(value, 'http://mock.local');
    return { path: parsed.pathname, query: parsed.searchParams };
  } catch { return { path: '', query: new URLSearchParams() }; }
}

function matchesMockPath(route, requestPath) {
  const normalized = (value) => `/${String(value).split('/').filter(Boolean).join('/')}`;
  const routeParts = normalized(route.path).split('/').slice(1);
  const actualParts = normalized(requestPath).split('/').slice(1);
  if (routeParts.length !== actualParts.length) return false;
  for (let index = 0; index < routeParts.length; index++) {
    const expected = decodeURIComponent(routeParts[index]);
    if (/^(?:mockvar|:[^/]+|\{[^/]+\}|\*)$/.test(expected)) continue;
    if (decodeURIComponent(expected) !== decodeURIComponent(actualParts[index])) return false;
  }
  return true;
}

function mockRouteMatches(item, method, requestPath, requestQuery, variables = {}) {
  if (String(item.method || 'GET').toUpperCase() !== String(method).toUpperCase()) return false;
  const route = mockRouteDetails(item.url, variables);
  if (!route.path) return false;
  if (!matchesMockPath(route, requestPath)) return false;
  const incoming = new URLSearchParams(requestQuery);
  incoming.delete('example');
  for (const [key, expected] of route.query) {
    if (key === 'example') continue;
    const actual = incoming.getAll(key);
    if (expected.includes('{{')) {
      if (!actual.length) return false;
    } else if (!actual.includes(expected)) return false;
  }
  for (const parameter of item.query || []) {
    if (parameter.enabled === false || !parameter.key) continue;
    const key = resolveMockValue(parameter.key, variables);
    const values = incoming.getAll(key);
    if (!values.length) return false;
    const expected = resolveMockValue(parameter.value ?? '', variables);
    if (!expected.includes('{{') && !values.includes(expected)) return false;
  }
  return true;
}

function mockRouteScore(item, requestQuery, variables = {}) {
  const route = mockRouteDetails(item.url, variables);
  const exactSegments = route.path.split('/').filter((part) => part && !/^(?:mockvar|:[^/]+|\{[^/]+\}|\*)$/.test(decodeURIComponent(part))).length;
  const definedQuery = [...route.query.keys()].filter((key) => key !== 'example').length;
  const requestQueryCount = (item.query || []).filter((parameter) => parameter.enabled !== false && parameter.key).length;
  return exactSegments * 100 + (definedQuery + requestQueryCount) * 10;
}

module.exports = { handleMock, matchesMockJsonPath };
