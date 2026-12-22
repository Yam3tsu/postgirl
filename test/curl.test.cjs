const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCurl, tokenizeCurl } = require('../backend/curl.cjs');

test('curl tokenizer handles command prefix, quoting, escaped spaces, and multiline continuations', () => {
  const multiline = `curl -H 'X-Test: a b' ${String.fromCharCode(92)}\n    -d "value=escaped value" https://example.test/x`;
  assert.deepEqual(tokenizeCurl(multiline), ['-H', 'X-Test: a b', '-d', 'value=escaped value', 'https://example.test/x']);
  assert.deepEqual(tokenizeCurl(String.raw`curl https://example.test/a\ b`), ['https://example.test/a b']);
  assert.deepEqual(tokenizeCurl(String.raw`curl -F "file=@C:\Users\Ada\body.bin" https://example.test`), ['-F', String.raw`file=@C:\Users\Ada\body.bin`, 'https://example.test']);
  assert.deepEqual(tokenizeCurl('curl.exe --url=https://example.test'), ['--url=https://example.test']);
  assert.throws(() => tokenizeCurl("curl 'https://example.test"), /unterminated quote/);
  assert.throws(() => tokenizeCurl('x'.repeat(1024 * 1024 + 1)), /limited to 1 MiB/);
});

test('curl import preserves method, URL, headers and raw request body without executing the command', () => {
  const { collection, warnings } = parseCurl(`curl -X POST 'https://api.example.test/v1/items?q=old' \\
    -H 'Authorization: Bearer top-secret' -H 'Content-Type: application/json' \\
    --data-raw '{"name":"Ada"}'`);
  const request = collection.items[0];
  assert.equal(collection.name, 'Imported cURL');
  assert.match(collection.id, /^[0-9a-f-]{36}$/);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.example.test/v1/items?q=old');
  assert.equal(request.headers.Authorization, 'Bearer top-secret');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.equal(request.body, '{"name":"Ada"}');
  assert.deepEqual(warnings, []);
});

test('curl import maps user credentials, get-data, head, and short attached option arguments', () => {
  const basic = parseCurl(`curl -u 'alice:p a ss' -G --data-urlencode 'q=hello world' 'https://api.example.test/search?keep=1'`).collection.items[0];
  assert.equal(basic.method, 'GET');
  assert.deepEqual(basic.auth.values, [{ key: 'username', value: 'alice' }, { key: 'password', value: 'p a ss' }]);
  assert.equal(new URL(basic.url).searchParams.get('keep'), '1');
  assert.equal(new URL(basic.url).searchParams.get('q'), 'hello world');
  const attached = parseCurl(`curl -XPOST -HContent-Type:application/json -d'{"ok":true}' https://api.example.test`).collection.items[0];
  assert.equal(attached.method, 'POST');
  assert.equal(attached.headers['Content-Type'], 'application/json');
  assert.equal(attached.body, '{"ok":true}');
  const head = parseCurl('curl -I https://api.example.test').collection.items[0];
  assert.equal(head.method, 'HEAD');
  const credentialsInUrl = parseCurl('curl https://a%20lice:p%40ss@example.test/path').collection.items[0];
  assert.equal(credentialsInUrl.url, 'https://example.test/path');
  assert.deepEqual(credentialsInUrl.auth.values, [{ key: 'username', value: 'a lice' }, { key: 'password', value: 'p@ss' }]);
  const encodedBody = parseCurl("curl https://example.test --data-urlencode 'q=hello world'").collection.items[0];
  assert.equal(encodedBody.body, 'q=hello%20world');
});

test('curl import maps forms, ignores common flags, and reports file references without reading paths', () => {
  const imported = parseCurl(`curl --compressed -L -s -k https://api.example.test/upload \\
    -F 'title=hello world' -F 'upload=@/tmp/private.bin;type=application/octet-stream'`);
  const request = imported.collection.items[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.bodyMode, 'formdata');
  assert.deepEqual(request.bodyData.map(({ key, value, type, filename }) => ({ key, value, type, filename })), [
    { key: 'title', value: 'hello world', type: 'text', filename: '' },
    { key: 'upload', value: '', type: 'file', filename: '/tmp/private.bin' }
  ]);
  assert.equal(request.bodyData[1].contentType, 'application/octet-stream');
  assert.match(imported.warnings[0], /select it again/);
  const stringForm = parseCurl(`curl https://api.example.test --form-string 'literal=@not-a-file'`);
  assert.equal(stringForm.warnings.length, 0);
  assert.equal(stringForm.collection.items[0].bodyData[0].type, 'text');
});

test('curl parser rejects malformed or ambiguous commands and reports non-rereadable body files', () => {
  assert.throws(() => parseCurl('curl'), /No curl URL/);
  assert.throws(() => parseCurl('curl -X'), /Missing value/);
  assert.throws(() => parseCurl('curl -Z https://example.test'), /Unsupported curl option/);
  assert.throws(() => parseCurl('curl -H broken https://example.test'), /Invalid curl header/);
  assert.throws(() => parseCurl('curl https://example.test https://other.test'), /Only one URL/);
  assert.throws(() => parseCurl('curl file:///tmp/a'), /HTTP or HTTPS/);
  assert.throws(() => parseCurl('curl relative/path'), /absolute/);
  const file = parseCurl('curl --data-binary @/tmp/body.bin https://example.test');
  assert.equal(file.collection.items[0].body, '');
  assert.equal(file.collection.items[0].bodyMode, 'binary');
  assert.equal(file.collection.items[0].binaryFilename, '/tmp/body.bin');
  assert.equal(file.warnings.length, 1);
});

