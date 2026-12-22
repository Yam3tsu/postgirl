const assert = require('node:assert/strict');
const test = require('node:test');
const { exportCollectionV21, flattenItems, importCollectionV21 } = require('../backend/collection.cjs');

test('Collection import/export preserves folders, query, form bodies, auth, scripts and examples', () => {
  const input = { info: { name: 'Fixture' }, item: [{ name: 'Users', item: [{ name: 'lookup', request: {
    method: 'POST', url: { raw: 'https://api.test/users?tag=one', query: [{ key: 'tag', value: 'one' }, { key: 'skip', value: 'x', disabled: true }] },
    header: [{ key: 'x-test', value: 'yes' }, { key: 'x-off', value: 'no', disabled: true }],
    auth: { type: 'bearer', bearer: [{ key: 'token', value: 'secret-token' }] },
    body: { mode: 'formdata', formdata: [{ key: 'name', type: 'text', value: 'Ada' }, { key: 'avatar', type: 'file', src: '/tmp/avatar.png', disabled: true }] }
  }, event: [{ listen: 'prerequest', script: { exec: ['pm.environment.set("x", "1");'] } }, { listen: 'test', script: { exec: ['pm.test("ok", () => {});'] } }], response: [{ name: 'Queued', code: 202, header: [{ key: 'content-type', value: 'application/json' }], body: '{"queued":true}' }, { name: 'Accepted', code: 201, header: [{ key: 'content-type', value: 'text/plain' }], body: 'accepted' }] }] }] };
  const collection = importCollectionV21(input);
  assert.equal(collection.name, 'Fixture');
  const requests = flattenItems(collection.items);
  assert.equal(requests[0].displayPath, 'Users / lookup');
  assert.deepEqual(requests[0].query, [{ key: 'tag', value: 'one', enabled: true }, { key: 'skip', value: 'x', enabled: false }]);
  assert.equal(requests[0].bodyData[1].filename, '/tmp/avatar.png');
  assert.equal(requests[0].auth.values[0].value, 'secret-token');
  assert.match(requests[0].preRequest, /environment.set/);
  assert.equal(requests[0].mock.status, 202);
  assert.deepEqual(requests[0].mock.examples.map((example) => example.name), ['Queued', 'Accepted']);

  const exported = exportCollectionV21(collection);
  assert.equal(exported.info.name, 'Fixture');
  assert.equal(exported.item[0].item[0].request.url.raw, 'https://api.test/users');
  assert.equal(exported.item[0].item[0].request.url.query[1].disabled, true);
  assert.equal(exported.item[0].item[0].request.body.formdata[1].src, '/tmp/avatar.png');
  assert.equal(exported.item[0].item[0].request.auth.bearer[0].value, 'secret-token');
  assert.deepEqual(exported.item[0].item[0].response.map((response) => [response.name, response.code]), [['Queued', 202], ['Accepted', 201]]);
});

test('Collection round-trip preserves supported auth metadata and unknown entries while editing token values', () => {
  const source = { info: { name: 'Auth metadata' }, item: [
    { name: 'Bearer', request: { method: 'GET', url: 'https://api.test/bearer', auth: { type: 'bearer', vendor: { mode: 'custom' }, bearer: [
      { key: 'token', value: 'old-token', type: 'string', prefix: 'Token', description: 'Primary token' },
      { key: 'token', value: 'disabled-token', disabled: true, description: 'Disabled duplicate' },
      { key: 'custom-field', value: 'opaque', custom: 'preserve' }
    ] } } },
    { name: 'Basic', request: { method: 'GET', url: 'https://api.test/basic', auth: { type: 'basic', basic: [
      { key: 'username', value: 'ada', type: 'string', description: 'Account' },
      { key: 'password', value: 'old-password', type: 'string', description: 'Password', disabled: true },
      { key: 'realm', value: 'api', custom: 'keep' }
    ] } } }
  ] };
  const collection = importCollectionV21(source);
  let exported = exportCollectionV21(collection);
  assert.deepEqual(exported.item.map((item) => item.request.auth), source.item.map((item) => item.request.auth));

  collection.items[0].auth.values[0].value = 'new-token';
  collection.items[1].auth.values.find((entry) => entry.key === 'password').value = 'new-password';
  exported = exportCollectionV21(collection);
  assert.deepEqual(exported.item[0].request.auth.bearer, [
    { key: 'token', value: 'new-token', type: 'string', prefix: 'Token', description: 'Primary token' },
    { key: 'token', value: 'disabled-token', disabled: true, description: 'Disabled duplicate' },
    { key: 'custom-field', value: 'opaque', custom: 'preserve' }
  ]);
  assert.deepEqual(exported.item[1].request.auth.basic, [
    { key: 'username', value: 'ada', type: 'string', description: 'Account' },
    { key: 'password', value: 'new-password', type: 'string', description: 'Password', disabled: true },
    { key: 'realm', value: 'api', custom: 'keep' }
  ]);
});

