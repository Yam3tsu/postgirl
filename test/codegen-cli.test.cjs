'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateCliLanguageSnippet } = require('../backend/codegen-cli.cjs');

test('HTTPie emits a safely quoted request with headers, query, raw body, and follow redirects', () => {
  const output = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test/items?existing=1', query: [{ key: 'tag', value: 'green space' }],
    headers: { accept: 'application/json', 'x-quote': "O'Reilly" },
    auth: { type: 'bearer', values: [{ key: 'token', value: "a'b" }] },
    bodyMode: 'raw', body: '{"message":"hello"}', disableCookies: true
  }, 'shell', 'Httpie');
  assert.match(output.snippet, /^'http' \\\n/m);
  assert.match(output.snippet, /'--follow'/);
  assert.match(output.snippet, /'https:\/\/api\.example\.test\/items\?existing=1&tag=green\+space'/);
  assert.match(output.snippet, /'Authorization:Bearer a'\\''b'/);
  assert.match(output.snippet, /'--raw' \\\n  '\{"message":"hello"\}'/);
  assert.deepEqual(output.warnings, []);
});

test('HTTPie uses native form and multipart syntax and warns on file placeholders', () => {
  const form = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test/form', bodyMode: 'urlencoded',
    bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }], disableCookies: true
  }, 'shell', 'httpie');
  assert.match(form.snippet, /'--form'/);
  assert.match(form.snippet, /'tag=one'/);
  assert.match(form.snippet, /'tag=two'/);
  const multipart = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata',
    bodyData: [{ key: 'note', value: 'hello' }, { key: 'asset', type: 'file', filename: 'asset.bin' }], disableCookies: true
  }, 'shell', 'Httpie');
  assert.match(multipart.snippet, /'--multipart'/);
  assert.match(multipart.snippet, /'asset@asset\.bin'/);
  assert.ok(multipart.warnings.some((warning) => /placeholders/.test(warning)));
});

test('wget emits method, Basic or bearer headers, body, and output to stdout', () => {
  const output = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test/items?x=1', headers: { accept: 'application/json' },
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: 'p\'ass' }] },
    bodyMode: 'raw', body: 'a b\nline', disableCookies: true
  }, 'shell', 'wget');
  assert.match(output.snippet, /'wget'/);
  assert.match(output.snippet, /'--output-document=-'/);
  assert.match(output.snippet, /'--method=POST'/);
  assert.match(output.snippet, /'--header=Authorization: Basic dXNlcjpwJ2Fzcw=='/);
  assert.match(output.snippet, /'--body-data=a b/);
  assert.match(output.snippet, /'https:\/\/api\.example\.test\/items\?x=1'/);
});

test('wget reports multipart and binary bodies it cannot reproduce', () => {
  const multipart = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata',
    bodyData: [{ key: 'x', value: '1' }, { key: 'file', type: 'file', filename: 'a.bin' }], disableCookies: true
  }, 'shell', 'wget');
  assert.ok(multipart.warnings.some((warning) => /omits multipart/.test(warning)));
  const binary = generateCliLanguageSnippet({ method: 'PUT', url: 'https://api.example.test/', bodyMode: 'binary', binaryFilename: 'data.bin', disableCookies: true }, 'shell', 'wget');
  assert.ok(binary.warnings.some((warning) => /Binary file contents/.test(warning)));
});

test('HTTP message emits origin-form request target, host, body, and configured authorization', () => {
  const output = generateCliLanguageSnippet({
    method: 'POST', url: 'https://api.example.test:8443/v1/item?old=1', query: [{ key: 'tag', value: 'a b' }],
    headers: { 'content-type': 'application/json' },
    auth: { type: 'bearer', values: [{ key: 'token', value: 'access' }] },
    bodyMode: 'raw', body: '{"id":1}', disableCookies: true
  }, 'HTTP', 'HTTP');
  assert.match(output.snippet, /^POST \/v1\/item\?old=1&tag=a\+b HTTP\/1\.1\r\n/);
  assert.match(output.snippet, /Host: api\.example\.test:8443/);
  assert.match(output.snippet, /Authorization: Bearer access/);
  assert.match(output.snippet, /\r\n\r\n\{"id":1\}$/);
});

test('HTTP message warns that file bodies are placeholders and rejects invalid methods', () => {
  const output = generateCliLanguageSnippet({ method: 'PUT', url: 'https://api.example.test/', bodyMode: 'binary', binaryFilename: 'data.bin', disableCookies: true }, 'http', 'http');
  assert.ok(output.warnings.some((warning) => /File contents/.test(warning)));
  const multipart = generateCliLanguageSnippet({ method: 'POST', url: 'https://api.example.test/', bodyMode: 'formdata', bodyData: [{ key: 'note', value: 'text' }], disableCookies: true }, 'http', 'http');
  assert.ok(multipart.warnings.some((warning) => /Multipart body fields/.test(warning)));
  assert.throws(() => generateCliLanguageSnippet({ method: 'MQTT', url: 'https://api.example.test/' }, 'http', 'HTTP'), /valid HTTP method/);
  assert.throws(() => generateCliLanguageSnippet({ url: 'file:///tmp/a' }, 'shell', 'wget'), /HTTP or HTTPS/);
});
