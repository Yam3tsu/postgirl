const assert = require('node:assert/strict');
const test = require('node:test');
const { createCookieJar, requestCookieHeader } = require('../backend/cookie-jar.cjs');
const { runTests, sendRequest } = require('../backend/request.cjs');
const { startHttpServer } = require('./helpers.cjs');

test('pm.test and pm.expect report passing and failing assertions', () => {
  const response = { code: 201, status: 'Created', responseTime: 4, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
  const results = runTests("pm.test('status', () => pm.expect(pm.response.code).to.eql(201)); pm.test('json', () => pm.expect(pm.response.json().ok).to.be.true); pm.test('failure', () => pm.expect(pm.response.code).to.eql(200));", response, {});
  assert.deepEqual(results.map((item) => [item.name, item.passed]), [['status', true], ['json', true], ['failure', false]]);
  assert.ok(results[2].error);
  const invalid = runTests('throw new Error("broken script")', response, {});
  assert.equal(invalid[0].name, 'Script');
  assert.equal(invalid[0].passed, false);
});

test('pm.test waits for the done callback and turns asynchronous assertion errors into failures', async () => {
  const response = { code: 200, status: 'OK', responseTime: 2, headers: {}, body: '{}' };
  const results = await runTests(`
    pm.test('async success', function (done) { Promise.resolve().then(() => done()); });
    pm.test('async failure', function (done) { Promise.resolve().then(() => done(new Error('async assertion'))); });
    pm.test('double completion', function (done) { done(); done(new Error('ignored second call')); });
  `, response, {});
  assert.deepEqual(results.map(({ name, passed }) => [name, passed]), [
    ['async success', true], ['async failure', false], ['double completion', true]
  ]);
  assert.match(results[1].error, /async assertion/);
});

test('pm.request exposes the current request model and pre-request script scopes remain readable', async (t) => {
  const local = await startHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  t.after(() => local.close());
  const sent = await sendRequest({
    method: 'POST', url: `${local.origin}/resource`, headers: { 'X-Model': 'header-value' }, body: 'body-value',
    preRequest: "pm.environment.set('requestModel', [pm.request.method, pm.request.url.toString(), pm.request.headers.get('x-model'), pm.request.body.raw].join('|'));"
  }, { environments: [] });
  assert.equal(sent.values.requestModel, `POST|${local.origin}/resource|header-value|body-value`);
});

test('pm.sendRequest supports nested callback requests in pre-request and async tests, including HTTP error responses', async (t) => {
  const received = [];
  const local = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, header: req.headers['x-nested'], body: Buffer.concat(chunks).toString() });
      if (req.url === '/failure') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"failure":true}'); return; }
      if (req.url === '/nested') { res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"nested":"ready"}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"done":true}');
    });
  });
  t.after(() => local.close());
  const sent = await sendRequest({
    url: `${local.origin}/main?state={{nestedState}}`, method: 'GET',
    preRequest: `pm.sendRequest({ url: '${local.origin}/nested', method: 'POST', header: [{ key: 'X-Nested', value: 'yes' }], body: { mode: 'raw', raw: 'payload' } }, function (error, response) { if (error) throw error; pm.environment.set('nestedState', response.json().nested); });`,
    tests: `pm.test('HTTP 500 remains a response', function (done) {
      pm.sendRequest('${local.origin}/failure', function (error, response) {
        if (error) return done(error);
        try { pm.expect(response.code).to.eql(500); pm.expect(response.json().failure).to.be.true; done(); }
        catch (assertion) { done(assertion); }
      });
    });`
  }, { environments: [] });
  assert.equal(sent.result.code, 200);
  assert.match(received.find((item) => item.url.startsWith('/main')).url, /state=ready/);
  assert.deepEqual(received.find((item) => item.url === '/nested'), { url: '/nested', method: 'POST', header: 'yes', body: 'payload' });
  assert.deepEqual(sent.result.tests.map((item) => [item.name, item.passed]), [['HTTP 500 remains a response', true]]);
});

