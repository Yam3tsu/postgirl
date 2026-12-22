const test = require('node:test');
const assert = require('node:assert/strict');
const { sendRequest, runTests } = require('../backend/request.cjs');
const { scriptHeaderList, scriptRequestModel, applyScriptRequest } = require('../backend/script-request.cjs');
const { importCollectionV21, exportCollectionV21 } = require('../backend/collection.cjs');
const { startHttpServer, withBackend, api } = require('./helpers.cjs');

const response = {
  status: 'OK', code: 200, responseTime: 8, size: 31, truncated: false,
  headers: { 'X-Flag': 'true' }, body: '{"items":[{"x":1,"y":2}]}'
};

test('Chai response checks work directly and with expect, including schema validation, skip and index', async () => {
  const tests = await runTests(`
    pm.test.skip('future', () => { throw Error('ignored'); });
    pm.test('checks', () => {
      pm.expect(pm.test.index()).to.equal(2);
      pm.response.to.be.ok;
      pm.response.to.be.success;
      pm.response.to.not.be.error;
      pm.expect(pm.response).to.have.status('OK');
      pm.response.to.have.statusCode(200);
      pm.response.to.have.statusReason('OK');
      pm.response.to.have.statusCodeClass(2);
      pm.response.to.have.header('x-flag', 'true');
      pm.response.to.not.have.header('absent');
      pm.response.to.have.withBody;
      pm.response.to.be.json;
      pm.response.to.have.jsonBody();
      pm.response.to.have.jsonBody('items[0]', {y:2,x:1});
      pm.response.to.have.body({items:[{y:2,x:1}]});
      pm.response.to.have.body(/"items"/);
      pm.response.to.have.body(pm.response.text());
      pm.response.to.have.body();
      pm.response.to.have.responseTime.below(10);
      pm.response.to.have.responseSize(31);
      pm.response.to.have.jsonSchema({type:'object', required:['items'], properties:{items:{type:'array'}}});
      expect(pm.response.json().items).to.be.an('array').with.lengthOf(1);
      expect(1).to.be.ok;
      expect(pm.response.truncated).to.be.false;
    });
    pm.test('syntax only');
    pm.test('async', async () => { await Promise.resolve(); pm.expect(false).to.be.true; });
    pm.test('not found', () => pm.response.to.have.jsonBody('items[1].missing'));
    pm.test('schema mismatch', () => pm.response.to.have.jsonSchema({type:'string'}));
    pm.test('oversize', () => pm.response.to.have.jsonSchema({description:'x'.repeat(65536)}));
    pm.test('async schema', () => pm.response.to.have.jsonSchema({$async:true}));
    pm.test('wrong model', () => pm.expect(5).to.be.success);
    pm.test('late skip', () => pm.execution.skipRequest());
  `, response, {});
  assert.equal(tests[0].skipped, true);
  assert.deepEqual(tests.map((row) => row.passed), [true, true, true, false, false, false, false, false, false, false], JSON.stringify(tests));
  assert.match(tests[5].error, /validation failed/);
  assert.match(tests[9].error, /pre-request/);
  assert.equal(runTests('pm.test("404", () => {pm.response.to.be.notFound; pm.response.to.be.clientError; pm.response.to.be.error;pm.response.to.not.be.json;})',
    { code: 404, status: 'Not Found', body: 'missing' }, {})[0].passed, true);
  assert.match(runTests('for(let i=0;i<101;i++) pm.test.skip(i)', response, {}).at(-1).error, /100 tests/);
});

test('mutable script request supports headers, queries, different body types and preserves the source', () => {
  const source = { url: 'http://localhost/path?raw=a%20b#part', method: 'PUT', body: 'original', headers: { A: 'first' } };
  const request = scriptRequestModel(source);
  assert.equal(request.url.raw, source.url);
  request.addHeader('B: second');
  request.upsertHeader({ key: 'a', value: 'new' });
  request.headers.add({ key: 'D', disabled: true });
  assert.equal(request.headers.count(), 2);
  assert.equal(request.headers.idx(0).value, 'new');
  const keys = [];
  request.headers.each(({ key }) => keys.push(key));
  assert.deepEqual(keys, ['A', 'B']);
  request.headers.remove((entry) => entry.key === 'B');
  request.addQueryParams('a=1&b=2');
  request.url.addQueryParams([{ key: 'x', value: '3' }]);
  request.removeQueryParams(['b', 'raw']);
  request.url.query.upsert({ key: 'a', value: '10' });
  assert.equal(request.toJSON().url, 'http://localhost/path?a=10&x=3#part');
  request.body.update('new');
  assert.equal(String(request.body), 'new');
  request.body.update({ mode: 'urlencoded', urlencoded: [{ key: 'v', value: '1' }] });
  assert.equal(applyScriptRequest(source, request).bodyData[0].enabled, true);
  request.body.update({ mode: 'graphql', graphql: { query: '{x}' } });
  assert.equal(applyScriptRequest(source, request).graphql.query, '{x}');
  assert.throws(() => request.body.update({ mode: 'file' }), /Unsupported/);
  assert.throws(() => request.headers.add({}), /non-empty key/);
  request.headers.clear();
  assert.equal(request.headers.count(), 0);
  assert.deepEqual(source.headers, { A: 'first' });
  assert.equal(source.body, 'original');
  assert.equal(scriptHeaderList([{ key: 'X', value: 1 }, { key: 'x', value: 2 }]).toObject().X, '1, 2');
  for (const body of [{ bodyMode: 'binary' }, { bodyMode: 'formdata', bodyData: [{ key: 'x' }] }, { graphql: { query: 'hello' } }]) {
    const model = scriptRequestModel({ ...source, ...body });
    assert.equal(applyScriptRequest({ ...source, ...body }, model).bodyMode, body.bodyMode || 'raw');
  }
});

