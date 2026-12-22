const { id, now } = require('./store.cjs');
const yaml = require('js-yaml');

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const noAuth = () => ({ type: 'none', values: [] });

function parseOpenApiDocument(input) {
  if (typeof input !== 'string') return input;
  try { return JSON.parse(input); } catch {}
  try { return yaml.load(input, { schema: yaml.JSON_SCHEMA, maxAliasCount: 100 }); }
  catch (error) { throw new Error(`OpenAPI document is not valid JSON or YAML: ${error.message}`, { cause: error }); }
}

function resolveOpenApiRef(spec, value, parents = []) {
  const budget = { nodes: 100_000 };
  return resolveOpenApiValue(spec, value, parents, 0, budget, new Set());
}

function resolveOpenApiValue(spec, value, parents, depth, budget, ancestors) {
  if (!value || typeof value !== 'object') return value;
  if (--budget.nodes < 0 || depth > 64) throw new Error('OpenAPI document is too deeply nested or exceeds the resolution limit.');
  if (ancestors.has(value)) throw new Error('OpenAPI document contains a cyclic object graph.');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => resolveOpenApiValue(spec, item, parents, depth + 1, budget, ancestors));
    }
    if (typeof value.$ref !== 'string') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveOpenApiValue(spec, item, parents, depth + 1, budget, ancestors)]));
    }

    const reference = value.$ref;
    if (!reference.startsWith('#/')) throw new Error(`External OpenAPI reference "${reference}" is not fetched; use a local #/ reference.`);
    if (parents.length >= 32) throw new Error(`Circular or excessively deep OpenAPI reference: ${reference}`);
    let pointer;
    try {
      pointer = reference.slice(2).split('/').map((segment) => {
        const decoded = decodeURIComponent(segment);
        if (/~(?:[^01]|$)/.test(decoded)) throw new Error('Invalid JSON pointer escape.');
        return decoded.replace(/~1/g, '/').replace(/~0/g, '~');
      });
    } catch { throw new Error(`Invalid OpenAPI JSON pointer: ${reference}`); }
    let target = spec;
    for (const segment of pointer) {
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, segment)) throw new Error(`OpenAPI reference does not exist: ${reference}`);
      target = target[segment];
    }
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error(`OpenAPI reference must target an object: ${reference}`);
    const siblings = Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== '$ref')
      .map(([key, item]) => [key, resolveOpenApiValue(spec, item, parents, depth + 1, budget, ancestors)]));
    if (ancestors.has(target)) {
      if (typeof target.$ref === 'string') throw new Error(`Circular or excessively deep OpenAPI reference: ${reference}`);
      return { ...value, ...siblings };
    }
    const resolved = resolveOpenApiValue(spec, target, [...parents, reference], depth + 1, budget, ancestors);
    return { ...resolved, ...siblings };
  } finally {
    ancestors.delete(value);
  }
}

function httpSecurity(scheme, name) {
  if (scheme.type === 'http' && scheme.scheme?.toLowerCase() === 'bearer') return { type: 'bearer', values: [{ key: 'token', value: '' }] };
  if (scheme.type === 'http' && scheme.scheme?.toLowerCase() === 'basic' || scheme.type === 'basic') {
    return { type: 'basic', values: [{ key: 'username', value: '' }, { key: 'password', value: '' }] };
  }
  if (scheme.type === 'apiKey' || scheme.type === 'apikey') {
    if (!['header', 'query'].includes(scheme.in)) throw new Error(`OpenAPI API key scheme "${name}" must use header or query.`);
    return { type: 'apikey', values: [{ key: 'key', value: scheme.name || '' }, { key: 'value', value: '' }, { key: 'addTo', value: scheme.in }] };
  }
}

function oauthSecurity(scheme, scopes) {
  const flow = scheme.flows?.clientCredentials
    ? { ...scheme.flows.clientCredentials, kind: 'oauth2' }
    : scheme.flows?.authorizationCode ? { ...scheme.flows.authorizationCode, kind: 'oauth2code' }
      : scheme.flow === 'application' ? { tokenUrl: scheme.tokenUrl, scopes: scheme.scopes, kind: 'oauth2' }
        : scheme.flow === 'accessCode' ? { authorizationUrl: scheme.authorizationUrl, tokenUrl: scheme.tokenUrl, scopes: scheme.scopes, kind: 'oauth2code' }
          : null;
  if (flow) {
    const scope = [...new Set(Array.isArray(scopes) ? scopes : [])].join(' ');
    const values = flow.kind === 'oauth2'
      ? [{ key: 'tokenUrl', value: flow.tokenUrl || '' }, { key: 'clientId', value: '' }, { key: 'clientSecret', value: '' }, { key: 'scope', value: scope }, { key: 'audience', value: '' }, { key: 'clientAuth', value: 'basic' }]
      : [{ key: 'authorizeUrl', value: flow.authorizationUrl || '' }, { key: 'tokenUrl', value: flow.tokenUrl || '' }, { key: 'clientId', value: '' }, { key: 'clientSecret', value: '' }, { key: 'scope', value: scope }, { key: 'clientAuth', value: 'basic' }, { key: 'accessToken', value: '' }, { key: 'refreshToken', value: '' }, { key: 'tokenType', value: 'Bearer' }, { key: 'expiresAt', value: '' }];
    return { type: flow.kind, values };
  }
}