test('Collection import and export support AWS Signature credentials without losing auth metadata', () => {
  const source = { info: { name: 'AWS auth' }, item: [{ name: 'Signed', request: {
    method: 'GET', url: 'https://api.example.test/items',
    auth: { type: 'awsv4', extension: 'keep', awsv4: [
      { key: 'accessKey', value: 'access-1', type: 'string' },
      { key: 'secretKey', value: 'secret-1', type: 'string', description: 'local secret' },
      { key: 'sessionToken', value: 'session-1', type: 'string' },
      { key: 'region', value: 'eu-west-1', type: 'string' },
      { key: 'service', value: 'execute-api', type: 'string' },
      { key: 'addAuthDataToQuery', value: false, type: 'boolean' },
      { key: 'custom', value: 'preserve', custom: true }
    ] }
  } }] };
  const collection = importCollectionV21(source);
  const request = flattenItems(collection.items)[0];
  assert.equal(request.importAuthUnsupported, false);
  assert.equal(request.auth.type, 'awsv4');
  assert.equal(request.auth.values.find((entry) => entry.key === 'addAuthDataToQuery').value, false);
  assert.deepEqual(exportCollectionV21(collection).item[0].request.auth, source.item[0].request.auth);

  request.auth.values.find((entry) => entry.key === 'region').value = 'us-west-2';
  const exported = exportCollectionV21(collection).item[0].request.auth;
  assert.equal(exported.extension, 'keep');
  assert.deepEqual(exported.awsv4.slice(0, 6).map(({ key, value, type }) => [key, value, type]), [
    ['accessKey', 'access-1', 'string'], ['secretKey', 'secret-1', 'string'], ['sessionToken', 'session-1', 'string'],
    ['region', 'us-west-2', 'string'], ['service', 'execute-api', 'string'], ['addAuthDataToQuery', false, 'boolean']
  ]);
  assert.deepEqual(exported.awsv4.at(-1), { key: 'custom', value: 'preserve', custom: true });
});

test('Collection import and export support EdgeGrid credentials and numeric body-hash limits', () => {
  const source = { info: { name: 'EdgeGrid auth' }, item: [{ name: 'Signed', request: {
    method: 'POST', url: 'https://api.example.test/items',
    auth: { type: 'edgegrid', extension: 'keep', edgegrid: [
      { key: 'accessToken', value: 'access-1', type: 'string' },
      { key: 'clientToken', value: 'client-1', type: 'string' },
      { key: 'clientSecret', value: 'secret-1', type: 'string' },
      { key: 'timestamp', value: '20261122T120000+0000', type: 'string' },
      { key: 'baseURL', value: 'api.example.test', type: 'string' },
      { key: 'headersToSign', value: 'content-type;x-test', type: 'string' },
      { key: 'maxBodySize', value: 131072, type: 'number' },
      { key: 'custom', value: 'preserve', custom: true }
    ] }
  } }] };
  const collection = importCollectionV21(source);
  const request = flattenItems(collection.items)[0];
  assert.equal(request.importAuthUnsupported, false);
  assert.equal(request.auth.type, 'edgegrid');
  assert.deepEqual(exportCollectionV21(collection).item[0].request.auth, source.item[0].request.auth);

  request.auth.values.find((entry) => entry.key === 'accessToken').value = 'access-2';
  const exported = exportCollectionV21(collection).item[0].request.auth;
  assert.equal(exported.extension, 'keep');
  assert.equal(exported.edgegrid.find((entry) => entry.key === 'accessToken').value, 'access-2');
  assert.equal(exported.edgegrid.find((entry) => entry.key === 'maxBodySize').value, 131072);
  assert.deepEqual(exported.edgegrid.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'preserve', custom: true });
});

