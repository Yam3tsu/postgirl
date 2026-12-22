const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateFlowArray, evaluateFlowScalar, flowBranchMatches, parseFlowExpression, parseFlowJsonPath } = require('../backend/server.cjs');

test('Flow JSONPath parser accepts bounded properties and array indexes', () => {
  assert.deepEqual(parseFlowJsonPath('$.data.items[12].active'), [
    { key: 'data' }, { key: 'items' }, { index: 12 }, { key: 'active' }
  ]);
  assert.equal(parseFlowJsonPath('$'), null);
  assert.equal(parseFlowJsonPath('$..items'), null);
  assert.equal(parseFlowJsonPath('$.items[*]'), null);
  assert.equal(parseFlowJsonPath(`$.${'x'.repeat(256)}`), null);
});

test('Flow status-class branches inspect the preceding HTTP response', () => {
  assert.equal(flowBranchMatches({ kind: 'statusClass', value: '2xx' }, { code: 204, body: '' }), true);
  assert.equal(flowBranchMatches({ kind: 'statusClass', value: '4xx' }, { code: 404, body: '' }), true);
  assert.equal(flowBranchMatches({ kind: 'statusClass', value: '2xx' }, { code: 404, body: '' }), false);
  assert.equal(flowBranchMatches({ kind: 'statusClass', value: '2xx' }, null), false);
});

test('Flow JSONPath conditions compare scalar response values with strict types', () => {
  const response = { code: 200, body: JSON.stringify({ data: { items: [{ active: false }, { active: true }] } }) };
  assert.equal(flowBranchMatches({ kind: 'jsonPathEquals', path: '$.data.items[1].active', value: true }, response), true);
  assert.equal(flowBranchMatches({ kind: 'jsonPathEquals', path: '$.data.items[1].active', value: 'true' }, response), false);
  assert.equal(flowBranchMatches({ kind: 'jsonPathEquals', path: '$.data.items[0].active', value: false }, response), true);
});

test('Flow JSONPath conditions fail closed for missing, invalid, non-JSON, or oversized response bodies', () => {
  const condition = { kind: 'jsonPathEquals', path: '$.ok', value: true };
  assert.equal(flowBranchMatches(condition, { body: '{"other":true}' }), false);
  assert.equal(flowBranchMatches(condition, { body: 'not JSON' }), false);
  assert.equal(flowBranchMatches({ ...condition, path: '$..ok' }, { body: '{"ok":true}' }), false);
  assert.equal(flowBranchMatches(condition, { body: `{"ok":true,"padding":"${'x'.repeat(1024 * 1024)}"}` }), false);
  assert.equal(flowBranchMatches({ ...condition, kind: 'unsupported' }, { body: '{"ok":true}' }), false);
});

test('Flow expression parser accepts bounded status, JSONPath, comparison, and boolean expressions', () => {
  const expression = 'response.status >= 200 && response.status < 300 && jsonPath("$.ok") === true';
  assert.ok(parseFlowExpression(expression));
  assert.equal(parseFlowExpression('process.exit()'), null);
  assert.equal(parseFlowExpression('response.status === 200; globalThis.pwned = true'), null);
  assert.equal(parseFlowExpression(`response.status === ${'1'.repeat(513)}`), null);
  assert.equal(parseFlowExpression(`!${'('.repeat(18)}true${')'.repeat(18)}`), null);
});

test('Flow expressions short-circuit bounded boolean and typed comparisons over the previous response', () => {
  const condition = { kind: 'expression', expression: 'response.status >= 200 && response.status < 300 && jsonPath("$.ok") === true' };
  assert.equal(flowBranchMatches(condition, { code: 204, body: '{"ok":true}' }), true);
  assert.equal(flowBranchMatches(condition, { code: 404, body: 'invalid JSON' }), false);
  assert.equal(flowBranchMatches(condition, { code: 200, body: '{"ok":"true"}' }), false);
  assert.equal(flowBranchMatches({ kind: 'expression', expression: 'response.status === 404 || body === "fallback"' }, { code: 404, body: '' }), true);
  assert.equal(flowBranchMatches({ kind: 'expression', expression: '!jsonPath("$.missing")' }, { code: 200, body: '{"ok":true}' }), false);
  assert.equal(flowBranchMatches({ kind: 'expression', expression: 'jsonPath("$.ok")' }, { code: 200, body: '{"ok":1}' }), false);
});

