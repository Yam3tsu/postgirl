'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateOtherLanguageSnippet } = require('../backend/codegen-other-langs.cjs');

function generate(request, language, variant) {
  return generateOtherLanguageSnippet(request, { language, variant });
}

function baseRequest(overrides = {}) {
  return {
    method: 'POST',
    url: 'https://api.example.test/v1/items?existing=1',
    query: [{ key: 'tag', value: 'green space' }, { key: 'tag', value: 'blue' }],
    headers: { accept: 'application/json', 'x-owner': "O'Reilly" },
    auth: { type: 'bearer', values: [{ key: 'token', value: "a'b" }] },
    bodyMode: 'raw',
    body: '{"message":"hello"}',
    disableCookies: true,
    ...overrides
  };
}

test('OCaml Cohttp emits method, URL query, headers, body, and safe quoted auth values', () => {
  const output = generate(baseRequest(), 'OCaml', 'Cohttp');
  assert.match(output.snippet, /open Lwt\.Infix/);
  assert.match(output.snippet, /Uri\.of_string "https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue"/);
  assert.match(output.snippet, /\("Authorization", "Bearer a'b"\)/);
  assert.match(output.snippet, /\("x-owner", "O'Reilly"\)/);
  assert.match(output.snippet, /Client\.call ~headers ~body:\(Cohttp_lwt\.Body\.of_string "\{\\"message\\":\\"hello\\"\}"\)/);
  assert.match(output.snippet, /Cohttp\.Code\.meth_of_string "POST"/);
  assert.deepEqual(output.warnings, []);
  assert.match(generate(baseRequest({ headers: {}, body: 'unicodé' }), 'ocaml', 'cohttp').snippet, /"unicodé"/);
});

test('R httr emits URL query as a list, Basic auth, headers, and form bodies', () => {
  const request = baseRequest({
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: "p'ass" }] },
    bodyMode: 'urlencoded',
    bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }]
  });
  const output = generate(request, 'R', 'httr');
  assert.match(output.snippet, /url <- "https:\/\/api\.example\.test\/v1\/items\?existing=1"/);
  assert.match(output.snippet, /query <- stats::setNames\(list\("green space", "blue"\), c\("tag", "tag"\)\)/);
  assert.match(output.snippet, /httr::authenticate\("user", "p'ass", type = "basic"\)/);
  assert.match(output.snippet, /body = stats::setNames\(list\("one", "two"\), c\("tag", "tag"\)\), encode = "form"/);
  assert.doesNotMatch(output.snippet, /"Authorization"/);
  assert.deepEqual(output.warnings, []);
});

test('R RCurl emits full query URL, raw body, custom method, and authorization header', () => {
  const request = baseRequest({
    method: 'PATCH',
    auth: { type: 'basic', values: [{ key: 'username', value: 'user' }, { key: 'password', value: 'pass' }] }
  });
  const output = generate(request, 'r', 'RCurl');
  assert.match(output.snippet, /url <- "https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue"/);
  assert.match(output.snippet, /customrequest = "PATCH"/);
  assert.match(output.snippet, /httpheader = headers, postfields = "\{\\"message\\":\\"hello\\"\}"/);
  assert.match(output.snippet, /"Authorization" = "Basic dXNlcjpwYXNz"/);
  assert.match(output.snippet, /response <- RCurl::getURL\(url, customrequest/);
  assert.deepEqual(output.warnings, []);
});

test('Ruby Net::HTTP preserves query and request fields and uses its Basic auth helper', () => {
  const request = baseRequest({ auth: { type: 'basic', values: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }] } });
  const output = generate(request, 'Ruby', 'Net::HTTP');
  assert.match(output.snippet, /URI\("https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue"\)/);
  assert.match(output.snippet, /Net::HTTPGenericRequest\.new\("POST", true, true/);
  assert.match(output.snippet, /request\.body = "\{\\"message\\":\\"hello\\"\}"/);
  assert.match(output.snippet, /request\.basic_auth\("u", "p"\)/);
  assert.match(output.snippet, /use_ssl: uri\.scheme == "https"/);
  assert.deepEqual(output.warnings, []);
});