test('Collection import and export support Hawk credentials and boolean payload options', () => {
  const source = { info: { name: 'Hawk auth' }, item: [{ name: 'Signed', request: {
    method: 'POST', url: 'https://api.example.test/resource',
    auth: { type: 'hawk', extension: 'keep', hawk: [
      { key: 'authId', value: 'client-id', type: 'string' },
      { key: 'authKey', value: 'client-secret', type: 'string' },
      { key: 'algorithm', value: 'sha256', type: 'string' },
      { key: 'includePayloadHash', value: true, type: 'boolean' },
      { key: 'extraData', value: 'context', type: 'string' },
      { key: 'custom', value: 'preserve', custom: true }
    ] }
  } }] };
  const collection = importCollectionV21(source);
  const request = flattenItems(collection.items)[0];
  assert.equal(request.importAuthUnsupported, false);
  assert.equal(request.auth.type, 'hawk');
  assert.equal(request.auth.values.find((entry) => entry.key === 'includePayloadHash').value, true);
  assert.deepEqual(exportCollectionV21(collection).item[0].request.auth, source.item[0].request.auth);

  request.auth.values.find((entry) => entry.key === 'authKey').value = 'updated-secret';
  const exported = exportCollectionV21(collection).item[0].request.auth;
  assert.equal(exported.extension, 'keep');
  assert.equal(exported.hawk.find((entry) => entry.key === 'authKey').value, 'updated-secret');
  assert.equal(exported.hawk.find((entry) => entry.key === 'includePayloadHash').value, true);
  assert.deepEqual(exported.hawk.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'preserve', custom: true });
});

test('Collection import and export support OAuth 1 credentials and signing options', () => {
  const source = { info: { name: 'OAuth 1 auth' }, item: [{ name: 'Signed', request: {
    method: 'POST', url: 'https://api.example.test/resource',
    auth: { type: 'oauth1', extension: 'keep', oauth1: [
      { key: 'consumerKey', value: 'consumer-id', type: 'string' },
      { key: 'consumerSecret', value: 'consumer-secret', type: 'string' },
      { key: 'token', value: 'access-token', type: 'string' },
      { key: 'tokenSecret', value: 'token-secret', type: 'string' },
      { key: 'signatureMethod', value: 'HMAC-SHA256', type: 'string' },
      { key: 'version', value: '1.0', type: 'string' },
      { key: 'includeBodyHash', value: true, type: 'boolean' },
      { key: 'addParamsToHeader', value: false, type: 'boolean' },
      { key: 'addEmptyParamsToSign', value: false, type: 'boolean' },
      { key: 'disableHeaderEncoding', value: false, type: 'boolean' },
      { key: 'privateKey', value: '', type: 'string' },
      { key: 'custom', value: 'preserve', custom: true }
    ] }
  } }] };
  const collection = importCollectionV21(source);
  const request = flattenItems(collection.items)[0];
  assert.equal(request.importAuthUnsupported, false);
  assert.equal(request.auth.type, 'oauth1');
  assert.deepEqual(exportCollectionV21(collection).item[0].request.auth, source.item[0].request.auth);

  request.auth.values.find((entry) => entry.key === 'consumerSecret').value = 'updated-secret';
  const exported = exportCollectionV21(collection).item[0].request.auth;
  assert.equal(exported.extension, 'keep');
  assert.equal(exported.oauth1.find((entry) => entry.key === 'consumerSecret').value, 'updated-secret');
  assert.equal(exported.oauth1.find((entry) => entry.key === 'includeBodyHash').value, true);
  assert.deepEqual(exported.oauth1.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'preserve', custom: true });
});