const { isCurlCommand, parseCurlRequest } = require('../renderer/curl.js');
const { generateCurlSnippet } = require('../backend/codegen.cjs');

test('URL detection accepts prompts, executable paths and snippets without claiming ordinary URLs', () => {
  for (const prefix of ['curl', '  CuRL.EXE', '$ curl', '/usr/bin/curl', '/usr/local/bin/curl', '& curl.exe', "'curl'", '"curl.exe"']) {
    const source = prefix + ' https://example.test/items';
    assert.equal(isCurlCommand(source), true, prefix);
    assert.equal(parseCurlRequest(source).request.url, 'https://example.test/items');
  }
  for (const text of [null, '', 'curly', 'curl.example.test', 'https://example.test/curl', 'echo curl -H', 'curl://host']) {
    assert.equal(isCurlCommand(text), false);
  }
  assert.throws(() => parseCurlRequest('curl ' + 'ä'.repeat(530000)), /1 MiB/);
  assert.throws(() => parseCurlRequest('curl https://example.test/?' + 'x=1&'.repeat(2049)), /Too many/);
});

test('URL converter merges repeated cookies and headers and supports browser command syntax', () => {
  const { request, warnings } = parseCurlRequest(`curl -sSLXpatch https://example.test/orders \\
    -H 'cookie: a=1' -bb=2 --cookie='c=a=b' -H 'X-A: first' -H 'x-a: second' \\
    --json '{"order":' --json '42}' -H 'accept: application/problem+json' -m 5.5`);
  assert.deepEqual(warnings, []);
  assert.equal(request.method, 'PATCH');
  assert.equal(request.timeout, 5500);
  assert.equal(request.followRedirects, true);
  assert.equal(request.body, '{"order":42}');
  assert.deepEqual(request.headers, {
    cookie: 'a=1; b=2; c=a=b', 'X-A': 'first, second', accept: 'application/problem+json', 'Content-Type': 'application/json'
  });
  assert.equal(request.id, undefined);
  const cmd = String.raw`curl ^"https://api.example.test/users?a=1^&b=2^" ^
    --data-raw ^"{^\^"a^\^":1}^"`.replace('\n', '\r\n');
  assert.equal(parseCurlRequest(cmd).request.body, '{"a":1}');
  const ansi = String.raw`curl https://example.test/ --data-raw $'a\tb\nc\x21\'d'`;
  assert.equal(parseCurlRequest(ansi).request.body, "a\tb\nc!'d");
});

test('URL conversion preserves variables, repeated parameters, literal data and file boundaries', () => {
  const get = parseCurlRequest(`curl -sG '{{baseURL}}/users/{{userId}}?raw=%2F#results' --url-query 'tag=first name' --url-query '+tag=second' -d 'x=3'`).request;
  assert.equal(get.url, '{{baseURL}}/users/{{userId}}?raw=%2F&tag=first%20name&tag=second&x=3#results');
  assert.equal(get.body, '');
  assert.equal(parseCurlRequest("curl 'https://{{hostName}}/v1'").request.url, 'https://{{hostName}}/v1');
  const raw = parseCurlRequest("curl localhost:8080/upload --data-raw '@local/example.txt' -Aagent -ehttps://example.test");
  assert.equal(raw.request.url, 'http://localhost:8080/upload');
  assert.equal(raw.request.body, '@local/example.txt');
  assert.equal(raw.request.headers['User-Agent'], 'agent');
  assert.equal(raw.request.headers.Referer, 'https://example.test');
  assert.deepEqual(raw.warnings, []);
  const files = parseCurlRequest(`curl https://example.test -H @headers.txt -b cookies.txt --url-query @query -F 'file=@"a b.txt"' -F 'field="a b"'`);
  assert.equal(files.warnings.length, 4);
  assert.deepEqual(files.request.headers, {});
  assert.equal(files.request.bodyData[0].filename, 'a b.txt');
  assert.equal(files.request.bodyData[1].value, 'a b');
  assert.equal(parseCurlRequest("curl --digest -u user:pass https://example.test").request.auth.type, 'digest');
  assert.equal(parseCurlRequest("curl -u user:pass -H 'Authorization: test' https://example.test").request.auth.type, 'none');
  for (const text of ['-X MQTT', '--data abc -F b=c', '--max-time bad', '--unknown=1', '-H "a:\\nb"'.replace('\\n', '\n')]) {
    assert.throws(() => parseCurlRequest('curl https://example.test ' + text));
  }
});

test('both local cURL snippet formats round trip through the URL converter', () => {
  const request = { url: 'https://example.test/api', method: 'PUT', headers: { 'X-Name': "L'una" }, bodyMode: 'raw', body: "It's fine" };
  for (const shell of ['posix', 'powershell']) {
    const { command } = generateCurlSnippet(request, { shell });
    assert.ok(isCurlCommand(command));
    const actual = parseCurlRequest(command).request;
    assert.equal(actual.method, 'PUT');
    assert.equal(actual.headers['X-Name'], "L'una");
    assert.equal(actual.body, "It's fine");
  }
});