function authForOperation(spec, operation) {
  const requirements = Object.hasOwn(operation, 'security') ? operation.security : spec.security;
  if (!Array.isArray(requirements) || requirements.length === 0) return noAuth();
  const definitions = spec.components?.securitySchemes || spec.securityDefinitions || {};
  const unsupported = [];
  for (const requirement of requirements) {
    const names = Object.keys(requirement || {});
    if (!names.length) return noAuth();
    if (names.length > 1) throw new Error('OpenAPI security requirements that combine multiple schemes are not represented by this client.');
    const [name] = names;
    const scopes = requirement[name];
    const scheme = resolveOpenApiRef(spec, definitions[name]);
    if (!scheme) throw new Error(`OpenAPI security scheme "${name}" is not defined.`);
    const httpAuth = httpSecurity(scheme, name);
    if (httpAuth) return httpAuth;
    if (scheme.type === 'oauth2') {
      const oauth = oauthSecurity(scheme, scopes);
      if (oauth) return oauth;
      unsupported.push(`OpenAPI OAuth scheme "${name}" uses an unsupported flow.`);
      continue;
    }
    unsupported.push(`OpenAPI security scheme "${name}" (${scheme.type || 'unknown'}) is not supported.`);
  }
  if (unsupported.length) throw new Error(`No supported OpenAPI security alternative: ${unsupported.join(' ')}`);
  return noAuth();
}

function combinedSchemaExample(schema, context, depth) {
  if (Array.isArray(schema.allOf)) {
    const combined = {};
    let hasObject = false;
    let scalar;
    for (const child of schema.allOf) {
      const example = schemaExample(child, context, depth + 1);
      if (example && typeof example === 'object' && !Array.isArray(example)) {
        Object.assign(combined, example);
        hasObject = true;
      } else if (scalar === undefined && example !== undefined) scalar = example;
    }
    const local = schema.properties ? schemaExample({ type: 'object', properties: schema.properties }, context, depth + 1) : undefined;
    if (local && typeof local === 'object' && !Array.isArray(local)) {
      Object.assign(combined, local);
      hasObject = true;
    }
    if (hasObject) return combined;
    if (scalar !== undefined) return scalar;
  }
}

function typedSchemaExample(schema, context, depth) {
  const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== 'null') : schema.type;
  if (type === 'object' || (schema.properties && typeof schema.properties === 'object')) {
    const result = {};
    for (const [name, property] of Object.entries(schema.properties || {})) {
      if (property?.readOnly) continue;
      const example = schemaExample(property, context, depth + 1);
      if (example !== undefined) result[name] = example;
    }
    return result;
  }
  if (type === 'array') {
    const item = schemaExample(schema.items, context, depth + 1);
    return item === undefined ? [] : [item];
  }
  if (type === 'string') return '';
  if (type === 'integer' || type === 'number') return 0;
  if (type === 'boolean') return false;
  if (type === 'null') return null;
  return undefined;
}

function schemaExample(schema, context = { nodes: 0, active: new Set() }, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 32 || ++context.nodes > 1_000) return undefined;
  if (context.active.has(schema)) return undefined;
  context.active.add(schema);
  try {
    if (Object.hasOwn(schema, 'example')) return schema.example;
    if (Object.hasOwn(schema, 'default')) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    if (typeof schema.$ref === 'string') return undefined;

    const choose = (schemas) => {
      if (!Array.isArray(schemas)) return undefined;
      for (const child of schemas) {
        const example = schemaExample(child, context, depth + 1);
        if (example !== undefined) return example;
      }
      return undefined;
    };
    const combined = combinedSchemaExample(schema, context, depth);
    if (combined !== undefined) return combined;
    const oneOfExample = choose(schema.oneOf);
    const union = oneOfExample !== undefined ? oneOfExample : choose(schema.anyOf);
    if (union !== undefined) return union;

    return typedSchemaExample(schema, context, depth);
  } finally {
    context.active.delete(schema);
  }
}

