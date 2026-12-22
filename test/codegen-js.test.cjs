'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { generateJavaScriptSnippet, JAVASCRIPT_SNIPPET_VARIANTS } = require('../backend/codegen-js.cjs');

const variants = ['Fetch', 'XHR', 'jQuery', 'Axios', 'Native', 'Request', 'Unirest'];

function assertParses(snippet) {
  assert.doesNotThrow(() => new vm.Script(snippet));
}

test('all original JavaScript and Node.js variants generate parseable snippets', () => {
  assert.deepEqual(JAVASCRIPT_SNIPPET_VARIANTS, variants);
  for (const variant of variants) {
    const generated = generateJavaScriptSnippet({
      method: 'GET', url: 'https://api.example.test/resource', disableCookies: true
    }, variant);
    assert.equal(typeof generated.snippet, 'string', variant);
    assert.ok(generated.snippet.length > 0, variant);
    assert.deepEqual(generated.warnings, [], variant);
    assertParses(generated.snippet);
  }
});

test('request URL, query, headers and Bearer auth are composed for every variant', () => {
  const input = {
    method: 'post', url: 'https://api.example.test/items?existing=1#section',
    query: [{ key: 'tag', value: 'blue sky' }, { key: 'skip', value: 'x', enabled: false }],
    headers: [
      { key: 'Accept', value: 'application/json' },
      { key: 'authorization', value: 'stale' },
      { key: 'X-Test', value: 'old' },
      { key: 'x-test', value: 'new' },
      { key: 'Host', value: 'ignored.example' }
    ],
    auth: { type: 'bearer', values: [{ key: 'token', value: "secret'value" }] },
    bodyMode: 'raw', body: '{"ok":true}', disableCookies: true
  };
  for (const variant of variants) {
    const generated = generateJavaScriptSnippet(input, variant);
    const output = generated.snippet;
    assertParses(output);
    assert.match(output, /existing=1&tag=blue\+sky/);
    assert.doesNotMatch(output, /skip=x/);
    assert.match(output, /application\/json/);
    assert.match(output, /Authorization/);
    assert.match(output, /Bearer secret/);
    assert.match(output, /x-test/);
    assert.doesNotMatch(output, /ignored\.example/);
    assert.deepEqual(generated.warnings, []);
  }
});

test('Basic and API key auth use safe headers or query parameters', () => {
  const basic = generateJavaScriptSnippet({
    url: 'https://api.example.test/', method: 'GET', disableCookies: true,
    auth: { type: 'basic', values: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p:ass' }] }
  }, 'Fetch');
  assert.match(basic.snippet, /Basic dTpwOmFzcw==/);

  const headerKey = generateJavaScriptSnippet({
    url: 'https://api.example.test/', method: 'GET', disableCookies: true,
    auth: { type: 'apikey', values: [{ key: 'key', value: 'x-api-key' }, { key: 'value', value: 'secret' }] }
  }, 'Native');
  assert.match(headerKey.snippet, /x-api-key/);
  assert.match(headerKey.snippet, /secret/);

  const queryKey = generateJavaScriptSnippet({
    url: 'https://api.example.test/?api=old', method: 'GET', disableCookies: true,
    auth: { type: 'apikey', values: [{ key: 'key', value: 'api' }, { key: 'value', value: 'new value' }, { key: 'addTo', value: 'query' }] }
  }, 'Request');
  assert.match(queryKey.snippet, /api=new\+value/);
  assert.doesNotMatch(queryKey.snippet, /api=old/);
});

test('JavaScript variants embed an locally generated JWT in headers or query parameters', () => {
  const request = { method: 'GET', url: 'https://api.example.test/jwt', auth: { type: 'jwt', values: [
    { key: 'algorithm', value: 'HS256' }, { key: 'secret', value: 'snippet-secret' }, { key: 'payload', value: '{"sub":"ada"}' }
  ] }, disableCookies: true };
  const header = generateJavaScriptSnippet(request, 'Fetch');
  const embedded = header.snippet.match(/Authorization\\":\\"Bearer ([A-Za-z0-9._-]+)/)?.[1];
  assert.ok(embedded);
  assert.deepEqual(JSON.parse(Buffer.from(embedded.split('.')[1], 'base64url')), { sub: 'ada' });
  const query = generateJavaScriptSnippet({ ...request, auth: { ...request.auth, values: [...request.auth.values, { key: 'addTokenTo', value: 'queryParam' }] } }, 'Fetch');
  assert.match(query.snippet, /[?&]token=/);
});

test('GraphQL and URL-encoded request bodies preserve query, variables and enabled form rows', () => {
  const graphql = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/graphql',
    graphql: { query: 'query Q { hello }', variables: { id: 3 } }, disableCookies: true
  }, 'Fetch');
  assert.match(graphql.snippet, /"method": "POST"/);
  assert.match(graphql.snippet, /application\/json/);
  assert.match(graphql.snippet, /query Q/);
  assert.match(graphql.snippet, /variables/);
  assert.match(graphql.snippet, /id/);
  assertParses(graphql.snippet);

  for (const variant of variants) {
    const encoded = generateJavaScriptSnippet({
      method: 'POST', url: 'https://api.example.test/form', bodyMode: 'urlencoded', disableCookies: true,
      bodyData: [{ key: 'name', value: 'A B' }, { key: 'skip', value: 'x', enabled: false }]
    }, variant);
    assert.match(encoded.snippet, /application\/x-www-form-urlencoded/);
    assert.match(encoded.snippet, /name\+?=A\+B/);
    assert.doesNotMatch(encoded.snippet, /skip/);
    assertParses(encoded.snippet);
  }
});

