const assert = require('node:assert/strict');
const test = require('node:test');
const { api, withBackend } = require('./helpers.cjs');

async function checkMockVariables(addRequest, collection, backend) {
  await addRequest({ name: 'scoped mock variables', method: 'GET', url: 'https://api.example.test/scoped', mock: {
    status: 209, headers: { 'content-type': 'text/plain' }, body: 'scope matched',
    match: { headers: { 'x-scope': '{{mockExpected}}', 'x-local': '{{collectionOnly}}' } }
  } });
  const scopedMock = await fetch(new URL(`/mock/collection/${collection.id}/scoped`, backend.origin), {
    headers: { 'x-scope': 'environment-value', 'x-local': 'only-collection' }
  });
  assert.equal(scopedMock.status, 209); assert.equal(await scopedMock.text(), 'scope matched');
  const staleCollectionScope = await fetch(new URL(`/mock/collection/${collection.id}/scoped`, backend.origin), {
    headers: { 'x-scope': 'collection-value', 'x-local': 'only-collection' }
  });
  assert.equal(staleCollectionScope.status, 404);
  await addRequest({ name: 'query variable mock', method: 'GET', url: 'https://api.example.test/scoped-query?filter={{mockExpected}}', mock: {
    status: 210, headers: { 'content-type': 'text/plain' }, body: 'query scope matched'
  } });
  const queryScopeMatch = await fetch(new URL(`/mock/collection/${collection.id}/scoped-query?filter=environment-value`, backend.origin));
  assert.equal(queryScopeMatch.status, 210); assert.equal(await queryScopeMatch.text(), 'query scope matched');
  const queryScopeMismatch = await fetch(new URL(`/mock/collection/${collection.id}/scoped-query?filter=collection-value`, backend.origin));
  assert.equal(queryScopeMismatch.status, 404);
  await addRequest({ name: 'structured query variable mock', method: 'GET', url: 'https://api.example.test/scoped-query-structured', query: [
    { key: 'filter', value: '{{mockExpected}}' }
  ], mock: {
    status: 211, headers: { 'content-type': 'text/plain' }, body: 'structured query scope matched'
  } });
  const structuredQueryMatch = await fetch(new URL(`/mock/collection/${collection.id}/scoped-query-structured?filter=environment-value`, backend.origin));
  assert.equal(structuredQueryMatch.status, 211); assert.equal(await structuredQueryMatch.text(), 'structured query scope matched');
  const structuredQueryMismatch = await fetch(new URL(`/mock/collection/${collection.id}/scoped-query-structured?filter=collection-value`, backend.origin));
  assert.equal(structuredQueryMismatch.status, 404);
}

async function checkJsonPathRules(addRequest, collection, backend) {
  await addRequest({ name: 'JSONPath order mock', method: 'POST', url: 'https://api.example.test/orders', mock: {
    status: 203, headers: { 'content-type': 'text/plain' }, body: 'matched JSONPath',
    match: { jsonPath: { '$.items[0].sku': 'SKU-9', '$.metadata.paid': true, '$.lines[*].code': '{{mockExpected}}' } }
  } });
  const jsonPathMatch = await fetch(new URL(`/mock/collection/${collection.id}/orders`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ sku: 'SKU-9' }], metadata: { paid: true }, lines: [{ code: 'other' }, { code: 'environment-value' }] })
  });
  assert.equal(jsonPathMatch.status, 203); assert.equal(await jsonPathMatch.text(), 'matched JSONPath');
  const jsonPathMismatch = await fetch(new URL(`/mock/collection/${collection.id}/orders`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ sku: 'SKU-9' }], metadata: { paid: false }, lines: [{ code: 'environment-value' }] })
  });
  assert.equal(jsonPathMismatch.status, 404);
  const wildcardLimit = await fetch(new URL(`/mock/collection/${collection.id}/orders`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ sku: 'SKU-9' }], metadata: { paid: true }, lines: Array.from({ length: 10_001 }, () => ({ code: 'environment-value' })) })
  });
  assert.equal(wildcardLimit.status, 404);
  await addRequest({ name: 'all JSONPath values mock', method: 'POST', url: 'https://api.example.test/orders-all', mock: {
    status: 214, headers: { 'content-type': 'text/plain' }, body: 'all values matched',
    match: { jsonPath: { '$.lines[*].code': { all: '{{mockExpected}}' } } }
  } });
  const allMatch = await fetch(new URL(`/mock/collection/${collection.id}/orders-all`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: [{ code: 'environment-value' }, { code: 'environment-value' }] })
  });
  assert.equal(allMatch.status, 214); assert.equal(await allMatch.text(), 'all values matched');
  const allMismatch = await fetch(new URL(`/mock/collection/${collection.id}/orders-all`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: [{ code: 'environment-value' }, { code: 'other' }] })
  });
  assert.equal(allMismatch.status, 404);
  await addRequest({ name: 'none JSONPath values mock', method: 'POST', url: 'https://api.example.test/orders-none', mock: {
    status: 215, headers: { 'content-type': 'text/plain' }, body: 'no blocked values',
    match: { jsonPath: { '$.lines[*].code': { none: 'blocked' } } }
  } });
  const noneMatch = await fetch(new URL(`/mock/collection/${collection.id}/orders-none`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: [{ code: 'safe' }, { code: 'available' }] })
  });
  assert.equal(noneMatch.status, 215); assert.equal(await noneMatch.text(), 'no blocked values');
  const noneMismatch = await fetch(new URL(`/mock/collection/${collection.id}/orders-none`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: [{ code: 'safe' }, { code: 'blocked' }] })
  });
  assert.equal(noneMismatch.status, 404);
  await addRequest({ name: 'invalid JSONPath mock', method: 'POST', url: 'https://api.example.test/invalid', mock: {
    status: 200, headers: {}, body: 'should not match', match: { jsonPath: { '$..sku': 'SKU-9' } }
  } });
  const invalidJsonPath = await fetch(new URL(`/mock/collection/${collection.id}/invalid`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: 'SKU-9' })
  });
  assert.equal(invalidJsonPath.status, 404);
}

