'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateDartPhpSnippet } = require('../backend/codegen-dart-php.cjs');

function request(overrides = {}) {
  return {
    method: 'POST',
    url: 'https://api.example.test/items?existing=one',
    query: [{ key: 'tag', value: 'a b' }, { key: 'off', value: 'ignored', enabled: false }],
    headers: { accept: 'application/json', 'x-label': "O'Reilly" },
    auth: { type: 'bearer', values: [{ key: 'token', value: 'token-value' }] },
    bodyMode: 'raw',
    body: '{"ok":true}',
    disableCookies: true,
    ...overrides
  };
}

test('Dart dio emits query, headers, bearer authorization, and raw request body', () => {
  const output = generateDartPhpSnippet(request(), 'dart', 'dio');
  assert.match(output.snippet, /package:dio\/dio\.dart/);
  assert.match(output.snippet, /https:\/\/api\.example\.test\/items\?existing=one&tag=a\+b/);
  assert.match(output.snippet, /"Authorization": "Bearer token-value"/);
  assert.match(output.snippet, /"x-label": "O'Reilly"/);
  assert.match(output.snippet, /data: "\{\\"ok\\":true\}"/);
  assert.match(output.snippet, /Options\(method: "POST"/);
  assert.deepEqual(output.warnings, []);
});

test('Dart http emits URL-encoded duplicate fields and Basic auth as request headers', () => {
  const output = generateDartPhpSnippet(request({
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: 'p:ss' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }]
  }), 'dart', 'http');
  assert.match(output.snippet, /package:http\/http\.dart/);
  assert.match(output.snippet, /Uri\.parse\("https:\/\/api\.example\.test\/items\?existing=one&tag=a\+b"\)/);
  assert.match(output.snippet, /Authorization.*Basic dXNlcjpwOnNz/);
  assert.match(output.snippet, /application\/x-www-form-urlencoded/);
  assert.match(output.snippet, /tag=one&tag=two/);
  assert.match(output.snippet, /request\.body =/);
  assert.deepEqual(output.warnings, []);
});

test('Dart generators handle GraphQL, API-key query auth, multipart files, and binary paths', () => {
  const gql = generateDartPhpSnippet(request({
    auth: { type: 'apikey', values: [{ key: 'key', value: 'api_key' }, { key: 'value', value: 'a&b' }, { key: 'addTo', value: 'query' }] },
    graphql: { query: 'query Q { item }', variables: { id: 7 } }, bodyMode: 'none', body: ''
  }), 'dart', 'dio');
  assert.match(gql.snippet, /api_key=a%26b/);
  assert.match(gql.snippet, /Content-Type/);
  assert.match(gql.snippet, /query Q \{ item \}/);
  assert.match(gql.snippet, /id.*7/);

  const multipart = generateDartPhpSnippet(request({
    bodyMode: 'formdata', body: '', bodyData: [{ key: 'name', value: 'asset' }, { key: 'file', filename: 'folder/asset.bin', type: 'file' }]
  }), 'dart', 'dio');
  assert.match(multipart.snippet, /FormData\(\)/);
  assert.match(multipart.snippet, /MultipartFile\.fromFile\("folder\/asset\.bin", filename: "asset\.bin"\)/);
  assert.ok(multipart.warnings.some((warning) => /file paths are placeholders/.test(warning)));

  const binary = generateDartPhpSnippet(request({ bodyMode: 'binary', binaryFilename: 'payload.bin', body: '' }), 'dart', 'http');
  assert.match(binary.snippet, /request\.bodyBytes = await File\("payload\.bin"\)\.readAsBytes\(\)/);
  assert.ok(binary.warnings.some((warning) => /Binary file path is a placeholder/.test(warning)));

  const dioBinary = generateDartPhpSnippet(request({ bodyMode: 'binary', binaryFilename: 'payload.bin', body: '' }), 'dart', 'dio');
  assert.match(dioBinary.snippet, /import 'dart:io';/);
  assert.match(dioBinary.snippet, /File\("payload\.bin"\)\.readAsBytes\(\)/);
});

