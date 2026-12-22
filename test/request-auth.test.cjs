const assert = require('node:assert/strict');
const https = require('node:https');
const test = require('node:test');
const { OAuthClientCredentialsTokenCache, sendRequest } = require('../backend/request.cjs');
const { createDigestAuthorization } = require('../backend/auth-http.cjs');
const { createTlsFixture } = require('./fixtures/mtls.cjs');
const { startHttpServer } = require('./helpers.cjs');

test('sendRequest handles Basic auth and API keys in headers or query parameters', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-api-key'] });
    res.writeHead(204); res.end();
  });
  t.after(() => local.close());
  const state = { environments: [], activeEnvironmentId: null };
  await sendRequest({ url: `${local.origin}/basic`, auth: { type: 'basic', values: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'secret' }] } }, state);
  await sendRequest({ url: `${local.origin}/header`, auth: { type: 'apikey', values: [{ key: 'key', value: 'X-Api-Key' }, { key: 'value', value: 'header-secret' }] } }, state);
  await sendRequest({ url: `${local.origin}/query`, auth: { type: 'apikey', values: [{ key: 'key', value: 'access_token' }, { key: 'value', value: 'query-secret' }, { key: 'addTo', value: 'query' }] } }, state);
  assert.equal(seen[0].authorization, `Basic ${Buffer.from('ada:secret').toString('base64')}`);
  assert.equal(seen[1].apiKey, 'header-secret');
  assert.match(seen[2].url, /access_token=query-secret/);
});

test('sendRequest performs local Digest challenge-response and honors the no-retry option', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    seen.push({ authorization: req.headers.authorization, method: req.method, url: req.url });
    if (!req.headers.authorization) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="other", Digest realm="fixture", nonce="nonce-1", algorithm=SHA-256, qop="auth,auth-int", opaque="opaque-1"' });
      res.end('challenge'); return;
    }
    res.writeHead(200); res.end('authenticated');
  });
  t.after(() => local.close());
  const state = { environments: [] };
  const digestAuth = { type: 'digest', values: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'secret' }] };
  const result = await sendRequest({ url: `${local.origin}/digest?x=1`, method: 'GET', auth: digestAuth }, state, { digestRandom: () => Buffer.alloc(16, 0xab) });
  assert.equal(result.result.code, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].authorization, undefined);
  assert.match(seen[1].authorization, /^Digest username="ada", realm="fixture", nonce="nonce-1", uri="\/digest\?x=1", opaque="opaque-1", algorithm=SHA-256, qop=auth, nc=00000001, cnonce="abab/);
  assert.match(seen[1].authorization, /response="[a-f0-9]{64}"/);

  seen.length = 0;
  const noRetry = await sendRequest({ url: `${local.origin}/digest-no-retry`, method: 'GET', auth: { ...digestAuth, values: [...digestAuth.values, { key: 'disableRetryRequest', value: 'true' }] } }, state);
  assert.equal(noRetry.result.code, 401);
  assert.equal(seen.length, 1);
});

test('Digest auth-int materializes multipart once and signs the exact retried bytes', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ authorization: req.headers.authorization, contentType: req.headers['content-type'], body });
      if (!req.headers.authorization) {
        res.writeHead(401, { 'www-authenticate': 'Digest realm="multipart", nonce="n-1", algorithm=SHA-256, qop="auth-int"' });
        res.end('challenge'); return;
      }
      res.writeHead(200); res.end('ok');
    });
  });
  t.after(() => local.close());
  const digest = { type: 'digest', values: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'secret' }] };
  const response = await sendRequest({
    method: 'POST', url: `${local.origin}/multipart`, bodyMode: 'formdata',
    bodyData: [{ key: 'field', value: 'part-value', type: 'text', enabled: true }], auth: digest
  }, { environments: [] }, { digestRandom: () => Buffer.alloc(16, 0x11) });
  assert.equal(response.result.code, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].body.equals(seen[1].body), true);
  assert.equal(seen[0].contentType, seen[1].contentType);
  const expected = createDigestAuthorization({
    challenge: { realm: 'multipart', nonce: 'n-1', algorithm: 'SHA-256', qop: 'auth-int' },
    username: 'ada', password: 'secret', method: 'POST', url: `${local.origin}/multipart`, body: seen[1].body,
    clientNonce: '11'.repeat(16)
  });
  assert.equal(seen[1].authorization, expected);
});