test('pm.sendRequest supports an awaited Promise response and routes transport errors to callbacks', async (t) => {
  const local = await startHttpServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(req.url); });
  t.after(() => local.close());
  const success = await sendRequest({
    url: `${local.origin}/main`,
    tests: `void (async () => {
      const response = await pm.sendRequest({ url: '${local.origin}/promise', method: 'GET' });
      pm.test('promise response', () => pm.expect(response.text()).to.eql('/promise'));
    })();`
  }, { environments: [] });
  assert.deepEqual(success.result.tests.map((item) => [item.name, item.passed]), [['promise response', true]]);

  const transport = await sendRequest({
    url: `${local.origin}/main`,
    tests: `pm.test('transport error callback', function (done) {
      pm.sendRequest('http://127.0.0.1:1/unavailable', function (error, response) {
        try { pm.expect(Boolean(error)).to.be.true; pm.expect(response).to.eql(undefined); done(); }
        catch (assertion) { done(assertion); }
      });
    });`
  }, { environments: [] });
  assert.deepEqual(transport.result.tests.map((item) => [item.name, item.passed]), [['transport error callback', true]]);
});

test('pm.sendRequest normalizes nested query, form, GraphQL and supported auth models', async (t) => {
  const received = [];
  const local = await startHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const record = {
        url: req.url,
        method: req.method,
        authorization: req.headers.authorization,
        apiKey: req.headers['x-api-key'],
        contentType: req.headers['content-type'] || '',
        body: Buffer.concat(chunks).toString()
      };
      received.push(record);
      if (req.url === '/nested-digest' && !req.headers.authorization) {
        res.writeHead(401, { 'www-authenticate': 'Digest realm="nested", nonce="nested-nonce", qop="auth"' });
        res.end('challenge'); return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-nested-response': 'present' });
      res.end(JSON.stringify(record));
    });
  });
  t.after(() => local.close());

  const sent = await sendRequest({
    url: `${local.origin}/main`,
    tests: `pm.test('nested request models', function (done) {
      Promise.all([
        pm.sendRequest({
          method: 'GET',
          url: { raw: '${local.origin}/query?stale=remove', query: [
            { key: 'q', value: 'hello world' }, { key: 'disabled', value: 'ignored', disabled: true }
          ] },
          header: [{ key: 'X-Nested', value: 'query' }, { key: 'X-Off', value: 'ignored', disabled: true }],
          auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Api-Key' }, { key: 'value', value: 'query-token' }, { key: 'in', value: 'query' }] }
        }),
        pm.sendRequest({
          method: 'GET', url: '${local.origin}/apikey-header',
          auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Api-Key' }, { key: 'value', value: 'header-token' }, { key: 'in', value: 'header' }] }
        }),
        pm.sendRequest({
          method: 'POST', url: '${local.origin}/urlencoded',
          body: { mode: 'urlencoded', urlencoded: [{ key: 'message', value: 'hello world' }] },
          auth: { type: 'basic', basic: [{ key: 'username', value: 'local-user' }, { key: 'password', value: 'local-pass' }] }
        }),
        pm.sendRequest({
          method: 'POST', url: '${local.origin}/form',
          body: { mode: 'formdata', formdata: [{ key: 'field', value: 'form value', type: 'text' }] },
          auth: { type: 'bearer', bearer: [{ key: 'token', value: 'local-bearer' }] }
        }),
        pm.sendRequest({
          method: 'POST', url: '${local.origin}/graphql',
          body: { mode: 'graphql', graphql: { query: 'query Local { ok }', variables: '{"id":7}' } }
        }),
        pm.sendRequest({
          method: 'POST', url: '${local.origin}/aws-signed', body: { mode: 'raw', raw: 'nested bytes' },
          auth: { type: 'awsv4', awsv4: [
            { key: 'accessKey', value: 'AKIDEXAMPLE' },
            { key: 'secretKey', value: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
            { key: 'region', value: 'us-east-1' }, { key: 'service', value: 'execute-api' }
          ] }
        }),
        pm.sendRequest({
          method: 'POST', url: '${local.origin}/edgegrid-signed', body: { mode: 'raw', raw: 'nested EdgeGrid bytes' },
          auth: { type: 'edgegrid', edgegrid: [
            { key: 'accessToken', value: 'nested-access' }, { key: 'clientToken', value: 'nested-client' },
            { key: 'clientSecret', value: 'nested-secret' }
          ] }
        }),
        pm.sendRequest({
          method: 'GET', url: '${local.origin}/oauth1-signed?existing=one',
          auth: { type: 'oauth1', oauth1: [
            { key: 'consumerKey', value: 'nested-consumer' }, { key: 'consumerSecret', value: 'nested-consumer-secret' },
            { key: 'signatureMethod', value: 'HMAC-SHA1' }, { key: 'timestamp', value: '1774785602' },
            { key: 'nonce', value: 'nested-oauth-nonce' }
          ] }
        }),
        pm.sendRequest({ method: 'GET', url: '${local.origin}/nested-digest', auth: { type: 'digest', digest: [
          { key: 'username', value: 'nested-user' }, { key: 'password', value: 'nested-pass' }
        ] } }),
        pm.sendRequest({ method: 'GET', url: '${local.origin}/nested-jwt', auth: { type: 'jwt', jwt: [
          { key: 'algorithm', value: 'HS256' }, { key: 'secret', value: 'nested-jwt-secret' },
          { key: 'payload', value: { sub: 'nested-user' } }
        ] } })
      ]).then(function (responses) {
        try {
          pm.expect(responses.map(function (response) { return response.code; })).to.eql([200, 200, 200, 200, 200, 200, 200, 200, 200, 200]);
          pm.expect(responses[0].headers.get('x-nested-response')).to.eql('present');
          pm.expect(responses[0].json().url).to.include('q=hello+world');
          pm.expect(responses[0].json().url).to.include('X-Api-Key=query-token');
          pm.expect(responses[1].json().apiKey).to.eql('header-token');
          pm.expect(responses[2].json().body).to.eql('message=hello+world');
          pm.expect(responses[3].json().body).to.include('form value');
          pm.expect(responses[3].json().authorization).to.eql('Bearer local-bearer');
          pm.expect(responses[4].json().body).to.eql(JSON.stringify({ query: 'query Local { ok }', variables: { id: 7 } }));
          pm.expect(responses[4].text()).to.eql(responses[4].body);
          pm.expect(responses[4].reason()).to.eql('OK');
          pm.expect(responses[4].details().code).to.eql(200);
          pm.expect(responses[5].json().authorization).to.include('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE');
          pm.expect(responses[6].json().authorization).to.include('EG1-HMAC-SHA256 client_token=nested-client;access_token=nested-access;');
          pm.expect(responses[7].json().url).to.include('oauth_consumer_key=nested-consumer');
          pm.expect(responses[8].json().authorization).to.include('Digest username="nested-user"');
          pm.expect(responses[9].json().authorization).to.include('Bearer ');
          done();
        } catch (error) { done(error); }
      }, done);
    });`
  }, { environments: [] });

  assert.equal(sent.result.tests[0].passed, true, JSON.stringify({ tests: sent.result.tests, received }));
  const query = received.find(({ url }) => url.startsWith('/query'));
  assert.match(query.url, /q=hello\+world/);
  assert.doesNotMatch(query.url, /stale|disabled/);
  assert.equal(query.apiKey, undefined);
  assert.equal(query.authorization, undefined);
  assert.equal(received.find(({ url }) => url.startsWith('/apikey-header')).apiKey, 'header-token');
  const urlencoded = received.find(({ url }) => url.startsWith('/urlencoded'));
  assert.match(urlencoded.contentType, /application\/x-www-form-urlencoded/i);
  assert.equal(urlencoded.authorization, `Basic ${Buffer.from('local-user:local-pass').toString('base64')}`);
  const form = received.find(({ url }) => url.startsWith('/form'));
  assert.match(form.contentType, /multipart\/form-data; boundary=/i);
  const graphql = received.find(({ url }) => url.startsWith('/graphql'));
  assert.match(graphql.contentType, /application\/json/i);
  assert.equal(graphql.authorization, undefined);
  const aws = received.find(({ url }) => url.startsWith('/aws-signed'));
  assert.match(aws.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  assert.equal(aws.body, 'nested bytes');
  const edgegrid = received.find(({ url }) => url.startsWith('/edgegrid-signed'));
  assert.match(edgegrid.authorization, /^EG1-HMAC-SHA256 client_token=nested-client;access_token=nested-access;/);
  assert.equal(edgegrid.body, 'nested EdgeGrid bytes');
  const oauth1 = received.find(({ url }) => url.startsWith('/oauth1-signed'));
  assert.equal(oauth1.authorization, undefined);
  assert.match(oauth1.url, /existing=one/);
  assert.match(oauth1.url, /oauth_nonce=nested-oauth-nonce/);
  assert.match(oauth1.url, /oauth_signature=[^&]+/);
  const digest = received.find(({ authorization }) => authorization?.startsWith('Digest '));
  assert.match(digest.authorization, /nonce="nested-nonce"/);
  assert.match(received.find(({ url }) => url.startsWith('/nested-jwt')).authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
});

