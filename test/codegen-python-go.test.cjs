'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generatePythonGoSnippet } = require('../backend/codegen-python-go.cjs');

test('Python Requests preserves URL query pairs, request fields, bearer auth, and raw bytes as text', () => {
  const output = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/items?existing=1',
    query: [{ key: 'tag', value: 'green' }, { key: 'disabled', value: 'x', enabled: false }],
    headers: { accept: 'application/json', 'x-label': "O'Reilly" },
    auth: { type: 'bearer', values: [{ key: 'token', value: 'secret-token' }] },
    bodyMode: 'raw', body: '{"ok":true}', disableCookies: true
  }, 'python', 'Requests');
  assert.match(output.snippet, /^import requests/m);
  assert.match(output.snippet, /params = \[\["tag", "green"\]\]/);
  assert.match(output.snippet, /"Authorization": "Bearer secret-token"/);
  assert.match(output.snippet, /"x-label": "O'Reilly"/);
  assert.match(output.snippet, /data="\{\\"ok\\":true\}"/);
  assert.match(output.snippet, /requests\.request\("POST"/);
  assert.deepEqual(output.warnings, []);
});

test('Python Requests maps Basic, API-key query, GraphQL, and URL-encoded duplicate fields', () => {
  const basic = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/graphql',
    auth: { type: 'basic', values: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }] },
    graphql: { query: 'query Q { item }', variables: { id: 7, flags: [true, null] } }, disableCookies: true
  }, 'python', 'requests');
  assert.match(basic.snippet, /auth=\["u", "p"\]/);
  assert.match(basic.snippet, /json=\{"query": "query Q \{ item \}", "variables": \{"id": 7, "flags": \[True, None\]\}\}/);
  const form = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/form', query: [],
    auth: { type: 'apikey', values: [{ key: 'key', value: 'api_key' }, { key: 'value', value: 'q&v' }, { key: 'addTo', value: 'query' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }], disableCookies: true
  }, 'python', 'Requests');
  assert.match(form.snippet, /params = \[\["api_key", "q&v"\]\]/);
  assert.match(form.snippet, /data=\[\["tag", "one"\], \["tag", "two"\]\]/);
});

test('Python Requests uses its Digest handler for challenge-response while other Python clients warn', () => {
  const request = { method: 'GET', url: 'https://api.example.test/digest', auth: { type: 'digest', values: [
    { key: 'username', value: 'ada' }, { key: 'password', value: 'digest-secret' }
  ] }, disableCookies: true };
  const requests = generatePythonGoSnippet(request, 'python', 'Requests');
  assert.match(requests.snippet, /from requests\.auth import HTTPDigestAuth/);
  assert.match(requests.snippet, /auth=HTTPDigestAuth\("ada", "digest-secret"\)/);
  assert.ok(requests.warnings.some((warning) => warning.includes('negotiates the server challenge')));
  const client = generatePythonGoSnippet(request, 'python', 'http.client');
  assert.ok(client.warnings.some((warning) => warning.includes('no built-in Digest handler')));
});

test('Python Requests keeps multipart fields and reports file path and handle requirements', () => {
  const output = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/upload', query: [], headers: { 'content-type': 'multipart/form-data' },
    bodyMode: 'formdata', bodyData: [
      { key: 'caption', value: 'hello' }, { key: 'asset', type: 'file', filename: 'fixture.bin' }
    ], disableCookies: true
  }, 'python', 'Requests');
  assert.match(output.snippet, /data=\[\["caption", "hello"\]\]/);
  assert.match(output.snippet, /files=\[\("asset", open\("fixture\.bin", 'rb'\)\)\]/);
  assert.ok(output.warnings.some((warning) => /placeholder/.test(warning)));
  assert.ok(output.warnings.some((warning) => /Close each/.test(warning)));
  assert.doesNotMatch(output.snippet, /Content-Type.*multipart/);
});

test('Python http.client incorporates query params and emits a bounded URL-encoded body', () => {
  const output = generatePythonGoSnippet({
    method: 'POST', url: 'http://api.example.test:8080/form?old=a%20b', query: [{ key: 'tag', value: 'x y' }],
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: 'pass' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'x', value: '1' }, { key: 'x', value: '2' }], disableCookies: true
  }, 'python', 'http.client');
  assert.match(output.snippet, /http\.client\.HTTPConnection\("api\.example\.test", 8080\)/);
  assert.match(output.snippet, /path = "\/form\?old=a\+b&tag=x\+y"/);
  assert.match(output.snippet, /headers\['Authorization'\] = 'Basic '/);
  assert.match(output.snippet, /"Content-Type": "application\/x-www-form-urlencoded"/);
  assert.match(output.snippet, /form = \[\["x", "1"\], \["x", "2"\]\]/);
  assert.match(output.snippet, /body = urlencode\(form\)/);
  assert.deepEqual(output.warnings, []);
});

