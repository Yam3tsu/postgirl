const assert = require('node:assert/strict');
const test = require('node:test');
const { exportCollectionV21 } = require('../backend/collection.cjs');
const { fromHar } = require('../backend/har.cjs');
const { scanSecrets } = require('../backend/secrets.cjs');

test('HAR importer maps HTTP requests, repeated query values, headers, cookies, forms and local binary bytes', () => {
  const result = fromHar({ log: { version: '1.2', title: 'Captured service', entries: [
    { request: {
      method: 'GET', url: 'https://api.test/users?tag=one&tag=two', comment: 'List users',
      queryString: [{ name: 'tag', value: 'one' }, { name: 'tag', value: 'two' }, { name: 'empty' }],
      headers: [{ name: 'X-Trace', value: 'trace-1' }, { name: ':authority', value: 'api.test' }],
      cookies: [{ name: 'session', value: 'abc' }]
    } },
    { request: {
      method: 'POST', url: 'https://api.test/form',
      postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'query', value: 'two words' }, { name: 'tag', value: 'a&b' }] }
    } },
    { request: {
      method: 'POST', url: 'https://api.test/upload',
      postData: { mimeType: 'multipart/form-data; boundary=ignored', params: [{ name: 'note', value: 'hello' }, { name: 'file', fileName: 'avatar.png', contentType: 'image/png' }] }
    } },
    { request: {
      method: 'PUT', url: 'https://api.test/blob',
      postData: { mimeType: 'application/octet-stream', encoding: 'base64', text: 'gAD/' }
    } }
  ] } }, { name: 'C:\\captures\\service.har' });
  const { collection, warnings } = result;
  assert.equal(collection.name, 'service');
  assert.deepEqual(collection.items.map((item) => item.name), [
    'List users', 'POST https://api.test/form', 'POST https://api.test/upload', 'PUT https://api.test/blob'
  ]);
  assert.deepEqual(collection.items[0].query.map(({ key, value }) => [key, value]), [['tag', 'one'], ['tag', 'two'], ['empty', '']]);
  assert.equal(collection.items[0].url, 'https://api.test/users');
  assert.equal(collection.items[0].headers['X-Trace'], 'trace-1');
  assert.equal(collection.items[0].headers.Cookie, 'session=abc');
  assert.deepEqual(collection.items[1].bodyData.map(({ key, value }) => [key, value]), [['query', 'two words'], ['tag', 'a&b']]);
  assert.equal(collection.items[1].bodyMode, 'urlencoded');
  assert.equal(collection.items[2].bodyMode, 'formdata');
  assert.deepEqual(collection.items[2].bodyData.map(({ key, type, filename }) => [key, type, filename || '']), [
    ['note', 'text', ''], ['file', 'file', 'avatar.png']
  ]);
  assert.equal(collection.items[3].bodyMode, 'binary');
  assert.equal(collection.items[3].binaryBase64, 'gAD/');
  assert.equal(collection.items[3].binaryContentType, 'application/octet-stream');
  assert.ok(warnings.some((warning) => warning.includes('pseudo-header')));
  assert.ok(warnings.some((warning) => warning.includes('path placeholder')));

  const exported = exportCollectionV21(collection);
  assert.equal(exported.item[3].request.body.mode, 'file');
  assert.equal(exported.item[3].request.body.file.src, 'har-request-4.bin');
});

test('HAR importer validates format and bounds while retaining valid requests beside skipped entries', () => {
  assert.throws(() => fromHar('{not-json'), /not valid JSON/);
  const cyclic = {}; cyclic.loop = cyclic;
  assert.throws(() => fromHar(cyclic), /valid JSON data/);
  assert.throws(() => fromHar({ log: { entries: {} } }), /HAR/);
  assert.throws(() => fromHar({ log: { version: '2.0', entries: [] } }), /HAR 1\.x/);
  assert.throws(() => fromHar({ log: { entries: Array.from({ length: 5001 }, () => ({})) } }), /5,000 entries/);

  const partial = fromHar({ log: { version: '1.2', entries: [
    {},
    { request: { method: 'BAD METHOD', url: 'https://api.test/invalid-method' } },
    { request: { method: 'GET', url: 'not a URL' } },
    { request: { method: 'GET', url: 'file:///tmp/data' } },
    { request: { method: 'GET', url: 'https://user:pass@api.test/secret' } },
    { request: { method: 'GET', url: 'https://api.test/ok?fallback=one', headers: [{ name: 'bad header', value: 'x' }], postData: { mimeType: 'text/plain', text: 'hello' } } },
    { request: { method: 'POST', url: 'https://api.test/file-as-text', postData: { mimeType: 'text/plain', text: 'caption', params: [{ name: 'upload', fileName: 'payload.bin' }] } } }
  ] } });
  assert.equal(partial.collection.items.length, 2);
  assert.equal(partial.collection.items[0].body, 'hello');
  assert.deepEqual(partial.collection.items[0].query.map(({ key, value }) => [key, value]), [['fallback', 'one']]);
  assert.equal(partial.collection.items[1].body, 'caption');
  assert.ok(partial.warnings.some((warning) => warning.includes('missing request')));
  assert.ok(partial.warnings.some((warning) => warning.includes('invalid HTTP method')));
  assert.ok(partial.warnings.some((warning) => warning.includes('invalid URL')));
  assert.ok(partial.warnings.some((warning) => warning.includes('only HTTP(S)')));
  assert.ok(partial.warnings.some((warning) => warning.includes('invalid HTTP header')));
  assert.ok(partial.warnings.some((warning) => warning.includes('not mapped to structured fields')));
  assert.ok(partial.warnings.some((warning) => warning.includes('without a multipart mime type')));

  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'POST', url: 'https://api.test', postData: { encoding: 'base64', text: 'bad!' } } }] } }), /invalid base64/);
  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'POST', url: 'https://api.test', postData: { encoding: 'base64', text: 'AB==' } } }] } }), /invalid base64/);
  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'POST', url: 'https://api.test', postData: { encoding: 'base64', text: 'A'.repeat(Math.ceil((10 * 1024 * 1024 + 1) / 3) * 4) } } }] } }), /10 MiB/);
  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'POST', url: 'https://api.test', postData: { mimeType: 'text/plain', text: 'x'.repeat(10 * 1024 * 1024 + 1) } } }] } }), /10 MiB/);
  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'GET', url: 'https://api.test', queryString: Array.from({ length: 1001 }, () => ({ name: 'x' })) } }] } }), /query parameter count/);
  assert.throws(() => fromHar({ log: { entries: [{ request: { method: 'GET', url: 'https://api.test', headers: Array.from({ length: 201 }, () => ({ name: 'x', value: 'y' })) } }] } }), /header count/);
});