test('Collection import and export support Digest and JWT auth while retaining provider fields', () => {
  const source = { info: { name: 'Digest and JWT' }, item: [
    { name: 'Digest', request: { url: 'https://api.test/digest', auth: { type: 'digest', extension: 'keep', digest: [
      { key: 'username', value: 'ada', type: 'string' }, { key: 'password', value: 'digest-secret', type: 'string' },
      { key: 'algorithm', value: 'SHA-256', type: 'string' }, { key: 'qop', value: 'auth', type: 'string' },
      { key: 'disableRetryRequest', value: false, type: 'boolean' }, { key: 'custom', value: 'preserve' }
    ] } } },
    { name: 'JWT', request: { url: 'https://api.test/jwt', auth: { type: 'jwt', extension: 'keep', jwt: [
      { key: 'algorithm', value: 'HS256', type: 'string' }, { key: 'secret', value: 'jwt-secret', type: 'string' },
      { key: 'payload', value: { sub: 'ada' }, type: 'object' }, { key: 'header', value: { typ: 'JWT' }, type: 'object' },
      { key: 'isSecretBase64Encoded', value: false, type: 'boolean' }, { key: 'addTokenTo', value: 'header', type: 'string' },
      { key: 'custom', value: 'preserve' }
    ] } } }
  ] };
  const collection = importCollectionV21(source);
  const [digest, jwt] = flattenItems(collection.items);
  assert.equal(digest.importAuthUnsupported, false);
  assert.equal(jwt.importAuthUnsupported, false);
  assert.equal(JSON.parse(jwt.auth.values.find((entry) => entry.key === 'payload').value).sub, 'ada');
  assert.deepEqual(exportCollectionV21(collection).item.map((item) => item.request.auth), source.item.map((item) => item.request.auth));

  digest.auth.values.find((entry) => entry.key === 'password').value = 'updated-digest';
  jwt.auth.values.find((entry) => entry.key === 'payload').value = '{"sub":"grace"}';
  const exported = exportCollectionV21(collection).item;
  assert.equal(exported[0].request.auth.extension, 'keep');
  assert.equal(exported[0].request.auth.digest.find((entry) => entry.key === 'password').value, 'updated-digest');
  assert.deepEqual(exported[0].request.auth.digest.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'preserve' });
  assert.deepEqual(exported[1].request.auth.jwt.find((entry) => entry.key === 'payload').value, { sub: 'grace' });
  assert.deepEqual(exported[1].request.auth.jwt.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'preserve' });
});

test('Collection import rejects unrelated JSON and exports GraphQL plus urlencoded content', () => {
  assert.throws(() => importCollectionV21({ hello: 'world' }), /Collection v2\.1/);
  const collection = importCollectionV21({ info: { name: 'GraphQL' }, item: [{ name: 'gql', request: { url: 'https://api.test/graphql', body: { mode: 'graphql', graphql: { query: '{ hello }', variables: '{"name":"Ada"}' } } } }] });
  const request = exportCollectionV21(collection).item[0].request;
  assert.equal(request.body.mode, 'graphql');
  assert.equal(JSON.parse(request.body.graphql.variables).name, 'Ada');
  const urlencoded = exportCollectionV21({ name: 'body', items: [{ bodyMode: 'urlencoded', bodyData: [{ key: 'a', value: 'b' }] }] }).item[0].request.body;
  assert.equal(urlencoded.mode, 'urlencoded');
  assert.equal(urlencoded.urlencoded[0].value, 'b');
});