test('multipart bodies generate supported runtime forms or a clear native-client warning', () => {
  const input = {
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata', disableCookies: true,
    headers: { 'Content-Type': 'multipart/form-data' },
    bodyData: [
      { key: 'title', value: "O'Reilly" },
      { key: 'upload', type: 'file', filename: 'hello.txt', contentType: 'text/plain', fileBase64: 'aGVsbG8=' },
      { key: 'unused', type: 'file', filename: 'missing.bin', fileBase64: '', enabled: false }
    ]
  };
  for (const variant of variants) {
    const generated = generateJavaScriptSnippet(input, variant);
    assertParses(generated.snippet);
    assert.doesNotMatch(generated.snippet, /Content-Type.*multipart\/form-data/);
    if (variant === 'Native') {
      assert.ok(generated.warnings.some((warning) => warning.includes('Multipart bodies are omitted')));
      assert.doesNotMatch(generated.snippet, /aGVsbG8=/);
    } else {
      assert.match(generated.snippet, /O'Reilly/);
      assert.match(generated.snippet, /aGVsbG8=/);
    }
    assert.ok(generated.warnings.some((warning) => warning.includes('configured multipart Content-Type')));
  }
});

test('binary body bytes are embedded safely, while unavailable files have runtime-specific warnings', () => {
  for (const variant of variants) {
    const binary = generateJavaScriptSnippet({
      method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary',
      binaryBase64: 'AP8=', binaryFilename: 'data.bin', binaryContentType: 'application/custom', disableCookies: true
    }, variant);
    assertParses(binary.snippet);
    assert.match(binary.snippet, /AP8=/);
    assert.match(binary.snippet, /application\/custom/);
    assert.deepEqual(binary.warnings, []);

    const pathOnly = generateJavaScriptSnippet({
      method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary',
      binaryFilename: '/tmp/data.bin', disableCookies: true
    }, variant);
    assertParses(pathOnly.snippet);
    if (['Fetch', 'XHR', 'jQuery'].includes(variant)) {
      assert.ok(pathOnly.warnings.some((warning) => warning.includes('Browser snippets cannot read a local file path')));
      assert.doesNotMatch(pathOnly.snippet, /readFileSync/);
    } else {
      assert.ok(pathOnly.warnings.some((warning) => warning.includes('reads the configured local filename')));
      assert.match(pathOnly.snippet, /readFileSync/);
    }
  }
});

test('unrepresentable auth, scripts, variables and Cookie Jar state are reported', () => {
  const generated = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/{{resource}}?q={{query}}',
    auth: { type: 'awsv4', values: [] }, preRequest: 'pm.environment.set(...)', tests: 'pm.test(...)'
  }, 'Fetch');
  assert.ok(generated.warnings.some((warning) => warning.includes('awsv4')));
  assert.ok(generated.warnings.some((warning) => warning.includes('{{variables}}')));
  assert.ok(generated.warnings.some((warning) => warning.includes('Pre-request and test scripts')));
  assert.ok(generated.warnings.some((warning) => warning.includes('Cookie Jar')));
  assertParses(generated.snippet);

  const noOAuthToken = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/', disableCookies: true,
    auth: { type: 'oauth2code', values: [] }
  }, 'Fetch');
  assert.ok(noOAuthToken.warnings.some((warning) => warning.includes('No current OAuth access token')));
  assert.ok(noOAuthToken.warnings.some((warning) => warning.includes('authorization and refresh')));

  const expired = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/', disableCookies: true,
    auth: { type: 'oauth2code', values: [{ key: 'accessToken', value: 'stale' }, { key: 'expiresAt', value: '1' }] }
  }, 'Fetch');
  assert.match(expired.snippet, /Bearer stale/);
  assert.ok(expired.warnings.some((warning) => warning.includes('access token is expired')));

  const clientCredentials = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/', disableCookies: true,
    auth: { type: 'oauth2', values: [] }
  }, 'Fetch');
  assert.ok(clientCredentials.warnings.some((warning) => warning.includes('client-credentials')));
  assert.throws(() => generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/', disableCookies: true,
    auth: { type: 'oauth2code', values: [{ key: 'accessToken', value: 'token' }, { key: 'tokenType', value: 'Custom' }] }
  }, 'Fetch'), /Unsupported OAuth token type/);
});