test('Dart http builds multipart requests and reports duplicate field limitations', () => {
  const output = generateDartPhpSnippet(request({
    headers: { 'content-type': 'multipart/form-data', 'x-requested': 'local' },
    bodyMode: 'formdata', body: '',
    bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }, { key: 'upload', type: 'file', filename: 'upload.bin' }]
  }), 'dart', 'http');
  assert.match(output.snippet, /http\.MultipartRequest\("POST"/);
  assert.match(output.snippet, /request\.fields\["tag"\] = "one"/);
  assert.match(output.snippet, /MultipartFile\.fromPath\("upload", "upload\.bin"\)/);
  assert.match(output.snippet, /"x-requested"/);
  assert.doesNotMatch(output.snippet, /content-type/i);
  assert.ok(output.warnings.some((warning) => /duplicate multipart field names overwrite/.test(warning)));
});

test('PHP cURL generates a configured request with safely quoted headers and body', () => {
  const output = generateDartPhpSnippet(request({
    headers: { 'x-note': "'; system('whoami'); //" }, auth: { type: 'basic', values: [{ key: 'username', value: "user'one" }, { key: 'password', value: 'secret' }] }
  }), 'php', 'curl');
  assert.match(output.snippet, /curl_init\('https:\/\/api\.example\.test\/items\?existing=one&tag=a\+b'\)/);
  assert.match(output.snippet, /CURLOPT_CUSTOMREQUEST => 'POST'/);
  assert.match(output.snippet, /'Authorization: Basic dXNlcidvbmU6c2VjcmV0'/);
  assert.match(output.snippet, /x-note: \\'/);
  assert.match(output.snippet, /CURLOPT_POSTFIELDS => '\{"ok":true\}'/);
  assert.match(output.snippet, /curl_exec\(\$ch\)/);
  assert.doesNotMatch(output.snippet, /system\('whoami'\)/);
});

test('PHP cURL and Guzzle generate URL-encoded and multipart forms with explicit file placeholders', () => {
  const encoded = request({ bodyMode: 'urlencoded', body: '', bodyData: [{ key: 'q', value: 'one two' }, { key: 'q', value: 'three' }] });
  const curl = generateDartPhpSnippet(encoded, 'php', 'cURL');
  assert.match(curl.snippet, /CURLOPT_POSTFIELDS => 'q=one\+two&q=three'/);
  const guzzle = generateDartPhpSnippet(request({
    bodyMode: 'formdata', body: '', bodyData: [{ key: 'tag', value: 'green' }, { key: 'tag', value: 'blue' }, { key: 'upload', type: 'file', filename: 'upload.bin' }]
  }), 'php', 'Guzzle');
  assert.match(guzzle.snippet, /new \\GuzzleHttp\\Client/);
  assert.match(guzzle.snippet, /'multipart' => \[\['name' => 'tag', 'contents' => 'green'\], \['name' => 'tag', 'contents' => 'blue'\], \['name' => 'upload', 'contents' => fopen\('upload\.bin', 'rb'\)\]\]/);
  assert.ok(guzzle.warnings.some((warning) => /file paths are placeholders/.test(warning)));

  const curlMultipart = generateDartPhpSnippet(request({
    bodyMode: 'formdata', body: '', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }, { key: 'upload', type: 'file', filename: 'upload.bin' }]
  }), 'php', 'curl');
  assert.match(curlMultipart.snippet, /new CURLFile\('upload\.bin'\)/);
  assert.ok(curlMultipart.warnings.some((warning) => /duplicate field names/.test(warning)));
  assert.ok(curlMultipart.warnings.some((warning) => /file paths are placeholders/.test(warning)));

  const curlBinary = generateDartPhpSnippet(request({ bodyMode: 'binary', binaryFilename: 'body.bin', body: '' }), 'php', 'curl');
  assert.match(curlBinary.snippet, /file_get_contents\('body\.bin'\)/);
  assert.ok(curlBinary.warnings.some((warning) => /Binary file path is a placeholder/.test(warning)));

  const guzzleBinary = generateDartPhpSnippet(request({ bodyMode: 'binary', binaryFilename: 'body.bin', body: '' }), 'php', 'guzzle');
  assert.match(guzzleBinary.snippet, /'body' => fopen\('body\.bin', 'rb'\)/);
  assert.ok(guzzleBinary.warnings.some((warning) => /Binary file path is a placeholder/.test(warning)));
});