test('Flow expressions can branch on a named pm.test result and fail closed for missing tests', () => {
  const condition = { kind: 'expression', expression: 'test("response is valid") === true' };
  assert.equal(flowBranchMatches(condition, { tests: [{ name: 'response is valid', passed: true }] }), true);
  assert.equal(flowBranchMatches(condition, { tests: [{ name: 'response is valid', passed: false }] }), false);
  assert.equal(flowBranchMatches(condition, { tests: [{ name: 'other', passed: true }] }), false);
  assert.equal(parseFlowExpression('test("" )'), null);
  assert.equal(parseFlowExpression(`test("${'n'.repeat(129)}")`), null);
});

test('Flow transform expressions return only bounded JSON scalars', () => {
  const response = { code: 201, body: '{"id":"item-42","count":3,"active":true,"empty":null}' };
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.id")', response), { valid: true, value: 'item-42' });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.count")', response), { valid: true, value: 3 });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.active")', response), { valid: true, value: true });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.empty")', response), { valid: true, value: null });
  assert.deepEqual(evaluateFlowScalar('response.status', response), { valid: true, value: 201 });
  assert.deepEqual(evaluateFlowScalar('body', response), { valid: true, value: response.body });
});

test('Flow transforms fail closed for missing, invalid, structured, non-finite, and oversized values', () => {
  const response = { code: 200, body: '{"object":{"id":1},"array":[1,2]}' };
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.missing")', response), { valid: false });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.object")', response), { valid: false });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.array")', response), { valid: false });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.id")', { code: 200, body: 'not JSON' }), { valid: false });
  assert.deepEqual(evaluateFlowScalar('process.exit()', response), { valid: false });
  assert.deepEqual(evaluateFlowScalar('1 / 0', response), { valid: false });
  assert.deepEqual(evaluateFlowScalar('jsonPath("$.value")', { code: 200, body: JSON.stringify({ value: 'x'.repeat(1024 * 1024 + 1) }) }), { valid: false });
  assert.deepEqual(evaluateFlowScalar('true', null), { valid: false });
});

test('Flow For Each expression returns bounded arrays and rejects scalar, missing, invalid, or oversized data', () => {
  const response = { code: 200, body: '{"items":[{"id":"a"},{"id":"b"}]}' };
  assert.deepEqual(evaluateFlowArray('jsonPath("$.items")', response), { valid: true, value: [{ id: 'a' }, { id: 'b' }] });
  assert.deepEqual(evaluateFlowArray('jsonPath("$.missing")', response), { valid: false });
  assert.deepEqual(evaluateFlowArray('response.status', response), { valid: false });
  assert.deepEqual(evaluateFlowArray('jsonPath("$.object")', { body: '{"object":{"id":1}}' }), { valid: false });
  assert.deepEqual(evaluateFlowArray('jsonPath("$.items")', { body: 'not JSON' }), { valid: false });
  const rows = Array.from({ length: 101 }, (_, index) => index);
  assert.deepEqual(evaluateFlowArray('jsonPath("$.items")', { body: JSON.stringify({ items: rows }) }), { valid: false });
  assert.deepEqual(evaluateFlowArray('jsonPath("$.items")', { body: `{"items":["${'x'.repeat(1024 * 1024)}"]}` }), { valid: false });
  assert.deepEqual(evaluateFlowArray('process.exit()', response), { valid: false });
  assert.deepEqual(evaluateFlowArray('jsonPath("$.items")', null), { valid: false });
});