test('missing multipart and binary bytes, unknown body modes and GET body behavior are explicit', () => {
  const missingFile = generateJavaScriptSnippet({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata', disableCookies: true,
    bodyData: [{ key: 'file', type: 'file', filename: 'not-present.bin' }]
  }, 'Fetch');
  assert.ok(missingFile.warnings.some((warning) => warning.includes('bytes are unavailable')));
  assertParses(missingFile.snippet);

  const missingBinary = generateJavaScriptSnippet({
    method: 'PUT', url: 'https://api.example.test/upload', bodyMode: 'binary', disableCookies: true
  }, 'Request');
  assert.ok(missingBinary.warnings.some((warning) => warning.includes('source filename are unavailable')));

  const unknownBody = generateJavaScriptSnippet({
    method: 'POST', url: 'https://api.example.test/', bodyMode: 'mystery', disableCookies: true
  }, 'Fetch');
  assert.ok(unknownBody.warnings.some((warning) => warning.includes('Body mode “mystery”')));

  const getBody = generateJavaScriptSnippet({
    method: 'GET', url: 'https://api.example.test/', bodyMode: 'raw', body: 'discarded', disableCookies: true
  }, 'Fetch');
  assert.doesNotMatch(getBody.snippet, /discarded/);
  assert.ok(getBody.warnings.some((warning) => warning.includes('omits the body for GET')));
});

test('hostile text remains data and every generated source stays syntactically valid', () => {
  const attack = `'; globalThis.pwned = true; //"\u2028`;
  for (const variant of variants) {
    const generated = generateJavaScriptSnippet({
      method: 'POST', url: 'https://api.example.test/', disableCookies: true,
      headers: { 'x-hostile': attack }, bodyMode: 'raw', body: `${attack}\nline`
    }, variant);
    assertParses(generated.snippet);
    assert.equal(generated.snippet.includes('globalThis.pwned = true; //'), true);
  }
});

test('invalid requests, headers, query, auth and body inputs fail closed', () => {
  assert.throws(() => generateJavaScriptSnippet(null, 'Fetch'), /request object/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test' }, 'curl'), /Unsupported JavaScript snippet variant/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'file:///tmp/input' }, 'Fetch'), /HTTP or HTTPS/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://user:pass@example.test/' }, 'Fetch'), /credentials/);
  assert.throws(() => generateJavaScriptSnippet({ method: 'GRPC', url: 'https://example.test' }, 'Fetch'), /valid HTTP method/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', headers: { 'bad header': 'x' } }, 'Fetch'), /Invalid request header/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', headers: { 'x-test': 'one\ntwo' } }, 'Fetch'), /line break/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', query: 'bad' }, 'Fetch'), /query must be an array/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', query: [null] }, 'Fetch'), /invalid entry/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', auth: { type: 'bearer', values: 'bad' } }, 'Fetch'), /values must be an array/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', bodyMode: 'raw', body: {} }, 'Fetch'), /Request body must be text/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', bodyMode: 'binary', binaryBase64: 'not-base64!' }, 'Fetch'), /valid Base64/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', bodyMode: 'raw', body: 'x'.repeat(4 * 1024 * 1024 + 1) }, 'Fetch'), /too large/);
  assert.throws(() => generateJavaScriptSnippet({ url: 'https://example.test', graphql: { query: 'query', variables: 1n } }, 'Fetch'), /JSON-serializable/);
});