test('Collection import/export retains unmodeled metadata, disabled rows, and unsupported auth/body modes', () => {
  const source = {
    info: { name: 'Forward compatible', description: 'Collection note', custom_info: { marker: 'info-extra' } },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: 'collection-token' }] },
    variable: [{ key: 'baseUrl', value: 'https://api.test', type: 'string' }],
    event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: ['collection pre-request'] } }],
    protocolProfileBehavior: { disableBodyPruning: true },
    item: [{ name: 'Folder', description: 'Folder note', custom_folder: 'folder-extra', item: [{
      name: 'opaque request', description: 'Item note', custom_item: 'item-extra',
      request: {
        method: 'POST', description: 'Request note', custom_request: { marker: 'request-extra' },
        url: { raw: 'https://api.test/v1/items?q=one', host: ['api.test'], path: ['v1', 'items'], query: [{ key: 'q', value: 'one', description: 'Query note' }] },
        header: [
          { key: 'X-Disabled', value: 'preserve', disabled: true, description: 'Disabled header note' },
          { key: 'X-Repeat', value: 'first' }, { key: 'X-Repeat', value: 'second' }
        ],
        auth: { type: 'oauth2', oauth2: [{ key: 'clientSecret', value: 'opaque-client-secret' }] },
        body: { mode: 'file', file: { src: '/tmp/payload.bin' }, custom_body: 'body-extra' }
      },
      response: [{ name: 'Accepted', code: 202, status: 'Accepted', body: 'ok', custom_response: 'response-extra' }]
    }] }, { name: 'inherits auth', request: { method: 'GET', url: 'https://api.test/inherited' } }]
  };
  const collection = importCollectionV21(source);
  const exported = exportCollectionV21(collection);
  assert.equal(exported.info.description, 'Collection note');
  assert.deepEqual(exported.info.custom_info, { marker: 'info-extra' });
  assert.deepEqual(exported.auth, source.auth);
  assert.deepEqual(exported.variable, source.variable);
  assert.deepEqual(exported.event, source.event);
  assert.deepEqual(exported.protocolProfileBehavior, source.protocolProfileBehavior);
  const folder = exported.item[0];
  assert.equal(folder.description, 'Folder note');
  assert.equal(folder.custom_folder, 'folder-extra');
  const request = folder.item[0];
  assert.equal(request.custom_item, 'item-extra');
  assert.equal(request.request.custom_request.marker, 'request-extra');
  assert.equal(request.request.description, 'Request note');
  assert.deepEqual(request.request.url.host, ['api.test']);
  assert.equal(request.request.url.query[0].description, 'Query note');
  assert.equal(request.request.header[0].disabled, true);
  assert.equal(request.request.header[0].description, 'Disabled header note');
  assert.deepEqual(request.request.header.slice(1).map((header) => header.value), ['first', 'second']);
  assert.deepEqual(request.request.auth, source.item[0].item[0].request.auth);
  assert.deepEqual(request.request.body, source.item[0].item[0].request.body);
  assert.equal(request.custom_item, 'item-extra');
  assert.equal(request.response[0].custom_response, 'response-extra');
  assert.equal(request.response[0].body, 'ok');
  assert.equal(collection.items[1].auth.type, 'bearer');
  assert.equal(collection.items[1].auth.values[0].value, 'collection-token');
  assert.equal(collection.items[1].importAuthInherited, true);
  assert.equal(Object.hasOwn(exported.item[1].request, 'auth'), false);
});

test('Collection request cookie jar bypass round-trips through protocol profile behavior', () => {
  const source = { info: { name: 'Cookie behavior' }, item: [
    { name: 'Disabled', protocolProfileBehavior: { disableCookies: true, disableBodyPruning: true }, request: { method: 'GET', url: 'https://api.test/disabled' } },
    { name: 'Default', request: { method: 'GET', url: 'https://api.test/default' } }
  ] };
  const collection = importCollectionV21(source);
  assert.equal(collection.items[0].disableCookies, true);
  assert.equal(collection.items[1].disableCookies, false);
  assert.deepEqual(exportCollectionV21(collection).item[0].protocolProfileBehavior, source.item[0].protocolProfileBehavior);
  assert.equal(Object.hasOwn(exportCollectionV21(collection).item[1], 'protocolProfileBehavior'), false);

  collection.items[0].disableCookies = false;
  collection.items[1].disableCookies = true;
  const exported = exportCollectionV21(collection);
  assert.deepEqual(exported.item[0].protocolProfileBehavior, { disableCookies: false, disableBodyPruning: true });
  assert.deepEqual(exported.item[1].protocolProfileBehavior, { disableCookies: true });
});

test('Collection variables preserve values, disabled state, secret type, descriptions and extension fields', () => {
  const source = { info: { name: 'Scoped variables' }, variable: [
    { key: 'baseUrl', value: 'https://api.test', type: 'string', description: 'API origin', custom: 'keep' },
    { key: 'apiToken', value: 'source-token', type: 'secret' },
    { key: 'off', value: 'ignored', disabled: true }
  ], item: [] };
  const collection = importCollectionV21(source);
  assert.deepEqual(collection.variables.map(({ key, value, enabled, secret }) => ({ key, value, enabled, secret })), [
    { key: 'baseUrl', value: 'https://api.test', enabled: true, secret: false },
    { key: 'apiToken', value: 'source-token', enabled: true, secret: true },
    { key: 'off', value: 'ignored', enabled: false, secret: false }
  ]);
  collection.variables[0].value = 'https://new.test';
  const exported = exportCollectionV21(collection);
  assert.equal(exported.variable[0].value, 'https://new.test');
  assert.equal(exported.variable[0].custom, 'keep');
  assert.equal(exported.variable[1].type, 'secret');
  assert.equal(exported.variable[2].disabled, true);
});