test('Local secret scanner detects common token patterns and returns redacted previews with paths', () => {
  const state = {
    environments: [{ name: 'Dev', values: [{ key: 'key', value: 'AKIA1234567890ABCDEF' }] }],
    globals: [{ workspaceId: 'workspace-1', values: [{ key: 'token', value: 'Bearer abcdefghijklmnopqrstuvwxyz012345' }] }],
    collections: [{ name: 'API', items: [{ name: 'Folder', item: [{ name: 'Call', url: 'https://x.test', headers: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz012345' }, body: '-----BEGIN PRIVATE KEY-----' }] }] }]
  };
  const findings = scanSecrets(state);
  assert.equal(findings.length, 4);
  assert.ok(findings.some((item) => item.rule === 'AWS access key' && item.location.includes('Environment / Dev / key')));
  assert.ok(findings.some((item) => item.rule === 'Bearer token' && item.location.startsWith('Globals / workspace-1 / token')));
  assert.ok(findings.some((item) => item.rule === 'Bearer token' && item.preview.includes('…')));
  assert.ok(findings.some((item) => item.rule === 'Private key'));
  assert.equal(findings.some((item) => JSON.stringify(item).includes('abcdefghijklmnopqrstuvwxyz012345')), false);
});

test('Local secret scanner covers query, GraphQL, mock, imported metadata and history with bounds', () => {
  const gitlab = `glpat-${'g'.repeat(24)}`;
  const slack = `xoxb-${'s'.repeat(24)}`;
  const bearer = `Bearer ${'b'.repeat(36)}`;
  const github = `ghp_${'h'.repeat(36)}`;
  const google = `AIza${'K'.repeat(35)}`;
  const findings = scanSecrets({
    environments: [],
    collections: [{ name: 'Tokens', items: [{
      name: 'lookup', query: [{ key: 'token', value: gitlab }], graphql: { variables: { access: slack } },
      mock: { examples: [{ headers: { Authorization: bearer }, body: google }] },
      importSource: { customCredential: github }
    }] }],
    history: [{ method: 'POST', url: 'https://local.test/send', request: { body: github } }]
  });
  assert.deepEqual(new Set(findings.map((item) => item.rule)), new Set(['GitLab token', 'Slack token', 'Bearer token', 'Google API key', 'GitHub token']));
  assert.ok(findings.some((item) => item.location.includes('query / 0 / value')));
  assert.ok(findings.some((item) => item.location.startsWith('History / POST https://local.test/send')));
  assert.ok(findings.every((item) => !JSON.stringify(item).includes(gitlab) && !JSON.stringify(item).includes(github)));
  assert.deepEqual(scanSecrets({ collections: [{ name: 'Large', items: [{ body: 'x'.repeat(2 * 1024 * 1024 + 1) + github }] }] }), []);
});

test('HAR binary bodies stay aligned with the imported requests when other entries are skipped', () => {
  const post = (url, text) => ({
    request: { method: 'POST', url, postData: { text, encoding: 'base64', mimeType: 'application/octet-stream' } }
  });
  const { collection, warnings } = fromHar({ log: { entries: [
    { request: { url: 'invalid' } },
    post('https://api.test/first', 'AQI='),
    { request: { url: 'https://api.test/get' } },
    post('https://api.test/broken', '**'),
    post('https://api.test/last', 'AwQ=')
  ] } });
  assert.equal(warnings.length, 2);
  assert.deepEqual(collection.items.map(item => item.binaryBase64 || ''), ['AQI=', '', 'AwQ=']);
  assert.equal(collection.items[2].binaryFilename, 'har-request-5.bin');
});