test('PHP Guzzle, HTTP_Request2, and pecl_http preserve standard request data', () => {
  const graphql = generateDartPhpSnippet(request({ graphql: { query: '{ item }', variables: { id: 1 } }, bodyMode: 'none' }), 'php', 'guzzle');
  assert.match(graphql.snippet, /'body' => '\{"query":"\{ item \}","variables":\{"id":1\}\}'/);
  assert.match(graphql.snippet, /\$client->request\('POST'/);

  const req2 = generateDartPhpSnippet(request({ bodyMode: 'urlencoded', body: '', bodyData: [{ key: 'x', value: 'y' }] }), 'php', 'HTTP_Request2');
  assert.match(req2.snippet, /new HTTP_Request2\(\)/);
  assert.match(req2.snippet, /setUrl\('https:\/\/api\.example\.test\/items\?existing=one&tag=a\+b'\)/);
  assert.match(req2.snippet, /setBody\('x=y'\)/);

  const pecl = generateDartPhpSnippet(request(), 'php', 'pecl_http');
  assert.match(pecl.snippet, /new http\\Client\\Request\('POST'/);
  assert.match(pecl.snippet, /\$request->setHeaders\(\[/);
  assert.match(pecl.snippet, /\$request->setBody\('\{"ok":true\}'\)/);
});

test('PHP HTTP_Request2 and pecl_http report unsupported multipart and binary files', () => {
  const input = request({ bodyMode: 'formdata', body: '', bodyData: [{ key: 'f', type: 'file', filename: 'f.bin' }] });
  for (const variant of ['HTTP_Request2', 'pecl_http']) {
    const output = generateDartPhpSnippet(input, 'php', variant);
    assert.ok(output.warnings.some((warning) => /multipart fields and file paths are omitted/.test(warning)));
  }
  const binary = generateDartPhpSnippet(request({ bodyMode: 'binary', binaryFilename: 'file.bin', body: '' }), 'php', 'pecl_http');
  assert.ok(binary.warnings.some((warning) => /Binary file contents are not loaded/.test(warning)));
});

test('Dart and PHP generators reject invalid requests and unknown variants', () => {
  assert.throws(() => generateDartPhpSnippet(null, 'dart', 'dio'), /request object/);
  assert.throws(() => generateDartPhpSnippet({ url: 'file:///etc/passwd' }, 'php', 'curl'), /HTTP or HTTPS/);
  assert.throws(() => generateDartPhpSnippet({ url: 'https://user:pass@example.test/' }, 'dart', 'http'), /credentials/);
  assert.throws(() => generateDartPhpSnippet({ url: 'https://example.test/', method: 'GRPC' }, 'php', 'guzzle'), /valid HTTP method/);
  assert.throws(() => generateDartPhpSnippet({ url: 'https://example.test/', headers: { 'x-bad': 'one\ntwo' } }, 'php', 'curl'), /line break/);
  assert.throws(() => generateDartPhpSnippet({ url: 'https://example.test/', query: 'nope' }, 'dart', 'dio'), /query must be an array/);
  assert.throws(() => generateDartPhpSnippet({ url: 'https://example.test/', method: 'POST', bodyMode: 'raw', body: { bad: true } }, 'php', 'guzzle'), /Request body must be text/);
  assert.throws(() => generateDartPhpSnippet(request(), 'dart', 'unknown'), /Unsupported/);
  assert.throws(() => generateDartPhpSnippet(request(), 'php', 'unknown'), /Unsupported/);
});