test('sendRequest generates JWT bearer authorization and query placement locally', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    seen.push({ authorization: req.headers.authorization, url: req.url });
    res.writeHead(200); res.end('ok');
  });
  t.after(() => local.close());
  const state = { environments: [{ id: 'jwt-env', values: [{ key: 'subject', value: 'ada' }] }], activeEnvironmentId: 'jwt-env' };
  await sendRequest({
    url: `${local.origin}/jwt`, headers: { Authorization: 'Basic old' },
    auth: { type: 'jwt', values: [
      { key: 'algorithm', value: 'HS256' }, { key: 'secret', value: 'local-secret' },
      { key: 'header', value: '{"typ":"JWT"}' }, { key: 'payload', value: '{"sub":"{{subject}}"}' }
    ] }
  }, state);
  const headerToken = seen[0].authorization.slice('Bearer '.length);
  const [header, payload, signature] = headerToken.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { typ: 'JWT', alg: 'HS256' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { sub: 'ada' });
  assert.equal(signature.length, 43);

  await sendRequest({ url: `${local.origin}/jwt?keep=1&token=old`, auth: { type: 'jwt', values: [
    { key: 'algorithm', value: 'HS256' }, { key: 'secret', value: 'local-secret' },
    { key: 'payload', value: '{}' }, { key: 'addTokenTo', value: 'queryParam' }, { key: 'queryParamKey', value: 'token' }
  ] } }, state);
  const query = new URL(`http://local${seen[1].url}`).searchParams;
  assert.equal(query.get('keep'), '1');
  assert.notEqual(query.get('token'), 'old');
  assert.equal(seen[1].authorization, undefined);
});

test('sendRequest applies AWS SigV4 after scope interpolation and signs the exact local payload', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method, url: req.url, authorization: req.headers.authorization,
        date: req.headers['x-amz-date'], payloadHash: req.headers['x-amz-content-sha256'],
        sessionToken: req.headers['x-amz-security-token'], body: Buffer.concat(chunks).toString()
      });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
    });
  });
  t.after(() => local.close());
  const environment = { id: 'sigv4-env', values: [
    { key: 'awsAccess', value: 'AKIDEXAMPLE' },
    { key: 'awsSecret', value: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    { key: 'awsSession', value: 'temporary-token' },
    { key: 'awsRegion', value: 'us-west-2' }
  ] };
  const body = '{"message":"signed bytes"}';
  const sent = await sendRequest({
    url: `${local.origin}/signed`, method: 'POST', bodyMode: 'raw', body,
    auth: { type: 'awsv4', values: [
      { key: 'accessKey', value: '{{awsAccess}}' }, { key: 'secretKey', value: '{{awsSecret}}' },
      { key: 'sessionToken', value: '{{awsSession}}' }, { key: 'region', value: '{{awsRegion}}' },
      { key: 'service', value: 'execute-api' }, { key: 'addAuthDataToQuery', value: 'false' }
    ] }
  }, { environments: [environment], activeEnvironmentId: environment.id }, { awsSigV4Timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(sent.result.code, 200);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].body, body);
  assert.equal(seen[0].date, '20240102T030405Z');
  assert.equal(seen[0].payloadHash, require('node:crypto').createHash('sha256').update(body).digest('hex'));
  assert.equal(seen[0].sessionToken, 'temporary-token');
  assert.match(seen[0].authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20240102\/us-west-2\/execute-api\/aws4_request,/);
  assert.match(seen[0].authorization, /SignedHeaders=.*Signature=[a-f0-9]{64}$/);
});

