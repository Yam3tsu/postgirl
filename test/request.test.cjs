const assert = require('node:assert/strict');
const test = require('node:test');
const { createCookieJar, requestCookieHeader } = require('../backend/cookie-jar.cjs');
const { environmentMap, interpolate, interpolateDeep, readResponseBody, runTests, sendRequest } = require('../backend/request.cjs');
const { startHttpServer } = require('./helpers.cjs');

test('HTTP response body reader retains only the preview limit and counts the entire stream', async () => {
  const chunks = [Buffer.from('abc'), Buffer.from('defg'), Buffer.from('hij')];
  let readCount = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (readCount === chunks.length) { controller.close(); return; }
      controller.enqueue(chunks[readCount++]);
    }
  });
  const bounded = await readResponseBody(body, 5);
  assert.equal(bounded.visible.toString(), 'abcde');
  assert.equal(bounded.size, 10);
  assert.equal(bounded.truncated, true);
  assert.equal(readCount, 3);

  const complete = await readResponseBody(new Blob(['small response']).stream(), 32);
  assert.equal(complete.visible.toString(), 'small response');
  assert.equal(complete.size, 14);
  assert.equal(complete.truncated, false);
  assert.deepEqual(await readResponseBody(null, 0), { visible: Buffer.alloc(0), size: 0, truncated: false });
  const streamFailure = new Error('response stream failed');
  const failedBody = new ReadableStream({ pull(controller) { controller.error(streamFailure); } });
  await assert.rejects(readResponseBody(failedBody, 5), /response stream failed/);
  await assert.rejects(readResponseBody(null, -1), /non-negative safe integer/);
});

test('variable interpolation is recursive and leaves unresolved values intact', () => {
  assert.equal(interpolate('https://{{host}}/{{ path }}', { host: 'api.test', path: 'users' }), 'https://api.test/users');
  assert.equal(interpolate('{{missing}}', {}), '{{missing}}');
  assert.deepEqual(interpolateDeep({ nested: ['{{n}}', 3], value: '{{n}}' }, { n: 9 }), { nested: ['9', 3], value: '9' });
  assert.deepEqual(environmentMap({ environments: [{ id: 'e', values: [{ key: 'a', value: '1' }, { key: 'b', value: '2', enabled: false }] }] }, 'e'), { a: '1' });
});

test('sendRequest composes variables, pre-request scripts, query, auth, headers and tests', async (t) => {
  const received = [];
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"ok":true}');
    });
  });
  t.after(() => local.close());
  const state = { activeEnvironmentId: 'env', environments: [{ id: 'env', values: [{ key: 'token', value: 'old' }] }] };
  const { result, values } = await sendRequest({
    url: `${local.origin}/items?keep=1`, method: 'POST', environmentId: 'env', query: [{ key: 'q', value: '{{token}}' }, { key: 'unused', value: 'x', enabled: false }],
    headers: { 'X-Test': '{{token}}' }, body: 'value={{token}}', auth: { type: 'bearer', values: [{ key: 'token', value: '{{token}}' }] },
    preRequest: "pm.environment.set('token', 'new-token')", tests: "pm.test('created', () => pm.expect(pm.response.code).to.eql(201));"
  }, state);
  assert.equal(values.token, 'new-token');
  assert.equal(result.code, 201); assert.equal(result.tests[0].passed, true);
  assert.match(received[0].url, /keep=1/); assert.match(received[0].url, /q=new-token/); assert.doesNotMatch(received[0].url, /unused=/);
  assert.equal(received[0].headers['x-test'], 'new-token');
  assert.equal(received[0].headers.authorization, 'Bearer new-token');
  assert.equal(received[0].body, 'value=new-token');
});