async function checkRegexRules(addRequest, collection, backend) {
  await addRequest({ name: 'safe regex mock', method: 'POST', url: 'https://api.example.test/regex', mock: {
    status: 212, headers: { 'content-type': 'text/plain' }, body: 'matched regex',
    match: { regex: {
      headers: { 'x-tenant': '^blue-[A-Z]{1,4}$', 'x-scope': '^{{mockExpected}}$' },
      body: String.raw`^\{"kind":"invoice"\}$`
    } }
  } });
  const regexMatch = await fetch(new URL(`/mock/collection/${collection.id}/regex`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant': 'blue-AB', 'x-scope': 'environment-value' },
    body: JSON.stringify({ kind: 'invoice' })
  });
  assert.equal(regexMatch.status, 212); assert.equal(await regexMatch.text(), 'matched regex');
  const regexMismatch = await fetch(new URL(`/mock/collection/${collection.id}/regex`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant': 'blue-lower', 'x-scope': 'environment-value' },
    body: JSON.stringify({ kind: 'invoice' })
  });
  assert.equal(regexMismatch.status, 404);
  await addRequest({ name: 'unsafe regex mock', method: 'POST', url: 'https://api.example.test/unsafe-regex', mock: {
    status: 200, headers: {}, body: 'must not match', match: { regex: { body: '^(a+)+$' } }
  } });
  const unsafeRegex = await fetch(new URL(`/mock/collection/${collection.id}/unsafe-regex`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'aaaaaaaaaaaaaaaaaaaaaaaa'
  });
  assert.equal(unsafeRegex.status, 404);
}

test('collection mocks select the most specific matching request headers and JSON body subset', async (t) => {
  const { backend } = await withBackend(t);
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Conditional mocks' } });
  const addRequest = (body) => api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: body } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Mock scope override' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: { variables: [
    { key: 'mockExpected', value: 'collection-value' }, { key: 'collectionOnly', value: 'only-collection' }
  ] } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: environment.name, values: [
    { key: 'mockExpected', value: 'environment-value' }
  ] } });
  await api(backend.origin, '/api/environment/active', { body: { environmentId: environment.id } });
  await addRequest({ name: 'generic', method: 'GET', url: 'https://api.example.test/items', mock: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'generic' } });
  await addRequest({ name: 'tenant variant', method: 'GET', url: 'https://api.example.test/items', mock: { status: 201, headers: { 'content-type': 'text/plain' }, body: 'tenant blue', match: { headers: { 'X-Tenant': 'blue' } } } });
  await addRequest({ name: 'invoice variant', method: 'POST', url: 'https://api.example.test/items', mock: { status: 202, headers: { 'content-type': 'text/plain' }, body: 'invoice', match: { headers: { 'x-tenant': 'blue' }, body: { kind: 'invoice', metadata: { paid: true } } } } });
  const generic = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin));
  assert.equal(await generic.text(), 'generic');
  const tenant = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin), { headers: { 'X-Tenant': 'blue' } });
  assert.equal(tenant.status, 201); assert.equal(await tenant.text(), 'tenant blue');
  const wrongTenant = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin), { headers: { 'X-Tenant': 'red' } });
  assert.equal(await wrongTenant.text(), 'generic');
  const invoice = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant': 'blue' },
    body: JSON.stringify({ kind: 'invoice', metadata: { paid: true, source: 'api' }, extra: true })
  });
  assert.equal(invoice.status, 202); assert.equal(await invoice.text(), 'invoice');
  const notInvoice = await fetch(new URL(`/mock/collection/${collection.id}/items`, backend.origin), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant': 'blue' },
    body: JSON.stringify({ kind: 'invoice', metadata: { paid: false } })
  });
  assert.equal(notInvoice.status, 404);
  await checkMockVariables(addRequest, collection, backend);
  await checkJsonPathRules(addRequest, collection, backend);
  await checkRegexRules(addRequest, collection, backend);
});