test('sendRequest sends AWS SigV4 presigned query credentials without an Authorization header', async (t) => {
  let seen;
  const local = await startHttpServer((req, res) => {
    seen = { url: req.url, authorization: req.headers.authorization, date: req.headers['x-amz-date'] };
    res.writeHead(200); res.end('ok');
  });
  t.after(() => local.close());
  const sent = await sendRequest({
    url: `${local.origin}/presigned?existing=one`,
    auth: { type: 'awsv4', values: [
      { key: 'accessKey', value: 'AKIDEXAMPLE' }, { key: 'secretKey', value: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      { key: 'region', value: 'us-east-1' }, { key: 'service', value: 'execute-api' }, { key: 'addAuthDataToQuery', value: 'true' }
    ] }
  }, { environments: [] }, { awsSigV4Timestamp: '2024-01-02T03:04:05Z' });
  const query = new URL(`http://local${seen.url}`).searchParams;
  assert.equal(sent.result.code, 200);
  assert.equal(seen.authorization, undefined);
  assert.equal(seen.date, undefined);
  assert.equal(query.get('existing'), 'one');
  assert.equal(query.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(query.get('X-Amz-Date'), '20240102T030405Z');
  assert.equal(query.get('X-Amz-Credential'), 'AKIDEXAMPLE/20240102/us-east-1/execute-api/aws4_request');
  assert.match(query.get('X-Amz-Signature'), /^[a-f0-9]{64}$/);
});

test('sendRequest signs an interpolated EdgeGrid POST and selected headers locally', async (t) => {
  let seen;
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen = { method: req.method, url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() };
      res.writeHead(200); res.end('ok');
    });
  });
  t.after(() => local.close());
  const body = 'EdgeGrid payload';
  const auth = { accessToken: 'access-1', clientToken: 'client-1', clientSecret: 'secret-1', headersToSign: 'content-type,x-request-id' };
  const requestUrl = `${local.origin}/signed?existing=one`;
  const { signEdgeGrid } = require('../backend/edgegrid.cjs');
  const expected = signEdgeGrid({
    url: requestUrl, method: 'POST', headers: { authorization: 'stale-auth', 'content-type': 'text/plain', 'x-request-id': 'request-7' }, body
  }, auth, { timestamp: '20261122T12:00:00+0000', nonce: 'nonce-7' });
  const sent = await sendRequest({
    url: requestUrl, method: 'POST', bodyMode: 'raw', body,
    headers: { authorization: 'stale-auth', 'content-type': 'text/plain', 'x-request-id': 'request-7' },
    auth: { type: 'edgegrid', values: [
      { key: 'accessToken', value: '{{edgeAccess}}' }, { key: 'clientToken', value: '{{edgeClient}}' },
      { key: 'clientSecret', value: '{{edgeSecret}}' }, { key: 'headersToSign', value: 'content-type,x-request-id' }
    ] }
  }, { environments: [{ id: 'edgegrid-env', values: [
    { key: 'edgeAccess', value: 'access-1' }, { key: 'edgeClient', value: 'client-1' }, { key: 'edgeSecret', value: 'secret-1' }
  ] }], activeEnvironmentId: 'edgegrid-env' }, { edgeGridTimestamp: '20261122T12:00:00+0000', edgeGridNonce: 'nonce-7' });
  assert.equal(sent.result.code, 200);
  assert.equal(seen.method, 'POST');
  assert.equal(seen.body, body);
  assert.equal(seen.authorization, expected.authorization);
  assert.equal(seen.authorization.includes('stale-auth'), false);
  assert.match(seen.authorization, /^EG1-HMAC-SHA256 client_token=client-1;access_token=access-1;timestamp=20261122T12:00:00\+0000;nonce=nonce-7;signature=[A-Za-z0-9+/]+=*$/);
});

test('sendRequest signs a Hawk request with deterministic payload hash and variable credentials', async (t) => {
  let seen;
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen = { authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() };
      res.writeHead(200); res.end('ok');
    });
  });
  t.after(() => local.close());
  const url = `${local.origin}/hawk?item=7`;
  const body = '{"message":"Hawk payload"}';
  const headers = { authorization: 'stale-auth', 'content-type': 'application/json; charset=utf-8', 'x-visible': 'yes' };
  const auth = { authId: 'client-id', authKey: 'client-key', algorithm: 'sha256', includePayloadHash: true, extraData: 'local test' };
  const { signHawk } = require('../backend/hawk.cjs');
  const expected = signHawk({ url, method: 'POST', headers, body }, auth, { timestamp: 1774785600, nonce: 'nonce-test' });
  const sent = await sendRequest({
    url, method: 'POST', bodyMode: 'raw', body, headers,
    auth: { type: 'hawk', values: [
      { key: 'authId', value: '{{hawkId}}' }, { key: 'authKey', value: '{{hawkKey}}' },
      { key: 'algorithm', value: 'sha256' }, { key: 'includePayloadHash', value: 'true' }, { key: 'extraData', value: 'local test' }
    ] }
  }, { environments: [{ id: 'hawk-env', values: [{ key: 'hawkId', value: 'client-id' }, { key: 'hawkKey', value: 'client-key' }] }], activeEnvironmentId: 'hawk-env' }, {
    hawkTimestamp: 1774785600, hawkNonce: 'nonce-test'
  });
  assert.equal(sent.result.code, 200);
  assert.equal(seen.body, body);
  assert.equal(seen.authorization, expected.authorization);
  assert.equal(seen.authorization.includes('stale-auth'), false);
  assert.match(seen.authorization, /^Hawk id="client-id", ts="1774785600", nonce="nonce-test", hash="[A-Za-z0-9+/]+=*", ext="local test", mac="[A-Za-z0-9+/]+=*"$/);
});