test('Collection variables resolve below environment and data scopes, and scripts can read/write their scope', async (t) => {
  let received;
  const local = await startHttpServer((req, res) => {
    received = { url: req.url, header: req.headers['x-scope'] };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => local.close());
  const state = {
    collections: [{ id: 'collection', variables: [
      { key: 'host', value: local.origin }, { key: 'scope', value: 'collection' }, { key: 'disabled', value: 'hidden', enabled: false }
    ] }],
    environments: [{ id: 'environment', values: [{ key: 'scope', value: 'environment' }] }], activeEnvironmentId: 'environment'
  };
  const sent = await sendRequest({
    collectionId: 'collection', environmentId: 'environment', url: '{{host}}/items/{{scope}}/{{newValue}}',
    headers: { 'x-scope': '{{scope}}' },
    preRequest: "pm.collectionVariables.set('newValue', 'from-script')",
    tests: "pm.test('scope', () => pm.expect(pm.collectionVariables.get('scope')).to.eql('collection'))"
  }, state);
  assert.equal(received.url, '/items/environment/from-script');
  assert.equal(received.header, 'environment');
  assert.equal(state.collections[0].variables.find((item) => item.key === 'newValue'), undefined);
  assert.equal(sent.collectionValues.newValue, 'from-script');
  assert.equal(sent.result.tests[0].passed, true);
  assert.equal(sent.collectionValues.disabled, undefined);
});

test('Globals resolve below Collection and Environment, support pm.globals, and report writes for persistence', async (t) => {
  let received;
  const local = await startHttpServer((req, res) => {
    received = req.url;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => local.close());
  const state = {
    activeWorkspaceId: 'w',
    globals: [{ workspaceId: 'w', values: [
      { key: 'host', value: local.origin }, { key: 'scope', value: 'global' },
      { key: 'old', value: 'remove-me' }, { key: 'globalOnly', value: 'base' }
    ] }],
    collections: [{ id: 'c', variables: [{ key: 'scope', value: 'collection' }] }],
    environments: [{ id: 'e', values: [{ key: 'scope', value: 'environment' }] }], activeEnvironmentId: 'e'
  };
  const sent = await sendRequest({
    collectionId: 'c', environmentId: 'e', iterationData: { scope: 'iteration' },
    url: '{{host}}/items/{{scope}}/{{newGlobal}}',
    preRequest: "pm.globals.set('scope', 'updated-global'); pm.globals.set('newGlobal', 'created'); pm.globals.set('preOnly', 'yes')",
    tests: "pm.test('scopes', () => { pm.expect(pm.globals.get('scope')).to.eql('updated-global'); pm.expect(pm.globals.has('newGlobal')).to.be.true; pm.expect(pm.globals.replaceIn('{{newGlobal}}')).to.eql('created'); pm.expect(pm.variables.get('scope')).to.eql('iteration'); }); pm.globals.set('testOnly', 'yes'); pm.globals.unset('old')"
  }, state);
  assert.equal(received, '/items/iteration/created');
  assert.equal(sent.values.scope, 'iteration');
  assert.equal(sent.values.newGlobal, 'created');
  assert.deepEqual(sent.globalChanges, {
    scope: 'updated-global', newGlobal: 'created', preOnly: 'yes', testOnly: 'yes', old: null
  });
  assert.deepEqual(state.globals[0].values.map((item) => item.key), ['host', 'scope', 'old', 'globalOnly']);

  const globals = { keep: 'x' };
  const changes = {};
  const cleared = runTests('pm.globals.clear()',
    { code: 200, status: 'OK', responseTime: 1, headers: {}, body: '' }, {}, {}, {}, {}, () => {}, globals, changes, ['keep', 'disabled']);
  assert.deepEqual(cleared, []);
  assert.deepEqual(globals, {});
  assert.deepEqual(changes, { keep: null, disabled: null });
});

test('sendRequest encodes structured query/form data, multipart files, and GraphQL', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      seen.push({ url: req.url, contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    });
  });
  t.after(() => local.close());
  const state = { environments: [], activeEnvironmentId: null };
  await sendRequest({ url: local.origin, method: 'POST', bodyMode: 'urlencoded', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, bodyData: [{ key: 'text', value: 'a b&c' }] }, state);
  assert.equal(seen[0].contentType, 'application/x-www-form-urlencoded'); assert.equal(seen[0].body, 'text=a+b%26c');
  await sendRequest({ url: local.origin, method: 'POST', bodyMode: 'formdata', headers: { 'content-type': 'multipart/form-data' }, bodyData: [{ key: 'file', type: 'file', filename: 'a.txt', contentType: 'text/plain', fileBase64: Buffer.from('payload').toString('base64') }] }, state);
  assert.match(seen[1].contentType, /multipart\/form-data; boundary=/); assert.match(seen[1].body, /filename="a.txt"/); assert.match(seen[1].body, /payload/);
  const graphql = await sendRequest({ url: local.origin, method: 'GET', graphql: { query: 'query { item(id: "{{id}}") }', variables: { id: '{{id}}' } } }, { environments: [{ id: 'g', values: [{ key: 'id', value: '42' }] }], activeEnvironmentId: 'g' });
  assert.equal(graphql.result.code, 200); assert.equal(seen[2].contentType, 'application/json');
  assert.deepEqual(JSON.parse(seen[2].body), { query: 'query { item(id: "42") }', variables: { id: '42' } });
});

test('sendRequest rejects unsupported URLs and enforces its request timeout', async (t) => {
  await assert.rejects(sendRequest({ url: 'file:///etc/passwd' }, { environments: [] }), /URL http/);
  const local = await startHttpServer((_req, _res) => {}); t.after(() => local.close());
  await assert.rejects(sendRequest({ url: local.origin, timeout: 1000 }, { environments: [] }), (error) => error.name === 'AbortError');
});

