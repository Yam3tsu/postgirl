'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateCompiledLanguageSnippet, COMPILED_CODEGEN_TARGETS } = require('../backend/codegen-compiled.cjs');

const targets = [
  ['csharp', 'HttpClient', /HttpRequestMessage/],
  ['csharp', 'RestSharp', /RestRequest/],
  ['java', 'OkHttp', /new OkHttpClient/],
  ['java', 'Unirest', /Unirest\.request/],
  ['kotlin', 'Okhttp', /OkHttpClient\(\)/],
  ['objective-c', 'NSURLSession', /NSMutableURLRequest/],
  ['swift', 'URLSession', /URLRequest/]
];

function generate(request, language, variant) {
  return generateCompiledLanguageSnippet(request, { language, variant });
}

function auth(type, values) { return { type, values: Object.entries(values).map(([key, value]) => ({ key, value })) }; }

test('compiled target registry includes the seven supported language variants', () => {
  assert.deepEqual(COMPILED_CODEGEN_TARGETS, [
    'csharp.HttpClient', 'csharp.RestSharp', 'java.OkHttp', 'java.Unirest',
    'kotlin.Okhttp', 'objective-c.NSURLSession', 'swift.URLSession'
  ]);
});

test('every compiled variant generates method, composed URL, headers, bearer auth, and body', () => {
  for (const [language, variant, shape] of targets) {
    const output = generate({
      method: 'POST', url: 'https://api.example.test/v1/items?existing=1#fragment',
      query: [{ key: 'tag', value: 'one two' }, { key: 'skip', value: 'x', enabled: false }],
      headers: { accept: 'application/json', 'x-label': "O'Reilly" },
      auth: auth('bearer', { token: 'access-token' }),
      bodyMode: 'raw', body: '{"ok":true}', disableCookies: true
    }, language, variant);
    assert.match(output.snippet, shape, `${language} ${variant} has its client API`);
    assert.match(output.snippet, /https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=one\+two/);
    assert.match(output.snippet, /POST|Method\.Post/);
    assert.match(output.snippet, /Authorization/);
    assert.match(output.snippet, /Bearer access-token/);
    assert.match(output.snippet, /application\/json|text\/plain;charset=UTF-8/);
    assert.match(output.snippet, /\{\\"ok\\":true\}/);
    assert.match(output.snippet, /x-label/);
    assert.match(output.snippet, /O'Reilly/);
    assert.deepEqual(output.warnings, []);
  }
});

test('all targets represent Basic authorization and API-key query auth safely', () => {
  for (const [language, variant] of targets) {
    const basic = generate({
      url: 'https://api.example.test/private', auth: auth('basic', { username: 'reader', password: 'p:a:ss' }), disableCookies: true
    }, language, variant);
    const expected = Buffer.from('reader:p:a:ss').toString('base64');
    assert.ok(basic.snippet.includes(expected), `${language} ${variant} includes encoded Basic auth`);

    const key = generate({
      url: 'https://api.example.test/search',
      auth: auth('apikey', { key: 'api key', value: 'a&b', addTo: 'query' }), disableCookies: true
    }, language, variant);
    assert.match(key.snippet, /api\+key=a%26b/);
  }
  const headerKey = generate({
    url: 'https://api.example.test/search',
    auth: auth('apikey', { key: 'X-Api-Key', value: 'a&b', addTo: 'header' }), disableCookies: true
  }, 'java', 'OkHttp');
  assert.match(headerKey.snippet, /X-Api-Key.*a&b/);
  assert.throws(() => generate({
    url: 'https://api.example.test/search', auth: auth('apikey', { key: 'bad name', value: 'x' })
  }, 'java', 'OkHttp'), /Invalid API key header/);
});

test('GraphQL and URL-encoded forms become JSON and bounded encoded bodies', () => {
  const graphql = generate({
    url: 'https://api.example.test/graphql', graphql: { query: 'query Item { item }', variables: { id: 7, enabled: true } }, disableCookies: true
  }, 'java', 'Unirest');
  assert.match(graphql.snippet, /Content-Type/);
  assert.match(graphql.snippet, /query Item/);
  const graphqlBody = JSON.stringify({ query: 'query Item { item }', variables: { id: 7, enabled: true } });
  assert.ok(graphql.snippet.includes(JSON.stringify(graphqlBody)));

  const form = generate({
    method: 'PUT', url: 'https://api.example.test/form', bodyMode: 'urlencoded',
    bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two & 3' }, { key: 'skip', value: 'x', enabled: false }], disableCookies: true
  }, 'csharp', 'HttpClient');
  assert.match(form.snippet, /application\/x-www-form-urlencoded/);
  assert.match(form.snippet, /tag=one&tag=two\+%26\+3/);
});

test('header arrays preserve enabled values, replace duplicate names, and omit transport-owned headers', () => {
  const output = generate({
    url: 'https://api.example.test/', disableCookies: true,
    headers: [
      { key: 'X-Trace', value: 'first' }, { key: 'x-trace', value: 'last' },
      { key: 'X-Disabled', value: 'hidden', disabled: true }, { key: 'Host', value: 'example.test' },
      { key: 'Content-Length', value: '999' }, { key: 'Connection', value: 'close' }
    ]
  }, 'java', 'OkHttp');
  assert.match(output.snippet, /x-trace.*last/);
  assert.doesNotMatch(output.snippet, /first|X-Disabled|Host|Content-Length|Connection|999|close/);
  assert.throws(() => generate({ url: 'https://api.example.test/', headers: ['not a header'] }, 'java', 'OkHttp'), /invalid entry/);
});

test('OkHttp variants provide an empty body for verbs whose API requires one', () => {
  const java = generate({ method: 'POST', url: 'https://api.example.test/', disableCookies: true }, 'java', 'OkHttp');
  assert.match(java.snippet, /RequestBody\.create\(MediaType\.parse\("application\/octet-stream"\), ""\)/);
  const kotlin = generate({ method: 'PATCH', url: 'https://api.example.test/', disableCookies: true }, 'kotlin', 'Okhttp');
  assert.match(kotlin.snippet, /ByteArray\(0\)\.toRequestBody/);
  const get = generate({ method: 'GET', url: 'https://api.example.test/', disableCookies: true }, 'java', 'OkHttp');
  assert.match(get.snippet, /\.method\("GET", null\)/);
});

test('multipart and binary modes are omitted with actionable warnings', () => {
  const multipart = generate({
    method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata',
    headers: { 'content-type': 'multipart/form-data' }, bodyData: [{ key: 'asset', type: 'file', filename: 'fixture.bin' }], disableCookies: true
  }, 'swift', 'URLSession');
  assert.ok(multipart.warnings.some((warning) => /Multipart body is omitted/.test(warning)));
  assert.doesNotMatch(multipart.snippet, /multipart\/form-data/);

  const binary = generate({
    method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', binaryFilename: 'payload.bin', disableCookies: true
  }, 'java', 'OkHttp');
  assert.ok(binary.warnings.some((warning) => /payload\.bin.*omitted/.test(warning)));
  const noPath = generate({ method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', disableCookies: true }, 'java', 'OkHttp');
  assert.ok(noPath.warnings.some((warning) => /no source filename/.test(warning)));
});

test('unknown auth, scripts, cookies, variables, and GET bodies are reported', () => {
  const output = generate({
    method: 'GET', url: 'https://{{host}}.example.test/path', bodyMode: 'raw', body: 'ignored',
    auth: auth('awsv4', {}), tests: 'pm.test(...)', disableCookies: false
  }, 'java', 'OkHttp');
  assert.equal(output.snippet.includes('ignored'), false);
  assert.ok(output.warnings.some((warning) => /valid HTTP method/.test(warning)) === false);
  assert.ok(output.warnings.some((warning) => /Authorization mode/.test(warning)));
  assert.ok(output.warnings.some((warning) => /scripts are not represented/.test(warning)));
  assert.ok(output.warnings.some((warning) => /Cookie Jar/.test(warning)));
  assert.ok(output.warnings.some((warning) => /\{\{variables\}\}/.test(warning)));
  assert.ok(output.warnings.some((warning) => /omits the body for GET/.test(warning)));

  const oauth = generate({
    url: 'https://api.example.test/', auth: auth('oauth2code', { accessToken: 'oauth-token', tokenType: 'Token' }), disableCookies: true
  }, 'swift', 'URLSession');
  assert.match(oauth.snippet, /Token oauth-token/);
  assert.ok(oauth.warnings.some((warning) => /authorization and refresh are not generated/.test(warning)));
  const missingOAuth = generate({ url: 'https://api.example.test/', auth: auth('oauth2code', {}), disableCookies: true }, 'swift', 'URLSession');
  assert.ok(missingOAuth.warnings.some((warning) => /No current OAuth access token/.test(warning)));

  const unsupportedBody = generate({ url: 'https://api.example.test/', bodyMode: 'graphql-raw', disableCookies: true }, 'swift', 'URLSession');
  assert.ok(unsupportedBody.warnings.some((warning) => /Body mode/.test(warning)));
});

test('literal escaping preserves hostile input as data across generators', () => {
  const body = 'text "double" and \'single\'; $(touch /tmp/not-run)\n</script>\u2028end';
  for (const [language, variant] of targets) {
    const output = generate({
      method: 'POST', url: 'https://api.example.test/', headers: { 'x-quote': 'quote " slash \\ line' },
      bodyMode: 'raw', body, disableCookies: true
    }, language, variant);
    const encoded = JSON.stringify(body).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    assert.ok(output.snippet.includes(encoded), `${language} ${variant} retains escaped body`);
    assert.doesNotMatch(output.snippet, /\n<\/script>/);
  }
  const objc = generate({ url: 'https://api.example.test/' }, 'objective-c', 'NSURLSession').snippet;
  assert.match(objc, /NSURL URLWithString:@"https:\/\/api\.example\.test\/"/);
});

test('malformed, unsafe, oversized, and unsupported target inputs fail closed', () => {
  assert.throws(() => generate(null, 'java', 'OkHttp'), /request object/);
  assert.throws(() => generate({ url: 'file:///etc/passwd' }, 'java', 'OkHttp'), /HTTP or HTTPS/);
  assert.throws(() => generate({ url: 'https://user:pass@example.test/' }, 'swift', 'URLSession'), /credentials/);
  assert.throws(() => generate({ url: 'https://api.example.test/', method: 'GRPC' }, 'java', 'OkHttp'), /valid HTTP method/);
  assert.throws(() => generate({ url: 'https://api.example.test/', headers: { 'x-bad': 'one\ntwo' } }, 'csharp', 'HttpClient'), /line break/);
  assert.throws(() => generate({ url: 'https://api.example.test/', query: 'wrong' }, 'java', 'Unirest'), /query must be an array/);
  assert.throws(() => generate({ url: 'https://api.example.test/', method: 'POST', bodyMode: 'raw', body: {} }, 'swift', 'URLSession'), /Request body must be text/);
  assert.throws(() => generate({ url: 'https://api.example.test/', method: 'POST', bodyMode: 'raw', body: 'x'.repeat(4 * 1024 * 1024 + 1) }, 'java', 'OkHttp'), /too large/);
  assert.throws(() => generate({ url: 'https://api.example.test/', auth: { type: 'basic', values: 'bad' } }, 'java', 'OkHttp'), /values must be an array/);
  assert.throws(() => generate({ url: 'https://api.example.test/' }, 'java', 'unknown'), /Unsupported compiled-language/);
});

test('RestSharp reports an unsupported custom verb instead of silently claiming exact parity', () => {
  const output = generate({ method: 'PURGE', url: 'https://api.example.test/cache', disableCookies: true }, 'csharp', 'RestSharp');
  assert.match(output.snippet, /Method\.Get/);
  assert.ok(output.warnings.some((warning) => /maps method “PURGE” to GET/.test(warning)));
});