test('Imported folders override parent auth and preserve templated query, fragment and string requests', () => {
  const input = {
    info: { name: 'Test' }, auth: { type: 'basic' }, item: [
      { name: 'Folder', auth: { type: 'bearer', bearer: [{ key: 'token', value: 'fixture' }] }, item: [
        { name: 'Nested', item: [{ name: 'One', request: { url: { raw: '{{url}}/a?x=1#h', query: [{ key: 'x', value: '1' }] } } }] },
        { name: 'Two', request: { auth: { type: 'noauth' }, url: { raw: '{{url}}/b?q=2', query: [] } } }
      ] },
      { name: 'Three', request: '{{url}}/c' }
    ]
  };
  const imported = importCollectionV21(input);
  const requests = flattenItems(imported.items);
  assert.deepEqual(requests.map((r) => r.url), ['{{url}}/a#h', '{{url}}/b?q=2', '{{url}}/c']);
  assert.deepEqual(requests.map((r) => r.auth.type), ['bearer', 'none', 'basic']);
  const exported = exportCollectionV21(imported);
  assert.deepEqual(exported.item[0].auth, input.item[0].auth);
  assert.equal(exported.item[0].item[0].item[0].request.auth, undefined);
  assert.equal(exported.item[1].request.url.raw, '{{url}}/c');
  assert.equal(Object.hasOwn(exported.item[1].request, '0'), false);
});

test('API Key import and export use the SDK placement key, omit implicit defaults and preserve opaque entries', () => {
  const original = { type: 'apikey', apikey: [
    { key: 'key', value: 'X-Example', type: 'string' },
    { key: 'value', value: '{{fixture}}', description: 'template' },
    { key: 'extra', value: 'preserve' }
  ] };
  const source = { info: { name: 'Placement' }, item: [{ name: 'Check', request: {
    url: { protocol: 'http', host: ['127', '0', '0', '1'], port: '{{port}}', path: ['a', { value: 'b' }], hash: 'part' },
    auth: original
  } }] };
  const collection = importCollectionV21(source);
  const request = collection.items[0];
  assert.equal(request.url, 'http://127.0.0.1:{{port}}/a/b#part');
  assert.equal(request.auth.type, 'apikey');
  assert.equal(request.importAuthUnsupported, false);
  assert.equal(request.auth.values[2].key, 'addTo');
  assert.equal(request.auth.values[2].value, 'header');
  assert.deepEqual(exportCollectionV21(collection).item[0].request.auth, original);
  request.auth.values[2].value = 'query';
  const changed = exportCollectionV21(collection).item[0].request.auth;
  assert.deepEqual(changed.apikey, [...original.apikey, { key: 'in', value: 'query' }]);
  assert.equal(importCollectionV21(exportCollectionV21(collection)).items[0].auth.values[2].value, 'query');
  const authored = exportCollectionV21({ name: 'New', items: [{ url: '{{base}}', auth: request.auth }] });
  assert.equal(authored.item[0].request.auth.apikey[2].key, 'in');
});

test('collection exports use the local schema and keep custom fields and the unmodified source', () => {
  const info = {
    name: 'Local', schema: 'https://schema.getdesktop.com/json/collection/v2.1.0/collection.json',
    _desktop_id: 'external', _desktop_exporter_id: 'external-user', _team_id: 'sample'
  };
  const collection = importCollectionV21({ info, item: [] });
  assert.deepEqual(exportCollectionV21(collection).info, {
    name: 'Local', schema: 'urn:postgirl:collection/v2.1.0/collection.json', id: collection.id, _team_id: 'sample'
  });
  assert.deepEqual(collection.importSource.info, info);
});