test('Python http.client warns when multipart content cannot be represented and supports binary files', () => {
  const multipart = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata',
    bodyData: [{ key: 'file', type: 'file', filename: 'upload.bin' }], disableCookies: true
  }, 'python', 'http.client');
  assert.ok(multipart.warnings.some((warning) => /omits multipart file/.test(warning)));
  const binary = generatePythonGoSnippet({ method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', binaryFilename: 'payload.bin', disableCookies: true }, 'python', 'http.client');
  assert.match(binary.snippet, /with open\("payload\.bin", 'rb'\) as body_file/);
  assert.match(binary.snippet, /body=body/);
  assert.ok(binary.warnings.some((warning) => /placeholder/.test(warning)));
});

test('Go Native emits standard library request code with duplicate form fields and Basic auth', () => {
  const output = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/items?old=1', query: [{ key: 'tag', value: 'a b' }],
    headers: { accept: 'application/json' },
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: 'p"ass' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'k', value: '1' }, { key: 'k', value: '2' }], disableCookies: true
  }, 'go', 'Native');
  assert.match(output.snippet, /"net\/http"/);
  assert.match(output.snippet, /endpoint, err := url\.Parse\("https:\/\/api\.example\.test\/items\?old=1&tag=a\+b"\)/);
  assert.match(output.snippet, /form\.Add\("k", "1"\)/);
  assert.match(output.snippet, /form\.Add\("k", "2"\)/);
  assert.match(output.snippet, /req\.SetBasicAuth\("user", "p\\"ass"\)/);
  assert.doesNotMatch(output.snippet, /\n\t"bytes"/);
  assert.deepEqual(output.warnings, []);
});

test('Go Native generates runtime-bound multipart boundaries and binary file loading', () => {
  const multipart = generatePythonGoSnippet({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata',
    bodyData: [{ key: 'caption', value: 'hi' }, { key: 'asset', type: 'file', filename: 'asset.bin' }], disableCookies: true
  }, 'go', 'Native');
  assert.match(multipart.snippet, /multipart\.NewWriter\(&payload\)/);
  assert.match(multipart.snippet, /writer\.FormDataContentType\(\)/);
  assert.match(multipart.snippet, /os\.Open\("asset\.bin"\)/);
  assert.match(multipart.snippet, /req\.Header\.Set\("Content-Type", contentType\)/);
  const binary = generatePythonGoSnippet({ method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', binaryFilename: 'asset.bin', disableCookies: true }, 'go', 'Native');
  assert.match(binary.snippet, /os\.ReadFile\("asset\.bin"\)/);
  assert.match(binary.snippet, /bytes\.NewReader\(fileBody\)/);
});

test('Python and Go generators reject malformed inputs, bound data, and report unsupported auth', () => {
  assert.throws(() => generatePythonGoSnippet(null, 'python', 'Requests'), /request object/);
  assert.throws(() => generatePythonGoSnippet({ url: 'file:///etc/passwd' }, 'python', 'Requests'), /HTTP or HTTPS/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://user:pass@example.test/' }, 'go', 'Native'), /credentials/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', method: 'GRPC' }, 'go', 'Native'), /valid HTTP method/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', headers: { 'x-bad': 'one\ntwo' } }, 'python', 'Requests'), /line break/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', query: 'invalid' }, 'python', 'Requests'), /query must be an array/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', method: 'POST', bodyMode: 'raw', body: { bad: true } }, 'python', 'Requests'), /Request body must be text/);
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', query: Array.from({ length: 1001 }, (_, index) => ({ key: String(index), value: '' })) }, 'go', 'Native'), /1000 entry limit/);
  let deeplyNested = 'leaf';
  for (let index = 0; index < 70; index++) deeplyNested = [deeplyNested];
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/', graphql: { query: 'query Q { x }', variables: deeplyNested }, disableCookies: true }, 'python', 'Requests'), /nesting or item limit/);
  const unsupported = generatePythonGoSnippet({ url: 'https://example.test/', auth: { type: 'awsv4', values: [] }, disableCookies: true }, 'python', 'Requests');
  assert.ok(unsupported.warnings.some((warning) => /not signed or exchanged/.test(warning)));
  assert.throws(() => generatePythonGoSnippet({ url: 'https://example.test/' }, 'python', 'Unknown'), /Unsupported/);
});
