const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesMockJsonPath } = require('../backend/server.cjs');

test('mock JSONPath wildcard rules support existential, all, and none scalar matching', () => {
  const body = { items: [{ sku: 'SKU-9' }, { sku: 'SKU-9' }, { sku: 'SKU-12' }], status: 'ready' };
  const variables = { expectedSku: 'SKU-9', blockedSku: 'SKU-0' };

  assert.equal(matchesMockJsonPath(body, { '$.items[*].sku': 'SKU-9' }, variables), true);
  assert.equal(matchesMockJsonPath(body, { '$.items[*].sku': { all: '{{expectedSku}}' } }, variables), false);
  assert.equal(matchesMockJsonPath({ items: [{ sku: 'SKU-9' }, { sku: 'SKU-9' }] }, { '$.items[*].sku': { all: '{{expectedSku}}' } }, variables), true);
  assert.equal(matchesMockJsonPath(body, { '$.items[*].sku': { none: '{{blockedSku}}' } }, variables), true);
  assert.equal(matchesMockJsonPath({ items: [{ sku: 'SKU-9' }, { sku: 'SKU-0' }] }, { '$.items[*].sku': { none: '{{blockedSku}}' } }, variables), false);
  assert.equal(matchesMockJsonPath(body, { '$.status': { all: 'ready' } }, variables), true);
  assert.equal(matchesMockJsonPath({ items: [] }, { '$.items[*].sku': { none: 'SKU-0' } }, variables), false);
});

test('mock JSONPath operators reject malformed rules and missing paths fail closed', () => {
  const body = { items: [{ sku: 'SKU-9' }] };
  for (const rule of [
    { '$.items[*].sku': { some: 'SKU-9' } },
    { '$.items[*].sku': { all: ['SKU-9'] } },
    { '$.items[*].sku': { all: 'SKU-9', none: 'SKU-0' } },
    { '$..sku': { all: 'SKU-9' } }
  ]) assert.equal(matchesMockJsonPath(body, rule, {}), false);
  assert.equal(matchesMockJsonPath(body, { '$.missing[*].sku': { none: 'SKU-0' } }, {}), false);
});
