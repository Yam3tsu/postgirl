const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { OAuthAuthorizationManager } = require('../backend/oauth.cjs');

async function callback(started, parameters) {
  const target = new URL(started.redirectUri);
  for (const [key, value] of Object.entries(parameters)) target.searchParams.set(key, value);
  return fetch(target);
}

test('OAuth Authorization Code uses a loopback callback and exchanges a PKCE S256 verifier with Basic client auth', async (t) => {
  let tokenRequest;
  const manager = new OAuthAuthorizationManager({ fetchImpl: async (url, options) => {
    tokenRequest = { url: String(url), options, form: new URLSearchParams(options.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'local-access-token', refresh_token: 'local-refresh-token', token_type: 'Bearer', expires_in: 90 }) };
  } });
  t.after(() => manager.close());
  const started = await manager.start({ authorizeUrl: 'https://identity.example/authorize?prompt=login', tokenUrl: 'https://identity.example/token', clientId: 'client id', clientSecret: 'client-secret', scope: 'read write' });
  const authorize = new URL(started.authorizeUrl);
  assert.equal(authorize.searchParams.get('prompt'), 'login');
  assert.equal(authorize.searchParams.get('response_type'), 'code');
  assert.equal(authorize.searchParams.get('client_id'), 'client id');
  assert.equal(authorize.searchParams.get('redirect_uri'), started.redirectUri);
  assert.equal(authorize.searchParams.get('scope'), 'read write');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const received = await callback(started, { code: 'authorization-code', state: authorize.searchParams.get('state') });
  assert.equal(received.status, 200);
  assert.match(await received.text(), /Authorization complete/);
  const result = manager.status(started.id);
  assert.equal(result.status, 'complete');
  assert.equal(result.result.accessToken, 'local-access-token');
  assert.equal(result.result.refreshToken, 'local-refresh-token');
  assert.equal(result.result.tokenType, 'Bearer');
  assert.ok(result.result.expiresAt > Date.now());
  const verifier = tokenRequest.form.get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), authorize.searchParams.get('code_challenge'));
  assert.equal(tokenRequest.form.get('grant_type'), 'authorization_code');
  assert.equal(tokenRequest.form.get('code'), 'authorization-code');
  assert.equal(tokenRequest.form.get('redirect_uri'), started.redirectUri);
  assert.equal(tokenRequest.form.get('client_id'), 'client id');
  assert.equal(tokenRequest.options.headers.authorization, `Basic ${Buffer.from('client%20id:client-secret').toString('base64')}`);
  assert.equal(tokenRequest.options.redirect, 'error');
});

test('OAuth refresh exchanges a refresh token and keeps it when the provider does not rotate it', async () => {
  let request;
  const manager = new OAuthAuthorizationManager({ fetchImpl: async (url, options) => {
    request = { url: String(url), options, form: new URLSearchParams(options.body) };
    return { ok: true, status: 200, text: async () => '{"access_token":"renewed-access","expires_in":120}' };
  } });
  const result = await manager.refresh({ tokenUrl: 'https://identity.example/token', clientId: 'client', clientSecret: 'secret', scope: 'read', clientAuth: 'basic' }, 'current-refresh');
  assert.equal(request.url, 'https://identity.example/token');
  assert.equal(request.form.get('grant_type'), 'refresh_token');
  assert.equal(request.form.get('refresh_token'), 'current-refresh');
  assert.equal(request.form.get('client_id'), 'client');
  assert.equal(request.form.get('scope'), 'read');
  assert.equal(request.options.headers.authorization, `Basic ${Buffer.from('client:secret').toString('base64')}`);
  assert.equal(request.options.redirect, 'error');
  assert.equal(result.accessToken, 'renewed-access');
  assert.equal(result.refreshToken, 'current-refresh');
  assert.ok(result.expiresAt > Date.now());
  await manager.close();
});

test('OAuth refresh supports body credentials and provider token rotation, and rejects missing configuration', async () => {
  let posted;
  const manager = new OAuthAuthorizationManager({ fetchImpl: async (_url, options) => {
    posted = { headers: options.headers, form: new URLSearchParams(options.body) };
    return { ok: true, status: 200, text: async () => '{"access_token":"new-access","refresh_token":"rotated-refresh"}' };
  } });
  await assert.rejects(manager.refresh({ tokenUrl: 'https://identity.example/token', clientId: 'client' }, ''), /refresh token is required/);
  await assert.rejects(manager.refresh({ tokenUrl: 'file:///token', clientId: 'client' }, 'refresh'), /HTTP or HTTPS/);
  await assert.rejects(manager.refresh({ tokenUrl: 'https://identity.example/token' }, 'refresh'), /client ID is required/);
  const result = await manager.refresh({ tokenUrl: 'https://identity.example/token', clientId: 'client', clientSecret: 'secret', clientAuth: 'body' }, 'old-refresh');
  assert.equal(posted.form.get('grant_type'), 'refresh_token');
  assert.equal(posted.form.get('refresh_token'), 'old-refresh');
  assert.equal(posted.form.get('client_secret'), 'secret');
  assert.equal(posted.headers.authorization, undefined);
  assert.equal(result.refreshToken, 'rotated-refresh');
  await manager.close();
});