test('sendRequest signs OAuth 1 in Authorization or URL-encoded form parameters and removes stale auth', async (t) => {
  const seen = [];
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString(), contentType: req.headers['content-type'] || '' });
      res.writeHead(200); res.end('ok');
    });
  });
  t.after(() => local.close());
  const { signOAuth1 } = require('../backend/oauth1.cjs');
  const credentialValues = {
    consumerKey: 'consumer-id', consumerSecret: 'consumer-secret', token: 'access-token', tokenSecret: 'access-secret',
    signatureMethod: 'HMAC-SHA256', timestamp: '1774785600', nonce: 'request-nonce', version: '1.0'
  };
  const authHeaders = { authorization: 'stale auth', 'content-type': 'application/json' };
  const rawBody = '{"signed":true}';
  const rawUrl = `${local.origin}/header?existing=one`;
  const expectedHeader = signOAuth1({ url: rawUrl, method: 'POST', headers: authHeaders, body: rawBody, bodyMode: 'raw' }, {
    ...credentialValues, includeBodyHash: true, addParamsToHeader: true
  }, { timestamp: '1774785600', nonce: 'request-nonce' });
  const headerRequest = await sendRequest({
    url: rawUrl, method: 'POST', bodyMode: 'raw', body: rawBody, headers: authHeaders,
    auth: { type: 'oauth1', values: [
      ...Object.entries({ ...credentialValues, includeBodyHash: 'true', addParamsToHeader: 'true' }).map(([key, value]) => ({ key, value }))
    ] }
  }, { environments: [] }, { oauth1Timestamp: '1774785600', oauth1Nonce: 'request-nonce' });

  const formUrl = `${local.origin}/form?existing=two`;
  const formHeaders = { authorization: 'stale auth' };
  const formData = [{ key: 'grant', value: 'read' }, { key: 'empty', value: '', enabled: true }];
  const expectedForm = signOAuth1({ url: formUrl, method: 'POST', headers: formHeaders, bodyMode: 'urlencoded', bodyParams: formData }, {
    ...credentialValues, addParamsToHeader: false
  }, { timestamp: '1774785601', nonce: 'form-nonce' });
  const formRequest = await sendRequest({
    url: formUrl, method: 'POST', bodyMode: 'urlencoded', bodyData: formData, headers: formHeaders,
    auth: { type: 'oauth1', values: Object.entries(credentialValues).map(([key, value]) => ({ key, value })) }
  }, { environments: [] }, { oauth1Timestamp: '1774785601', oauth1Nonce: 'form-nonce' });

  assert.equal(headerRequest.result.code, 200);
  assert.equal(formRequest.result.code, 200);
  assert.equal(seen[0].url, '/header?existing=one');
  assert.equal(seen[0].authorization, expectedHeader.authorization);
  assert.equal(seen[0].authorization.includes('stale'), false);
  assert.equal(seen[0].body, rawBody);
  assert.equal(new URLSearchParams(seen[1].body).get('grant'), 'read');
  assert.equal(new URLSearchParams(seen[1].body).get('oauth_signature'), expectedForm.authParameters.find((item) => item.key === 'oauth_signature').value);
  assert.equal(seen[1].authorization, undefined);
  assert.equal(new URL(`http://local${seen[1].url}`).searchParams.get('existing'), 'two');
  assert.match(seen[1].contentType, /application\/x-www-form-urlencoded/i);
});

