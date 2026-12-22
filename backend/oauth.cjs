const http = require('node:http');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { id } = require('./store.cjs');

function secureEndpoint(value, label) {
  let endpoint;
  try { endpoint = new URL(String(value || '')); } catch { throw new Error(`${label} must be a valid HTTP or HTTPS URL.`); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error(`${label} must use HTTP or HTTPS and must not contain credentials.`);
  }
  return endpoint;
}

function equalState(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(text);
}

class OAuthAuthorizationManager {
  constructor({ fetchImpl = globalThis.fetch, tokenTimeoutMs = 30000, sessionTimeoutMs = 300000 } = {}) {
    this.fetch = fetchImpl;
    this.tokenTimeoutMs = tokenTimeoutMs;
    this.sessionTimeoutMs = sessionTimeoutMs;
    this.sessions = new Map();
  }

  async start(config) {
    if (!config || typeof config !== 'object') throw new Error('OAuth authorization settings are required.');
    const authorizationEndpoint = secureEndpoint(config.authorizeUrl, 'Authorization URL');
    const tokenEndpoint = secureEndpoint(config.tokenUrl, 'Token URL');
    const clientId = String(config.clientId || '').trim();
    if (!clientId) throw new Error('OAuth client ID is required.');
    const authMethod = config.clientAuth === 'body' ? 'body' : 'basic';
    const sessionId = id();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const session = {
      id: sessionId, state, verifier, status: 'starting', config: {
        authorizeUrl: authorizationEndpoint.toString(), tokenUrl: tokenEndpoint.toString(), clientId,
        clientSecret: String(config.clientSecret || ''), scope: String(config.scope || ''), clientAuth: authMethod
      }, redirectUri: '', server: null, timer: null, result: null, error: ''
    };
    const callback = http.createServer((req, res) => {
      void this.handleCallback(session, req, res);
    });
    session.server = callback;
    this.sessions.set(sessionId, session);
    try {
      await new Promise((resolve, reject) => {
        callback.once('error', reject);
        callback.listen(0, '127.0.0.1', resolve);
      });
      session.redirectUri = `http://127.0.0.1:${callback.address().port}/oauth/callback`;
      session.status = 'waiting';
      const url = new URL(session.config.authorizeUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', session.redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      if (session.config.scope) url.searchParams.set('scope', session.config.scope);
      session.timer = setTimeout(() => this.expire(session), this.sessionTimeoutMs);
      session.timer.unref?.();
      return { id: session.id, authorizeUrl: url.toString(), redirectUri: session.redirectUri };
    } catch (error) {
      this.sessions.delete(sessionId);
      await this.closeServer(session);
      throw new Error(`Could not start the local OAuth callback: ${error.message}`, { cause: error });
    }
  }

  async handleCallback(session, req, res) {
    let callbackUrl;
    try { callbackUrl = new URL(req.url, session.redirectUri); }
    catch { return sendText(res, 400, 'Invalid OAuth callback URL.'); }
    if (req.method !== 'GET' || callbackUrl.pathname !== '/oauth/callback') return sendText(res, 404, 'Unknown OAuth callback route.');
    if (session.status !== 'waiting') return sendText(res, 410, 'This OAuth authorization is no longer active.');
    if (!equalState(callbackUrl.searchParams.get('state'), session.state)) return sendText(res, 400, 'OAuth state validation failed. Return to the application and try again.');
    const providerError = callbackUrl.searchParams.get('error');
    if (providerError) {
      const description = String(callbackUrl.searchParams.get('error_description') || providerError).slice(0, 240);
      session.status = 'error'; session.error = `Authorization was denied: ${description}`;
      sendText(res, 400, 'Authorization was denied. You may close this browser tab.');
      await this.closeServer(session);
      return;
    }
    const code = callbackUrl.searchParams.get('code');
    if (!code) return sendText(res, 400, 'OAuth callback did not include an authorization code.');
    session.status = 'exchanging';
    try {
      const result = await this.exchangeCode(session, code);
      session.result = result;
      session.status = 'complete';
      this.scheduleCleanup(session);
      sendText(res, 200, 'Authorization complete. You may close this browser tab and return to the application.');
    } catch (error) {
      session.error = error.message;
      session.status = 'error';
      this.scheduleCleanup(session);
      sendText(res, 502, 'The authorization code could not be exchanged. Return to the application for details.');
    } finally {
      await this.closeServer(session);
    }
  }

  async exchangeCode(session, code) {
    const { config, redirectUri, verifier } = session;
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: config.clientId, code_verifier: verifier
    });
    if (config.scope) body.set('scope', config.scope);
    return this.exchange(config, body);
  }

  async refresh(config, refreshToken) {
    if (!config || typeof config !== 'object') throw new Error('OAuth token settings are required.');
    const tokenEndpoint = secureEndpoint(config.tokenUrl, 'Token URL');
    const clientId = String(config.clientId || '').trim();
    if (!clientId) throw new Error('OAuth client ID is required.');
    if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('OAuth refresh token is required.');
    const normalized = {
      tokenUrl: tokenEndpoint.toString(), clientId, clientSecret: String(config.clientSecret || ''),
      clientAuth: config.clientAuth === 'body' ? 'body' : 'basic'
    };
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    if (config.scope) body.set('scope', String(config.scope));
    const result = await this.exchange(normalized, body);
    // Providers may rotate refresh tokens, or leave the original token valid.
    if (!result.refreshToken) result.refreshToken = refreshToken;
    return result;
  }

  async exchange(config, body) {
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (config.clientAuth === 'body') {
      if (config.clientSecret) body.set('client_secret', config.clientSecret);
    } else if (config.clientSecret) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString('base64')}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.tokenTimeoutMs);
    timer.unref?.();
    let response;
    try {
      response = await this.fetch(config.tokenUrl, { method: 'POST', headers, body, signal: controller.signal, redirect: 'error' });
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('OAuth token exchange timed out.', { cause: error });
      throw new Error('OAuth token endpoint could not be reached.', { cause: error });
    } finally { clearTimeout(timer); }
    if (!response.ok) throw new Error(`OAuth token endpoint returned HTTP ${response.status}.`);
    let token;
    try {
      const text = await response.text();
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('oversized');
      token = JSON.parse(text);
    } catch { throw new Error('OAuth token endpoint returned invalid JSON.'); }
    if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('OAuth token response did not contain an access_token.');
    const expiresIn = Number(token.expires_in);
    return {
      accessToken: token.access_token,
      refreshToken: typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : null,
      tokenType: String(token.token_type || 'Bearer'),
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null
    };
  }

  status(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return { id: session.id, status: session.status, redirectUri: session.redirectUri, result: session.result, error: session.error || undefined };
  }

  expire(session) {
    if (!['starting', 'waiting', 'exchanging'].includes(session.status)) return;
    session.status = 'error'; session.error = 'OAuth authorization timed out.';
    this.closeServer(session).catch(() => {});
    this.scheduleCleanup(session);
  }

  scheduleCleanup(session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.sessions.delete(session.id), this.sessionTimeoutMs);
    session.timer.unref?.();
  }

  async closeServer(session) {
    if (!session.server?.listening) return;
    await new Promise((resolve) => session.server.close(resolve));
  }

  async close() {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      clearTimeout(session.timer);
      await this.closeServer(session);
    }
  }
}

module.exports = { OAuthAuthorizationManager, secureEndpoint };