test('sendRequest aborts an active HTTP fetch when its caller signal fires', async (t) => {
  let received;
  const receivedPromise = new Promise((resolve) => { received = resolve; });
  let closed;
  const closedPromise = new Promise((resolve) => { closed = resolve; });
  const local = await startHttpServer((_req, res) => {
    received();
    res.on('close', closed);
  });
  t.after(() => local.close());
  const controller = new AbortController();
  const sending = sendRequest({ url: `${local.origin}/cancel` }, { environments: [] }, { signal: controller.signal });
  await receivedPromise;
  controller.abort(new DOMException('Runner stopped', 'AbortError'));
  await assert.rejects(sending, (error) => error.name === 'AbortError' && error.message === 'Runner stopped');
  await closedPromise;
});

test('sendRequest preserves response headers and separate Set-Cookie values for the viewer', async (t) => {
  const local = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['sid=one; Path=/', 'theme=dark; Path=/'] });
    res.end('{"ready":true}');
  });
  t.after(() => local.close());
  const { result } = await sendRequest({ url: local.origin }, { environments: [] });
  assert.equal(result.headers['content-type'], 'application/json');
  assert.deepEqual(result.cookies, ['sid=one; Path=/', 'theme=dark; Path=/']);
});

test('sendRequest uses the local cookie jar and honors explicit and disabled cookie modes', async (t) => {
  const received = [];
  const local = await startHttpServer((req, res) => {
    received.push({ path: req.url, cookie: req.headers.cookie || '' });
    if (req.url === '/login') res.setHeader('set-cookie', 'session=from-server; HttpOnly; Path=/');
    res.end('ok');
  });
  t.after(() => local.close());
  const jar = createCookieJar();

  await sendRequest({ url: `${local.origin}/login` }, { environments: [] }, { cookieJar: jar });
  assert.equal(requestCookieHeader(jar, local.origin), 'session=from-server');
  await sendRequest({ url: `${local.origin}/next` }, { environments: [] }, { cookieJar: jar });
  await sendRequest({ url: `${local.origin}/explicit`, headers: { Cookie: 'manual=only' } }, { environments: [] }, { cookieJar: jar });
  await sendRequest({ url: `${local.origin}/disabled`, disableCookies: true }, { environments: [] }, { cookieJar: jar });

  assert.deepEqual(received, [
    { path: '/login', cookie: '' },
    { path: '/next', cookie: 'session=from-server' },
    { path: '/explicit', cookie: 'manual=only' },
    { path: '/disabled', cookie: '' }
  ]);
  assert.equal(requestCookieHeader(jar, local.origin), 'session=from-server');
});

test('sendRequest uploads binary bytes verbatim and rejects missing or oversized payloads', async (t) => {
  let received;
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      received = { contentType: req.headers['content-type'], bytes: Buffer.concat(chunks) };
      res.writeHead(204); res.end();
    });
  });
  t.after(() => local.close());
  const payload = Buffer.from([0, 1, 127, 128, 255]);
  const { result } = await sendRequest({ url: local.origin, method: 'PUT', bodyMode: 'binary', binaryBase64: payload.toString('base64'), binaryContentType: 'application/octet-stream' }, { environments: [] });
  assert.equal(result.code, 204);
  assert.equal(received.contentType, 'application/octet-stream');
  assert.deepEqual(received.bytes, payload);
  await assert.rejects(sendRequest({ url: local.origin, method: 'POST', bodyMode: 'binary' }, { environments: [] }), /Select a binary file/);
  await assert.rejects(sendRequest({ url: local.origin, method: 'POST', bodyMode: 'binary', binaryBase64: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') }, { environments: [] }), /invalid or exceeds 10 MiB/);
});

test('sendRequest returns an inline-safe base64 copy for raster image previews', async (t) => {
  const image = Buffer.from([137, 80, 78, 71, 0, 255]);
  const local = await startHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(image); });
  t.after(() => local.close());
  const { result } = await sendRequest({ url: local.origin }, { environments: [] });
  assert.equal(result.bodyBase64, image.toString('base64'));
  assert.equal(result.truncated, false);
});

test('sendRequest preserves bounded PDF bytes for the local document preview', async (t) => {
  const pdf = Buffer.from('%PDF-1.4\nlocal-pdf-fixture\n%%EOF', 'ascii');
  const local = await startHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf; charset=binary' }); res.end(pdf); });
  t.after(() => local.close());
  const { result } = await sendRequest({ url: local.origin }, { environments: [] });
  assert.equal(result.body, '(PDF document — open the Preview tab)');
  assert.equal(result.bodyBase64, pdf.toString('base64'));
  assert.equal(result.truncated, false);
});