test('async pre-request mutations reach the wire once and nested calls do not inherit scripts', async (t) => {
  const hits = [];
  const local = await startHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push({ method: req.method, url: req.url, flag: req.headers['x-flag'], body });
    res.writeHead(200); res.end('{"nested":true}');
  });
  t.after(() => local.close());
  const state = { environments: [], collections: [{ id: 'c', name: 'Group', preRequest: "pm.variables.set('v','local')", items: [] }] };
  const input = {
    collectionId: 'c', name: 'Edit', method: 'GET', url: local.origin + '/send?remove=1',
    query: [{ key: 'keep', value: '1' }], headers: { 'X-Flag': 'before' },
    preRequest: `
      const r = await pm.sendRequest('${local.origin}/nested');
      r.to.have.jsonBody('nested', true);
      pm.test('pre', () => pm.expect(pm.info.eventName).to.eql('prerequest'));
      pm.request.method = 'POST';
      pm.request.removeQueryParams('remove');
      pm.request.addQueryParams({key:'new',value:'{{v}}'});
      pm.request.headers.upsert({key:'x-flag',value:'{{v}}'});
      pm.request.body.update('updated');
    `,
    tests: `
      pm.test('post', () => {
        pm.expect(pm.info.eventName).to.equal('test');
        pm.expect(pm.request.method).to.equal('POST');
        pm.expect(pm.request.body.raw).to.equal('updated');
      });
    `
  };
  const before = structuredClone(input);
  const output = await sendRequest(input, state);
  assert.deepEqual(output.result.tests, [{ name: 'pre', passed: true }, { name: 'post', passed: true }]);
  assert.deepEqual(hits.map((hit) => hit.url), ['/nested', '/send?keep=1&new=local']);
  assert.deepEqual(hits[1], { method: 'POST', url: '/send?keep=1&new=local', flag: 'local', body: 'updated' });
  assert.deepEqual(input, before);
  const changed = await sendRequest({ url: 'unused', preRequest: `pm.request.url = '${local.origin}/new';` }, state);
  assert.equal(changed.result.url, local.origin + '/new');
});

test('skipping is effective before OAuth refresh, HTTP, post-response scripts and history', async (t) => {
  const { backend } = await withBackend(t);
  let hits = 0;
  const remote = await startHttpServer((_req, res) => { hits++; res.end('ok'); });
  t.after(() => remote.close());
  const output = await api(backend.origin, '/api/send', { body: {
    url: remote.origin, auth: { type: 'oauth2code', values: [{ key: 'expiresAt', value: '1' }, { key: 'refreshToken', value: 'test' }, { key: 'tokenUrl', value: remote.origin }] },
    preRequest: "await Promise.resolve(); pm.globals.set('seen', 'yes'); pm.execution.skipRequest(); pm.globals.set('seen', 'no')",
    tests: "throw new Error('test must not run')"
  } });
  assert.deepEqual(output, { skipped: true, tests: [] });
  assert.equal(hits, 0);
  const state = await api(backend.origin, '/api/state');
  assert.equal(state.history.length, 0);
  assert.equal(state.globals[0].values[0].value, 'yes');
});

test('imported scripts preserve disabled events and metadata on collection, folder and request', () => {
  const event = [{ listen: 'test', disabled: true, script: { exec: ['throw Error()'] } },
    { listen: 'test', marker: 12, script: { exec: 'pm.test("one")' } }, { listen: 'other' }];
  const input = { info: { name: 'root' }, event, item: [{ name: 'f', event, item: [{ name: 'r', event, request: {} }] }] };
  const collection = importCollectionV21(input);
  const original = exportCollectionV21(collection);
  for (const owner of [original, original.item[0], original.item[0].item[0]]) assert.deepEqual(owner.event, event);
  for (const owner of [collection, collection.items[0], collection.items[0].item[0]]) {
    assert.equal(owner.tests, 'pm.test("one")');
    owner.tests = 'pm.test("two")'; owner.preRequest = 'one\ntwo';
  }
  const edited = exportCollectionV21(collection);
  for (const owner of [edited, edited.item[0], edited.item[0].item[0]]) {
    assert.deepEqual(owner.event[0], event[0]);
    assert.deepEqual(owner.event[1].script.exec, ['pm.test("two")']);
    assert.equal(owner.event[1].marker, 12);
    assert.deepEqual(owner.event[3].script.exec, ['one', 'two']);
  }
});