function openApiMediaTypes(input) {
  const spec = parseOpenApiDocument(input);
  if (!spec || (!spec.openapi && !spec.swagger) || !spec.paths || typeof spec.paths !== 'object') throw new Error('JSON non riconosciuto come OpenAPI/Swagger.');
  const types = new Set();
  for (const unresolvedPathItem of Object.values(spec.paths)) {
    const pathItem = resolveOpenApiRef(spec, unresolvedPathItem);
    for (const verb of VERBS) {
      const operation = pathItem?.[verb];
      if (!operation?.requestBody) continue;
      const requestBody = resolveOpenApiRef(spec, operation.requestBody);
      for (const mediaType of Object.keys(requestBody?.content || {})) types.add(mediaType);
    }
  }
  return [...types].sort((a, b) => Number(/json/i.test(b)) - Number(/json/i.test(a)) || a.localeCompare(b));
}

function operationParameters(pathItem, operation, route, spec) {
  const params = [...(pathItem.parameters || []), ...(operation.parameters || [])];
  const pathWithVariables = route.replace(/\{([^}]+)\}/g, '{{$1}}');
  const query = params.filter((item) => item.in === 'query').map((item) => `${encodeURIComponent(item.name)}={{${item.name}}}`);
  const headers = {};
  for (const item of params.filter((param) => param.in === 'header')) headers[item.name] = `{{${item.name}}}`;
  const auth = authForOperation(spec, operation);
  return { headers, pathWithVariables, query, auth };
}

function operationBody(requestBody, options, headers) {
  if (!requestBody) return '';
  const content = requestBody.content || {};
  const types = Object.keys(content);
  const preferred = typeof options.preferredContentType === 'string' ? options.preferredContentType : '';
  const type = types.includes(preferred) ? preferred : types.find(value => /json/i.test(value)) || types[0];
  if (!type) return '';
  const media = content[type];
  headers['content-type'] = type;
  const named = Object.values(media.examples || {}).find(entry => Object.hasOwn(entry || {}, 'value'))?.value;
  const body = schemaExample(media.schema) ?? media.example ?? named ?? (type.includes('json') ? {} : '');
  return typeof body === 'string' ? body : JSON.stringify(body, null, 2);
}

function openApiCollection(input) {
  const spec = parseOpenApiDocument(input);
  if (!spec || (!spec.openapi && !spec.swagger) || !spec.paths || typeof spec.paths !== 'object') throw new Error('JSON non riconosciuto come OpenAPI/Swagger.');
  const server = spec.servers?.[0]?.url
    || (spec.host ? `${spec.schemes?.[0] || 'https'}://${spec.host}${spec.basePath || ''}` : '{{baseUrl}}');
  const collection = { id: id(), name: spec.info?.title || 'Imported API', items: [], createdAt: now(), updatedAt: now(), spec: { version: spec.openapi || spec.swagger } };
  return { spec, server, collection };
}

function fromOpenApi(input, options = {}) {
  const { spec, server, collection } = openApiCollection(input);
  const folders = new Map();
  for (const [route, unresolvedPathItem] of Object.entries(spec.paths)) {
    const pathItem = resolveOpenApiRef(spec, unresolvedPathItem);
    for (const verb of VERBS) {
      const operation = pathItem?.[verb];
      if (!operation) continue;
      const { headers, pathWithVariables, query, auth } = operationParameters(pathItem, operation, route, spec);
      const body = operationBody(operation.requestBody, options, headers);
      const request = {
        id: id(), name: operation.summary || operation.operationId || `${verb.toUpperCase()} ${route}`,
        method: verb.toUpperCase(),
        url: `${server.replace(/\/$/, '')}${pathWithVariables}${query.length ? `?${query.join('&')}` : ''}`,
        headers, body, auth, tests: '', preRequest: '', updatedAt: now()
      };
      addOperation(collection, folders, operation, request);
    }
  }
  return collection;
}

function addOperation(collection, folders, operation, request) {
  const tag = operation.tags?.[0];
  if (!tag) { collection.items.push(request); return; }
  let folder = folders.get(tag);
  if (!folder) { folder = { id: id(), name: tag, item: [] }; folders.set(tag, folder); collection.items.push(folder); }
  folder.item.push(request);
}

module.exports = { fromOpenApi, openApiMediaTypes, parseOpenApiDocument, resolveOpenApiRef };
