const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareRequestInput } = require('../backend/request-input.cjs');

test('request preparation keeps URL metadata separate from user headers', () => {
  const request = {
    method: 'post', url: 'https://example.test/{{path}}?page=1',
    query: [{ key: 'name', value: '{{name}}' }, { key: 'skip', value: 'no', enabled: false }],
    headers: { __url: 'user header', 'Content-Type': 'text/plain' },
    bodyMode: 'urlencoded', bodyData: [{ key: 'name', value: '{{name}}' }]
  };
  const { method, requestUrl, headers, body } = prepareRequestInput(request, { path: 'users', name: 'A & B' });
  assert.equal(method, 'POST');
  assert.equal(requestUrl.href, 'https://example.test/users?page=1&name=A+%26+B');
  assert.deepEqual(headers, request.headers);
  assert.equal(body, 'name=A+%26+B');
});

test('GraphQL input interpolates nested variables and leaves unknown tokens intact', () => {
  const request = { url: 'https://example.test', graphql: { query: '{{query}}', variables: { ids: ['{{id}}', '{{other}}'] } } };
  const { method, headers, body } = prepareRequestInput(request, { id: 2, query: '{ viewer }' });
  assert.equal(method, 'POST');
  assert.deepEqual(headers, { 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(body), { query: '{ viewer }', variables: { ids: ['2', '{{other}}'] } });
});