test('Rust reqwest emits builder calls, auth, and URL-encoded bodies', () => {
  const request = baseRequest({
    auth: { type: 'basic', values: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }]
  });
  const output = generate(request, 'Rust', 'reqwest');
  assert.match(output.snippet, /#\[tokio::main\]/);
  assert.match(output.snippet, /client\.request\(reqwest::Method::from_bytes\(b"POST"\)\?, "https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue"\)/);
  assert.match(output.snippet, /request\.basic_auth\("u", Some\("p"\)\)/);
  assert.match(output.snippet, /application\/x-www-form-urlencoded/);
  assert.match(output.snippet, /request\.body\("tag=one&tag=two"\)/);
  assert.match(output.snippet, /request\.send\(\)\.await\?/);
  assert.deepEqual(output.warnings, []);
});

test('PowerShell RestMethod uses literal quoting, query, headers, and a backtick continuation', () => {
  const request = baseRequest({
    method: 'PUT',
    auth: { type: 'apikey', values: [{ key: 'key', value: 'X-Token' }, { key: 'value', value: "a'b" }, { key: 'addTo', value: 'header' }] },
    bodyMode: 'raw', body: "first line\nO'Reilly"
  });
  const output = generate(request, 'PowerShell', 'RestMethod');
  assert.match(output.snippet, /\$uri = 'https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue'/);
  assert.match(output.snippet, /\$headers\['X-Token'\] = 'a''b'/);
  assert.match(output.snippet, /Invoke-RestMethod -Uri \$uri `\n    -Method 'PUT'/);
  assert.match(output.snippet, /-ContentType 'text\/plain;charset=UTF-8'/);
  assert.match(output.snippet, /-Body 'first line\nO''Reilly'/);
  assert.doesNotMatch(output.snippet, /\\\n/);
  assert.deepEqual(output.warnings, []);
});

test('C libcurl emits a bounded request with URL, headers, Basic auth, and length-aware raw bytes', () => {
  const request = baseRequest({
    method: 'PATCH',
    auth: { type: 'basic', values: [{ key: 'username', value: "u'ser" }, { key: 'password', value: 'p\\ass' }] },
    bodyMode: 'raw', body: `say "hi"\\\nunicodé`
  });
  const output = generate(request, 'C', 'libcurl');
  assert.match(output.snippet, /#include <curl\/curl\.h>/);
  assert.match(output.snippet, /CURLOPT_URL, "https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue"/);
  assert.match(output.snippet, /CURLOPT_CUSTOMREQUEST, "PATCH"/);
  assert.match(output.snippet, /append_header\(&headers, "accept: application\/json"\)/);
  assert.match(output.snippet, /CURLOPT_HTTPAUTH, \(long\)CURLAUTH_BASIC/);
  assert.match(output.snippet, /CURLOPT_USERNAME, "u'ser"/);
  assert.match(output.snippet, /CURLOPT_PASSWORD, "p\\\\ass"/);
  assert.match(output.snippet, /request_body\[\] = "say \\"hi\\"\\\\\\012unicod\\303\\251"/);
  assert.match(output.snippet, /CURLOPT_POSTFIELDSIZE_LARGE, \(curl_off_t\)\(sizeof\(request_body\) - 1U\)/);
  assert.match(output.snippet, /curl_easy_perform\(curl\)/);
  assert.deepEqual(output.warnings, []);
});

test('C libcurl supports URL-encoded and GraphQL bodies and API-key query auth', () => {
  const form = generate(baseRequest({
    method: 'POST', auth: { type: 'apikey', values: [{ key: 'key', value: 'api_key' }, { key: 'value', value: 'secret' }, { key: 'addTo', value: 'query' }] },
    bodyMode: 'urlencoded', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two words' }]
  }), 'c', 'LIBCURL');
  assert.match(form.snippet, /CURLOPT_URL, "https:\/\/api\.example\.test\/v1\/items\?existing=1&tag=green\+space&tag=blue&api_key=secret"/);
  assert.match(form.snippet, /Content-Type: application\/x-www-form-urlencoded/);
  assert.match(form.snippet, /request_body\[\] = "tag=one&tag=two\+words"/);
  assert.doesNotMatch(form.snippet, /CURLOPT_HTTPAUTH/);

  const graphql = generate(baseRequest({
    method: 'GET', url: 'https://api.example.test/graphql', query: [], headers: {},
    auth: { type: 'none', values: [] }, bodyMode: 'none',
    graphql: { query: 'query { ok }', variables: { id: 7 } }
  }), 'c', 'libcurl');
  assert.match(graphql.snippet, /CURLOPT_CUSTOMREQUEST, "POST"/);
  assert.match(graphql.snippet, /Content-Type: application\/json/);
  assert.match(graphql.snippet, /request_body\[\] = "\{\\"query\\":\\"query \{ ok \}\\",\\"variables\\":\{\\"id\\":7\}\}"/);
});

test('C libcurl C string escaping prevents source injection and encodes UTF-8 bytes', () => {
  const hostileHeader = `"; system("touch /tmp/should-not-run"); π`;
  const hostileBody = `"; system("touch /tmp/should-not-run");\nπ`;
  const output = generate(baseRequest({
    url: 'https://example.test/', query: [], headers: { 'x-data': hostileHeader },
    auth: { type: 'none', values: [] }, bodyMode: 'raw', body: hostileBody
  }), 'c', 'libcurl');
  assert.match(output.snippet, /append_header\(&headers, "x-data: \\"; system\(\\"touch \/tmp\/should-not-run\\"\); \\317\\200"\)/);
  assert.match(output.snippet, /request_body\[\] = "\\"; system\(\\"touch \/tmp\/should-not-run\\"\);\\012\\317\\200"/);
});

test('External CLI writes a temporary v2.1 collection and runs it with cleanup', () => {
  const request = baseRequest({ bodyMode: 'urlencoded', bodyData: [{ key: 'tag', value: 'one' }, { key: 'tag', value: 'two' }] });
  const output = generate(request, 'External CLI', 'Collection v2.1');
  const collectionText = output.snippet.split('\n')[3];
  const collection = JSON.parse(collectionText);
  assert.equal(collection.info.name, 'Generated request');
  assert.equal(collection.item[0].request.method, 'POST');
  assert.equal(collection.item[0].request.url.raw, 'https://api.example.test/v1/items?existing=1&tag=green+space&tag=blue');
  assert.deepEqual(collection.item[0].request.body.urlencoded.map((row) => [row.key, row.value]), [['tag', 'one'], ['tag', 'two']]);
  assert.match(output.snippet, /collection_file="\$\(mktemp\)"/);
  assert.match(output.snippet, /trap 'rm -f "\$collection_file"' EXIT HUP INT TERM/);
  assert.match(output.snippet, /"\$\{COLLECTION_CLI:[^}]+\}" collection run "\$collection_file"/);
  assert.ok(output.warnings.some((warning) => /COLLECTION_CLI/.test(warning)));

  const multipart = generate(baseRequest({
    bodyMode: 'formdata', bodyData: [{ key: 'note', value: 'hi' }, { key: 'asset', type: 'file', filename: 'a.bin' }]
  }), 'External CLI', 'Collection v2.1');
  const multipartCollection = JSON.parse(multipart.snippet.split('\n')[3]);
  assert.deepEqual(multipartCollection.item[0].request.body.formdata.map((row) => [row.key, row.type]), [['note', 'text'], ['asset', 'file']]);

  const binary = generate(baseRequest({ bodyMode: 'binary', binaryFilename: 'payload.bin' }), 'External CLI', 'Collection v2.1');
  const binaryCollection = JSON.parse(binary.snippet.split('\n')[3]);
  assert.deepEqual(binaryCollection.item[0].request.body, { mode: 'file', file: { src: 'payload.bin' } });
});

test('all targets report unsupported multipart or binary payloads and preserve variable warning', () => {
  for (const [language, variant] of [
    ['ocaml', 'Cohttp'], ['r', 'httr'], ['r', 'RCurl'], ['ruby', 'Net::HTTP'], ['c', 'libcurl'],
    ['rust', 'reqwest'], ['powershell', 'RestMethod']
  ]) {
    const multipart = generate(baseRequest({
      bodyMode: 'formdata',
      bodyData: [{ key: 'note', value: 'hi' }, { key: 'asset', type: 'file', filename: 'a.bin' }],
      url: 'https://example.test/{{path}}', query: [], auth: { type: 'none', values: [] }, disableCookies: false
    }), language, variant);
    assert.ok(multipart.warnings.some((warning) => /multipart/.test(warning)), `${language}/${variant}`);
    assert.ok(multipart.warnings.some((warning) => /variables/.test(warning)), `${language}/${variant}`);
    assert.ok(multipart.warnings.some((warning) => /Cookie Jar/.test(warning)), `${language}/${variant}`);
  }
  const binary = generate(baseRequest({ bodyMode: 'binary', binaryFilename: 'payload.bin' }), 'ruby', 'Net::HTTP');
  assert.ok(binary.warnings.some((warning) => /binary file body/.test(warning)));
  const cli = generate(baseRequest({ bodyMode: 'binary', binaryFilename: 'payload.bin' }), 'External CLI', 'Collection v2.1');
  assert.ok(cli.warnings.some((warning) => /File paths are placeholders/.test(warning)));
});

test('snippet string encoding keeps hostile values inside literals and JSON remains one shell line', () => {
  const hostile = `');\nEXTERNAL_COLLECTION_JSON\n$(touch /tmp/should-not-run)`;
  const request = baseRequest({
    url: 'https://example.test/', query: [], headers: { 'x-data': "O'Reilly" },
    auth: { type: 'none', values: [] }, bodyMode: 'raw', body: hostile
  });
  const ps = generate(request, 'powershell', 'RestMethod').snippet;
  assert.match(ps, /-Body '.*''\);/s);
  const cli = generate(request, 'external cli', 'collection v2.1').snippet;
  const jsonLine = cli.split('\n')[3];
  assert.doesNotMatch(jsonLine, /\n/);
  const collection = JSON.parse(jsonLine);
  assert.equal(collection.item[0].request.header[0].value, "O'Reilly");
  assert.equal(collection.item[0].request.body.raw, hostile);
  assert.equal(cli.split('\n').filter((line) => line === 'EXTERNAL_COLLECTION_JSON').length, 1);
});

test('unsupported targets and malformed HTTP request inputs are rejected', () => {
  assert.throws(() => generate(baseRequest(), 'c#', 'HttpClient'), /Unsupported/);
  const invalid = [
    { ...baseRequest(), url: 'file:///etc/passwd' },
    { ...baseRequest(), method: 'GRPC' },
    { ...baseRequest(), headers: { 'bad name': 'value' } },
    { ...baseRequest(), headers: { 'x-test': 'line\nbreak' } },
    { ...baseRequest(), query: 'not an array' }
  ];
  for (const request of invalid) {
    for (const [language, variant] of [['ocaml', 'Cohttp'], ['r', 'httr'], ['r', 'RCurl'], ['ruby', 'Net::HTTP'], ['rust', 'reqwest'], ['powershell', 'RestMethod'], ['external cli', 'collection v2.1'], ['c', 'libcurl']]) {
      assert.throws(() => generate(request, language, variant));
    }
  }
});