test('OAuth client credentials exchanges at the configured token URL and uses the returned bearer token', async (t) => {
  const tokenRequests = [];
  const tokenServer = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      tokenRequests.push({ authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ access_token: 'local-access-token', token_type: 'Bearer', expires_in: 3600 }));
    });
  });
  const apiRequests = [];
  const apiServer = await startHttpServer((req, res) => {
    apiRequests.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => Promise.all([tokenServer.close(), apiServer.close()]));
  const state = { environments: [{ id: 'env', values: [{ key: 'aud', value: 'inventory-api' }] }], activeEnvironmentId: 'env' };
  const values = [
    { key: 'tokenUrl', value: `${tokenServer.origin}/oauth/token` },
    { key: 'clientId', value: 'client:one' }, { key: 'clientSecret', value: 'secret/value' },
    { key: 'scope', value: 'read write' }, { key: 'audience', value: '{{aud}}' }, { key: 'clientAuth', value: 'basic' }
  ];
  const result = await sendRequest({ url: `${apiServer.origin}/items`, auth: { type: 'oauth2', values } }, state);
  assert.equal(result.result.code, 200);
  assert.equal(apiRequests[0], 'Bearer local-access-token');
  assert.equal(tokenRequests[0].authorization, `Basic ${Buffer.from('client%3Aone:secret%2Fvalue').toString('base64')}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(tokenRequests[0].body)), { grant_type: 'client_credentials', scope: 'read write', audience: 'inventory-api' });

  values.find((entry) => entry.key === 'clientAuth').value = 'body';
  await sendRequest({ url: `${apiServer.origin}/body-auth`, auth: { type: 'oauth2', values } }, state);
  assert.equal(tokenRequests[1].authorization, undefined);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(tokenRequests[1].body)), {
    grant_type: 'client_credentials', scope: 'read write', audience: 'inventory-api', client_id: 'client:one', client_secret: 'secret/value'
  });
  assert.equal(apiRequests[1], 'Bearer local-access-token');
});

test('OAuth client credentials token cache coalesces exchanges, expires early, bounds entries, and clears safely', async () => {
  let now = 1000;
  let loads = 0;
  const cache = new OAuthClientCredentialsTokenCache({ now: () => now, maxEntries: 1 });
  const load = async () => { loads++; await Promise.resolve(); return { accessToken: `token-${loads}`, expiresIn: 10 }; };
  const [parallelA, parallelB] = await Promise.all([cache.getOrCreate('collection-a', load), cache.getOrCreate('collection-a', load)]);
  assert.deepEqual([parallelA, parallelB], ['token-1', 'token-1']);
  assert.equal(loads, 1);
  now += 9500;
  assert.equal(await cache.getOrCreate('collection-a', load), 'token-2');
  assert.equal(await cache.getOrCreate('collection-b', load), 'token-3');
  assert.equal(await cache.getOrCreate('collection-a', load), 'token-4');
  assert.equal(loads, 4);

  cache.clear();
  assert.equal(await cache.getOrCreate('collection-a', load), 'token-5');
  assert.equal(await cache.getOrCreate('no-expiry', async () => { loads++; return { accessToken: 'uncached', expiresIn: 0 }; }), 'uncached');
  assert.equal(await cache.getOrCreate('no-expiry', async () => { loads++; return { accessToken: 'uncached-again', expiresIn: null }; }), 'uncached-again');
  await assert.rejects(cache.getOrCreate('failed', async () => { throw new Error('token endpoint failed'); }), /token endpoint failed/);
  assert.equal(await cache.getOrCreate('failed', async () => ({ accessToken: 'recovered', expiresIn: 60 })), 'recovered');
  await assert.rejects(cache.getOrCreate('', load), /key and loader are required/);
  await assert.rejects(cache.getOrCreate('invalid-token', async () => ({ accessToken: '', expiresIn: 60 })), /no access token/);
  assert.throws(() => new OAuthClientCredentialsTokenCache({ now: 7 }), /clock must be a function/);
  assert.throws(() => new OAuthClientCredentialsTokenCache({ maxEntries: 0 }), /size must be an integer/);
});

test('sendRequest reuses OAuth client credentials token only for matching collection credentials', async (t) => {
  let tokenRequests = 0;
  const tokenServer = await startHttpServer(async (_req, res) => {
    tokenRequests++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `cached-access-${tokenRequests}`, token_type: 'Bearer', expires_in: 3600 }));
  });
  const apiTokens = [];
  const apiServer = await startHttpServer((req, res) => {
    apiTokens.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  t.after(() => Promise.all([tokenServer.close(), apiServer.close()]));
  const state = { environments: [] };
  const tokenCache = new OAuthClientCredentialsTokenCache();
  const auth = { type: 'oauth2', values: [
    { key: 'tokenUrl', value: `${tokenServer.origin}/token` }, { key: 'clientId', value: 'shared-client' },
    { key: 'clientSecret', value: 'shared-secret' }, { key: 'scope', value: 'inventory.read' }
  ] };
  const send = (path, collectionId = 'collection-a') => sendRequest({
    collectionId, url: `${apiServer.origin}/${path}`, auth
  }, state, { oauthClientCredentialsCache: tokenCache });
  const [first, second] = await Promise.all([send('first'), send('second')]);
  assert.equal(first.result.code, 200); assert.equal(second.result.code, 200);
  assert.deepEqual(apiTokens, ['Bearer cached-access-1', 'Bearer cached-access-1']);
  assert.equal(tokenRequests, 1);
  await send('other-collection', 'collection-b');
  assert.equal(tokenRequests, 2);
  assert.equal(apiTokens[2], 'Bearer cached-access-2');
});

test('OAuth errors stay concise and invalid token URLs or token payloads are rejected', async (t) => {
  const badToken = await startHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"token_type":"Bearer"}'); });
  const denied = await startHttpServer((_req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"invalid_client","error_description":"private detail"}'); });
  t.after(() => Promise.all([badToken.close(), denied.close()]));
  const state = { environments: [] };
  const auth = (tokenUrl) => ({ type: 'oauth2', values: [
    { key: 'tokenUrl', value: tokenUrl }, { key: 'clientId', value: 'client' }, { key: 'clientSecret', value: 'secret' }
  ] });
  await assert.rejects(sendRequest({ url: 'http://127.0.0.1:1/', auth: auth('file:///tmp/token') }, state), /HTTP or HTTPS/);
  await assert.rejects(sendRequest({ url: 'http://127.0.0.1:1/', auth: auth(badToken.origin) }, state), /did not return an access_token/);
  await assert.rejects(sendRequest({ url: 'http://127.0.0.1:1/', auth: auth(denied.origin) }, state), (error) => {
    assert.match(error.message, /HTTP 401/); assert.doesNotMatch(error.message, /private detail|secret/); return true;
  });
});

test('OAuth Authorization Code credentials send the saved bearer token and enforce expiration', async (t) => {
  let authorization;
  const apiServer = await startHttpServer((req, res) => {
    authorization = req.headers.authorization;
    res.writeHead(200); res.end('ok');
  });
  t.after(() => apiServer.close());
  const auth = { type: 'oauth2code', values: [
    { key: 'accessToken', value: 'pkce-token' }, { key: 'tokenType', value: 'Bearer' }, { key: 'expiresAt', value: String(Date.now() + 60000) }
  ] };
  const sent = await sendRequest({ url: apiServer.origin, headers: { Authorization: 'stale' }, auth }, { environments: [] });
  assert.equal(sent.result.code, 200);
  assert.equal(authorization, 'Bearer pkce-token');
  auth.values.find((item) => item.key === 'expiresAt').value = String(Date.now() - 1000);
  await assert.rejects(sendRequest({ url: apiServer.origin, auth }, { environments: [] }), /token expired/);
  await assert.rejects(sendRequest({ url: apiServer.origin, auth: { type: 'oauth2code', values: [] } }, { environments: [] }), /Complete OAuth/);
});

test('sendRequest performs mutual TLS with encrypted client material and rejects redirects', async (t) => {
  const fixture = createTlsFixture(t);
  const ca = fixture('ca.pem');
  const server = https.createServer({
    key: fixture('server-key.pem'), cert: fixture('server.pem'), ca, requestCert: true, rejectUnauthorized: true
  }, (req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end(req.socket.authorized ? 'client authenticated' : 'missing client certificate');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `https://127.0.0.1:${server.address().port}`;
  const auth = { type: 'mtls', values: [
    { key: 'clientCertificate', value: fixture('client.pem') },
    { key: 'clientPrivateKey', value: fixture('client-key.pem') },
    { key: 'certificateAuthority', value: ca }
  ] };
  const state = { environments: [] };
  const result = await sendRequest({ url, auth }, state);
  assert.equal(result.result.code, 200);
  assert.equal(result.result.body, 'client authenticated');
  await assert.rejects(sendRequest({ url, auth: { type: 'none' } }, state));
  await assert.rejects(sendRequest({ url: `${url}/redirect`, auth }, state), /redirect|fetch/i);
  await assert.rejects(sendRequest({ url, auth: { type: 'mtls', values: [{ key: 'clientCertificate', value: 'certificate' }] } }, state), /both a client certificate and a private key/);
  await assert.rejects(sendRequest({ url: url.replace('https:', 'http:'), auth }, state), /only be used with HTTPS/);
});