test('OAuth PKCE supports public clients and credentials in the token request body', async (t) => {
  let posted;
  const manager = new OAuthAuthorizationManager({ fetchImpl: async (_url, options) => {
    posted = new URLSearchParams(options.body);
    return { ok: true, status: 200, text: async () => '{"access_token":"body-token"}' };
  } });
  t.after(() => manager.close());
  const started = await manager.start({ authorizeUrl: 'http://127.0.0.1:1/authorize', tokenUrl: 'https://token.example/token', clientId: 'public-client', clientAuth: 'body' });
  const result = await callback(started, { code: 'code', state: new URL(started.authorizeUrl).searchParams.get('state') });
  assert.equal(result.status, 200);
  assert.equal(posted.get('client_id'), 'public-client');
  assert.equal(posted.has('client_secret'), false);
  assert.equal(posted.get('code_verifier').length, 43);
  assert.equal(manager.status(started.id).result.accessToken, 'body-token');
});

test('OAuth callback rejects wrong state and missing code, and reports provider denial', async (t) => {
  const manager = new OAuthAuthorizationManager({ fetchImpl: async () => assert.fail('token endpoint must not be called') });
  t.after(() => manager.close());
  const started = await manager.start({ authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'https://auth.example/token', clientId: 'client' });
  const state = new URL(started.authorizeUrl).searchParams.get('state');
  assert.equal((await callback(started, { code: 'bad', state: 'wrong' })).status, 400);
  assert.equal(manager.status(started.id).status, 'waiting');
  assert.equal((await callback(started, { state })).status, 400);
  assert.equal(manager.status(started.id).status, 'waiting');
  const denied = await callback(started, { state, error: 'access_denied', error_description: 'User cancelled' });
  assert.equal(denied.status, 400);
  assert.equal(manager.status(started.id).status, 'error');
  assert.match(manager.status(started.id).error, /User cancelled/);
});

test('OAuth code exchange fails closed on HTTP errors, invalid tokens, network errors, and timeouts', async () => {
  const cases = [
    [async () => ({ ok: false, status: 401 }), /HTTP 401/],
    [async () => ({ ok: true, status: 200, text: async () => 'not-json' }), /invalid JSON/],
    [async () => ({ ok: true, status: 200, text: async () => '{"token_type":"Bearer"}' }), /access_token/],
    [async () => { throw new Error('network details'); }, /could not be reached/],
    [async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }, /timed out/]
  ];
  for (const [fetchImpl, expected] of cases) {
    const manager = new OAuthAuthorizationManager({ fetchImpl, tokenTimeoutMs: 100, sessionTimeoutMs: 2000 });
    const started = await manager.start({ authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'https://token.example/token', clientId: 'client' });
    const response = await callback(started, { code: 'code', state: new URL(started.authorizeUrl).searchParams.get('state') });
    assert.equal(response.status, 502);
    assert.match(manager.status(started.id).error, expected);
    await manager.close();
  }
});

test('OAuth validates endpoints and authorization session expiry', async (t) => {
  const manager = new OAuthAuthorizationManager({ sessionTimeoutMs: 250 });
  t.after(() => manager.close());
  await assert.rejects(manager.start({ authorizeUrl: 'file:///tmp/auth', tokenUrl: 'https://token.example', clientId: 'client' }), /HTTP or HTTPS/);
  await assert.rejects(manager.start({ authorizeUrl: 'https://user:pass@auth.example', tokenUrl: 'https://token.example', clientId: 'client' }), /must not contain credentials/);
  await assert.rejects(manager.start({ authorizeUrl: 'https://auth.example', tokenUrl: 'https://token.example', clientId: '' }), /client ID is required/);
  const started = await manager.start({ authorizeUrl: 'https://auth.example', tokenUrl: 'https://token.example', clientId: 'client' });
  await new Promise((resolve) => setTimeout(resolve, 280));
  assert.equal(manager.status(started.id).status, 'error');
  assert.match(manager.status(started.id).error, /timed out/);
  assert.equal(manager.status('missing'), null);
});
