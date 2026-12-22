const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CODEGEN_TARGETS, generateCodeSnippet, generateCurlSnippet, quotePosix, quotePowerShell } = require('../backend/codegen.cjs');

test('POSIX quoting keeps shell metacharacters and apostrophes inside a literal argument', () => {
  assert.equal(quotePosix("O'Reilly $HOME `touch /tmp/x`; *"), "'O'\\''Reilly $HOME `touch /tmp/x`; *'");
  const { command } = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/items', bodyMode: 'raw', body: "x'; touch /tmp/pwned #" });
  assert.match(command, /'x'\\''; touch \/tmp\/pwned #'/);
});

test('PowerShell cURL output uses curl.exe, literal quoting, and line continuations', () => {
  assert.equal(quotePowerShell("O'Reilly $HOME `value`"), "'O''Reilly $HOME `value`'");
  const result = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/items', headers: { 'x-label': "O'Reilly" }, bodyMode: 'raw', body: '$value' }, { shell: 'powershell' });
  assert.match(result.command, /^& curl\.exe /);
  assert.match(result.command, /`\n  /);
  assert.match(result.command, /'x-label: O''Reilly'/);
  assert.match(result.command, /'\$value'/);
  assert.doesNotMatch(result.command, /'curl'/);
});

test('Code snippet target registry routes every listed variant to a local generator', () => {
  assert.equal(CODEGEN_TARGETS.length, 37);
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const picker = html.match(/<select id="codeSnippetTarget"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '';
  const pickerTargets = [...picker.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(pickerTargets, CODEGEN_TARGETS.map((target) => target.id));
  for (const target of CODEGEN_TARGETS) {
    const result = generateCodeSnippet({ method: 'GET', url: 'https://api.example.test/items', disableCookies: true }, { target: target.id });
    assert.equal(result.target, target.id);
    assert.equal(result.label, target.label);
    assert.equal(result.language, target.language);
    assert.equal(result.variant, target.variant);
    assert.equal(typeof result.snippet, 'string');
    assert.ok(result.snippet.length > 0);
  }
  assert.equal(generateCodeSnippet({ method: 'GET', url: 'https://api.example.test/' }).target, 'curl.posix');
  assert.throws(() => generateCodeSnippet({ method: 'GET', url: 'https://api.example.test/' }, { target: 'python.unknown' }), /supported Code snippet/);
});

test('Postgirl CLI produces a JSON file recognized by the local runner and keeps the external target working', () => {
  const { parseCliArguments } = require('../backend/cli.cjs');
  const request = { method: 'GET', url: 'https://example.test/items' };
  const local = generateCodeSnippet(request, { target: 'postgirl-cli.collection' });
  assert.match(local.snippet, /postgirl --cli collection run "\$collection_file"/);
  const name = local.snippet.match(/collection_file="\$collection_dir\/(.+)"/)[1];
  assert.equal(parseCliArguments(['collection', 'run', name]).file, true);
  assert.equal(JSON.parse(local.snippet.split('\n')[4]).item[0].request.url.raw, request.url);
  const external = generateCodeSnippet(request, { target: 'external-cli.collection' });
  assert.match(external.snippet, /COLLECTION_CLI/);
  assert.deepEqual(JSON.parse(external.snippet.split('\n')[3]), JSON.parse(local.snippet.split('\n')[4]));
});

test('cURL snippet composes URL query, headers, bearer authorization and raw body', () => {
  const result = generateCurlSnippet({
    method: 'post', url: 'https://api.example.test/items?existing=1#section',
    query: [{ key: 'tag', value: 'blue sky' }, { key: 'off', value: 'ignore', enabled: false }],
    headers: { Accept: 'application/json', authorization: 'old' },
    auth: { type: 'bearer', values: [{ key: 'token', value: "secret'token" }] },
    bodyMode: 'raw', body: '{"name":"example"}', disableCookies: true
  });
  assert.match(result.command, /'POST'/);
  assert.match(result.command, /'--location'/);
  assert.match(result.command, /existing=1&tag=blue\+sky#section/);
  assert.match(result.command, /'Accept: application\/json'/);
  assert.match(result.command, /Content-Type: text\/plain;charset=UTF-8/);
  assert.match(result.command, /'Authorization: Bearer secret'\\''token'/);
  assert.match(result.command, /'--data-raw'/);
  assert.match(result.command, /'\{"name":"example"\}'/);
  assert.doesNotMatch(result.command, /off=ignore/);
  assert.deepEqual(result.warnings, []);
});

test('cURL snippet maps Basic and API key auth while preserving query placement', () => {
  const basic = generateCurlSnippet({ method: 'GET', url: 'http://127.0.0.1/a', auth: { type: 'basic', values: [
    { key: 'username', value: 'u' }, { key: 'password', value: 'p:ass' }
  ] }, disableCookies: true });
  assert.match(basic.command, /Authorization: Basic dTpwOmFzcw==/);

  const headerKey = generateCurlSnippet({ method: 'GET', url: 'http://127.0.0.1/a', auth: { type: 'apikey', values: [
    { key: 'key', value: 'x-api-key' }, { key: 'value', value: 'secret' }, { key: 'addTo', value: 'header' }
  ] }, disableCookies: true });
  assert.match(headerKey.command, /'x-api-key: secret'/);

  const queryKey = generateCurlSnippet({ method: 'GET', url: 'http://127.0.0.1/a?api=old', auth: { type: 'apikey', values: [
    { key: 'key', value: 'api' }, { key: 'value', value: 'new value' }, { key: 'addTo', value: 'query' }
  ] }, disableCookies: true });
  assert.match(queryKey.command, /api=new\+value/);
  assert.doesNotMatch(queryKey.command, /api=old/);
});

test('cURL snippets represent Digest negotiation and locally generated JWT tokens', () => {
  const digest = generateCurlSnippet({ url: 'https://api.example.test/digest', auth: { type: 'digest', values: [
    { key: 'username', value: 'ada' }, { key: 'password', value: "s'ecret" }
  ] }, disableCookies: true });
  assert.match(digest.command, /'--digest'/);
  assert.match(digest.command, /'--user'/);
  assert.match(digest.command, /'ada:s'\\''ecret'/);
  const jwt = generateCurlSnippet({ url: 'https://api.example.test/jwt', auth: { type: 'jwt', values: [
    { key: 'algorithm', value: 'HS256' }, { key: 'secret', value: 'snippet-secret' }, { key: 'payload', value: '{"sub":"ada"}' }
  ] }, disableCookies: true });
  const auth = jwt.command.match(/Authorization: Bearer ([A-Za-z0-9._-]+)/)?.[1];
  assert.ok(auth);
  assert.deepEqual(JSON.parse(Buffer.from(auth.split('.')[1], 'base64url')), { sub: 'ada' });
  assert.deepEqual(jwt.warnings, []);
});

test('cURL snippet handles GraphQL, URL-encoded, multipart and binary body modes with warnings', () => {
  const graphql = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/graphql', graphql: { query: 'query Q { hello }', variables: { id: 3 } }, disableCookies: true });
  assert.match(graphql.command, /'POST'/);
  assert.match(graphql.command, /Content-Type: application\/json/);
  assert.match(graphql.command, /query Q/);
  assert.match(graphql.command, /"variables":\{"id":3\}/);

  const urlencoded = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/form', bodyMode: 'urlencoded', bodyData: [
    { key: 'name', value: 'A B' }, { key: 'disabled', value: 'x', enabled: false }
  ], disableCookies: true });
  assert.match(urlencoded.command, /Content-Type: application\/x-www-form-urlencoded/);
  assert.match(urlencoded.command, /name\+?=A\+B/);
  assert.doesNotMatch(urlencoded.command, /disabled/);

  const multipart = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/upload', headers: { 'Content-Type': 'multipart/form-data' }, bodyMode: 'formdata', bodyData: [
    { key: 'title', value: "O'Reilly" }, { key: 'file', type: 'file', filename: 'report file.txt', fileBase64: 'aGVsbG8=' }
  ], disableCookies: true });
  assert.match(multipart.command, /--form/);
  assert.match(multipart.command, /report file\.txt/);
  assert.doesNotMatch(multipart.command, /Content-Type: multipart\/form-data/);
  assert.ok(multipart.warnings.some((warning) => warning.includes('configured multipart Content-Type')));
  assert.ok(multipart.warnings.some((warning) => warning.includes('File contents are not embedded')));

  const binary = generateCurlSnippet({ method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', binaryFilename: 'data.bin', binaryContentType: 'application/custom', disableCookies: true });
  assert.match(binary.command, /--data-binary/);
  assert.match(binary.command, /Content-Type: application\/custom/);
  assert.ok(binary.warnings.some((warning) => warning.includes('Binary file contents are not embedded')));
  const noFilename = generateCurlSnippet({ method: 'PUT', url: 'https://api.example.test/file', bodyMode: 'binary', disableCookies: true });
  assert.ok(noFilename.warnings.some((warning) => warning.includes('no source filename')));
  const missingPart = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'formdata', bodyData: [
    { key: 'file', type: 'file', filename: '' }
  ], disableCookies: true });
  assert.ok(missingPart.warnings.some((warning) => warning.includes('has no filename')));
  const unsupportedBody = generateCurlSnippet({ method: 'POST', url: 'https://api.example.test/upload', bodyMode: 'unsupported', disableCookies: true });
  assert.ok(unsupportedBody.warnings.some((warning) => warning.includes('not represented')));
  const getBody = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/query', bodyMode: 'raw', body: 'discarded', disableCookies: true });
  assert.doesNotMatch(getBody.command, /--data-raw/);
  assert.match(getBody.command, /Content-Type: text\/plain;charset=UTF-8/);
  assert.ok(getBody.warnings.some((warning) => warning.includes('omits the body for GET')));
});

test('cURL snippet reports unsupported runtime features and rejects invalid input safely', () => {
  const oauth = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'oauth2', values: [] }, tests: 'pm.test(...)' });
  assert.ok(oauth.warnings.some((warning) => warning.includes('client-credentials')));
  assert.ok(oauth.warnings.some((warning) => warning.includes('Cookie Jar')));
  assert.ok(oauth.warnings.some((warning) => warning.includes('scripts')));
  const mtls = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'mtls', values: [] }, disableCookies: true });
  assert.ok(mtls.warnings.some((warning) => warning.includes('private key')));
  const oauthCode = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'oauth2code', values: [
    { key: 'accessToken', value: 'current-token' }, { key: 'tokenType', value: '' }
  ] }, disableCookies: true });
  assert.match(oauthCode.command, /Authorization: Bearer current-token/);
  assert.ok(oauthCode.warnings.some((warning) => warning.includes('authorization and refresh')));
  const noOAuthCodeToken = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'oauth2code', values: [] }, disableCookies: true });
  assert.ok(noOAuthCodeToken.warnings.some((warning) => warning.includes('No current OAuth access token')));
  const expiredOAuthCode = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'oauth2code', values: [
    { key: 'accessToken', value: 'stale' }, { key: 'expiresAt', value: '1' }
  ] }, disableCookies: true });
  assert.ok(expiredOAuthCode.warnings.some((warning) => warning.includes('access token is expired')));
  assert.throws(() => generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'oauth2code', values: [
    { key: 'accessToken', value: 'token' }, { key: 'tokenType', value: 'Custom' }
  ] }, disableCookies: true }), /Unsupported OAuth token type/);
  const authVars = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'bearer', values: [{ key: 'token', value: '{{token}}' }] }, disableCookies: true });
  assert.ok(authVars.warnings.some((warning) => warning.includes('{{variables}}')));
  const unknownAuth = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', auth: { type: 'future-auth', values: [] }, disableCookies: true });
  assert.ok(unknownAuth.warnings.some((warning) => warning.includes('future-auth')));
  const vars = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/{{resource}}', disableCookies: true });
  assert.ok(vars.warnings.some((warning) => warning.includes('{{variables}}')));
  const queryVars = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', query: [{ key: 'id', value: '{{id}}' }], disableCookies: true });
  assert.ok(queryVars.warnings.some((warning) => warning.includes('{{variables}}')));
  const importedScript = generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/', importSource: { event: [{ listen: 'prerequest', script: { exec: ['secret setup'] } }] }, disableCookies: true });
  assert.ok(importedScript.warnings.some((warning) => warning.includes('scripts are not represented')));

  assert.throws(() => generateCurlSnippet(null), /request object/);
  assert.throws(() => generateCurlSnippet({ method: 'GET', url: 'https://api.example.test/' }, { shell: 'cmd' }), /POSIX or PowerShell/);
  assert.throws(() => generateCurlSnippet({ method: 'GRPC', url: 'https://api.example.test/' }), /valid HTTP method/);
  assert.throws(() => generateCurlSnippet({ url: 'https://user:pass@api.example.test/' }), /must not contain credentials/);
  assert.throws(() => generateCurlSnippet({ url: 'file:///tmp/input' }), /must use HTTP or HTTPS/);
  assert.throws(() => generateCurlSnippet({ url: 'https://api.example.test/', headers: { 'bad header': 'x' } }), /Invalid request header/);
  assert.throws(() => generateCurlSnippet({ url: 'https://api.example.test/', headers: { 'x-test': 'one\ntwo' } }), /line break/);
  assert.throws(() => generateCurlSnippet({ url: 'https://api.example.test/', query: 'not-an-array' }), /query must be an array/);
  assert.throws(() => generateCurlSnippet({ url: 'https://api.example.test/', bodyMode: 'raw', body: { nested: true } }), /Request body must be text/);
  assert.throws(() => generateCurlSnippet({ url: 'https://api.example.test/', headers: { 'x-test': 'bad\0value' } }), /NUL byte/);
});