test('pm.sendRequest reports malformed nested request models through Promises and callbacks', async (t) => {
  const local = await startHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  t.after(() => local.close());
  const sent = await sendRequest({
    url: `${local.origin}/main`,
    tests: `pm.test('nested request validation', function (done) {
      Promise.all([
        pm.sendRequest(null).then(function () { throw new Error('expected invalid request rejection'); }, function (error) {
          pm.expect(error.message).to.include('URL string or a Request object');
        }),
        new Promise(function (resolve, reject) {
          pm.sendRequest({ url: '${local.origin}/bad-graphql', body: { mode: 'graphql', graphql: { variables: '{' } } }, function (error) {
            try { pm.expect(error.message).to.include('valid JSON'); resolve(); } catch (assertion) { reject(assertion); }
          });
        })
      ]).then(function () { done(); }, done);
    });`
  }, { environments: [] });
  assert.deepEqual(sent.result.tests.map(({ name, passed }) => [name, passed]), [['nested request validation', true]]);
});

test('pm.cookies exposes response cookies and async jar writes share the request Cookie Jar', async (t) => {
  const received = [];
  const local = await startHttpServer((req, res) => {
    received.push({ url: req.url, cookie: req.headers.cookie || '' });
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['session=response; Path=/', 'theme=dark; Path=/'] });
    res.end('{"ok":true}');
  });
  t.after(() => local.close());
  const jar = createCookieJar();
  const sent = await sendRequest({
    url: `${local.origin}/start`,
    preRequest: `void (async () => { await pm.cookies.jar().set('${local.origin}/', { key: 'scriptCookie', value: 'shared' }); })();`,
    tests: `
      pm.test('response cookie list', () => {
        pm.expect(pm.cookies.get('session')).to.eql('response');
        pm.expect(pm.cookies.has('theme')).to.be.true;
        pm.expect(pm.cookies.toObject().theme).to.eql('dark');
        pm.expect(pm.response.cookies.all().length).to.eql(2);
      });
      pm.test('jar callback sees pre-request mutation', function (done) {
        pm.cookies.jar().get('${local.origin}/', 'scriptCookie', function (error, value) {
          if (error) return done(error);
          try { pm.expect(value).to.eql('shared'); done(); } catch (assertion) { done(assertion); }
        });
      });
    `
  }, { environments: [] }, { cookieJar: jar });
  assert.equal(received[0].cookie, 'scriptCookie=shared');
  assert.deepEqual(sent.result.tests.map((item) => [item.name, item.passed]), [
    ['response cookie list', true], ['jar callback sees pre-request mutation', true]
  ]);
  assert.equal(requestCookieHeader(jar, `${local.origin}/`), 'scriptCookie=shared; session=response; theme=dark');
});
