const { createHash } = require('node:crypto');
const { Agent, fetch, FormData } = require('undici');
const { captureResponseCookies, requestCookieHeader } = require('./cookie-jar.cjs');
const { findDigestChallenge, createDigestAuthorization } = require('./auth-http.cjs');
const { interpolate, prepareRequestInput, setDefaultHeader } = require('./request-input.cjs');
const { applyAuth, applyOAuthCode, applyJwt, signRequest, setHeader } = require('./request-auth.cjs');
const RESPONSE_PREVIEW_LIMIT = 20 * 1024 * 1024;

async function readResponseBody(body, limit = RESPONSE_PREVIEW_LIMIT) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Response preview limit must be a non-negative safe integer.');
  if (!body) return { visible: Buffer.alloc(0), size: 0, truncated: false };
  const reader = body.getReader();
  const chunks = [];
  let visibleSize = 0;
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      size += chunk.byteLength;
      const remaining = limit - visibleSize;
      if (remaining > 0) {
        const retained = chunk.subarray(0, remaining);
        chunks.push(Buffer.from(retained));
        visibleSize += retained.byteLength;
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return { visible: Buffer.concat(chunks, visibleSize), size, truncated: size > limit };
}

class OAuthClientCredentialsTokenCache {
  constructor({ now = Date.now, maxEntries = 256 } = {}) {
    if (typeof now !== 'function') throw new TypeError('OAuth cache clock must be a function.');
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 4096) throw new RangeError('OAuth cache size must be an integer from 1 to 4096.');
    this.now = now;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.pending = new Map();
    this.generation = 0;
  }

  async getOrCreate(key, load) {
    if (typeof key !== 'string' || !key || typeof load !== 'function') throw new TypeError('OAuth cache key and loader are required.');
    const currentTime = this.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > currentTime) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.accessToken;
    }
    this.entries.delete(key);
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const generation = this.generation;
    const pending = Promise.resolve().then(load).then((token) => {
      if (!token || typeof token.accessToken !== 'string' || !token.accessToken) throw new Error('OAuth token loader returned no access token.');
      const lifetimeMs = Number(token.expiresIn) * 1000;
      if (generation === this.generation && Number.isFinite(lifetimeMs) && lifetimeMs > 0 && lifetimeMs <= Number.MAX_SAFE_INTEGER) {
        const now = this.now();
        const expirySkew = Math.min(30000, lifetimeMs * 0.1);
        const expiresAt = now + lifetimeMs - expirySkew;
        if (Number.isFinite(expiresAt) && expiresAt > now) {
          this.entries.set(key, { accessToken: token.accessToken, expiresAt });
          while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
        }
      }
      return token.accessToken;
    });
    this.pending.set(key, pending);
    try { return await pending; }
    finally { if (this.pending.get(key) === pending) this.pending.delete(key); }
  }

  clear() {
    this.generation++;
    this.entries.clear();
    this.pending.clear();
  }
}

const sharedOAuthClientCredentialsTokenCache = new OAuthClientCredentialsTokenCache();

function followAbortSignal(controller, signal) {
  if (!signal) return () => {};
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}

function clientCertificate(auth) {
  const data = Object.fromEntries((auth.values || []).map((item) => [item.key, item.value]));
  const cert = String(data.clientCertificate || '').trim();
  const key = String(data.clientPrivateKey || '').trim();
  const passphrase = String(data.clientPassphrase || '');
  const ca = String(data.certificateAuthority || '').trim();
  if (!cert || !key) throw new Error('mTLS requires both a client certificate and a private key.');
  if (Buffer.byteLength(cert) > 1024 * 1024 || Buffer.byteLength(key) > 1024 * 1024 || Buffer.byteLength(ca) > 1024 * 1024 || passphrase.length > 4096) {
    throw new Error('mTLS certificate material exceeds the supported size limit.');
  }
  if (!cert.includes('-----BEGIN CERTIFICATE-----')) throw new Error('mTLS client certificate must be PEM encoded.');
  if (!/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(key)) throw new Error('mTLS private key must be PEM encoded.');
  if (ca && !ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('mTLS trusted CA must be a PEM certificate.');
  const connect = { cert, key };
  if (passphrase) connect.passphrase = passphrase;
  if (ca) connect.ca = ca;
  return connect;
}

function createClientCertificateDispatcher(auth, url) {
  if (auth?.type !== 'mtls') return undefined;
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error('mTLS requires a valid HTTPS URL.'); }
  if (endpoint.protocol !== 'https:') throw new Error('mTLS client certificates can only be used with HTTPS requests.');
  const connect = clientCertificate(auth);
  try { return new Agent({ connect, connections: 1 }); }
  catch { throw new Error('mTLS certificate or private key could not be loaded.'); }
}

async function oauthClientCredentials(auth, values, timeout, cache, collectionId = '') {
  const data = Object.fromEntries((auth.values || []).map((item) => [item.key, item.value]));
  const tokenUrl = interpolate(data.tokenUrl || '', values);
  const clientId = interpolate(data.clientId || '', values);
  const clientSecret = interpolate(data.clientSecret || '', values);
  if (!tokenUrl || !clientId || !clientSecret) throw new Error('OAuth 2.0 requires a token URL, client ID, and client secret.');
  let endpoint;
  try { endpoint = new URL(tokenUrl); } catch { throw new Error('OAuth token URL must be a valid HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('OAuth token URL must use HTTP or HTTPS.');
  const form = new URLSearchParams({ grant_type: 'client_credentials' });
  const scope = interpolate(data.scope || '', values).trim();
  const audience = interpolate(data.audience || '', values).trim();
  const clientAuth = data.clientAuth === 'body' ? 'body' : 'basic';
  const key = createHash('sha256').update(JSON.stringify([
    String(collectionId || ''), endpoint.toString(), clientId, clientSecret, clientAuth, scope, audience
  ])).digest('hex');
  return cache.getOrCreate(key, async () => {
    if (scope) form.set('scope', scope);
    if (audience) form.set('audience', audience);
    const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
    if (clientAuth === 'body') {
      form.set('client_id', clientId);
      form.set('client_secret', clientSecret);
    } else {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(endpoint, { method: 'POST', headers, body: form.toString(), signal: controller.signal, redirect: 'error' });
      if (!response.ok) throw new Error(`OAuth token endpoint returned HTTP ${response.status}.`);
      let payload;
      try { payload = await response.json(); }
      catch { throw new Error('OAuth token endpoint returned invalid JSON.'); }
      if (typeof payload?.access_token !== 'string' || !payload.access_token) throw new Error('OAuth token endpoint did not return an access_token.');
      if (payload.token_type && String(payload.token_type).toLowerCase() !== 'bearer') throw new Error(`Unsupported OAuth token type: ${String(payload.token_type)}.`);
      return { accessToken: payload.access_token, expiresIn: payload.expires_in };
    } finally { clearTimeout(timer); }
  });
}

function timeoutMs(input) {
  return Math.min(Math.max(Number(input.timeout) || 30000, 1000), 120000);
}

async function prepareAuthorization(input, values, request, cache) {
  const { headers, requestUrl } = request;
  switch (input.auth?.type) {
    case 'oauth2': {
      const token = await oauthClientCredentials(input.auth, values, timeoutMs(input), cache, input.collectionId || '');
      setHeader(headers, 'authorization', `Bearer ${token}`);
      break;
    }
    case 'oauth2code': applyOAuthCode(input, values, headers); break;
    case 'jwt': applyJwt(input, values, headers, requestUrl); break;
    default: applyAuth(headers, input.auth, values, requestUrl);
  }
}

async function prepareTransport(input, values, options) {
  const { cookieJar, oauthClientCredentialsCache } = options;
  const request = prepareRequestInput(input, values);
  await prepareAuthorization(input, values, request, oauthClientCredentialsCache);
  const { method, requestUrl, headers } = request;
  const url = requestUrl.toString();
  if (!input.disableCookies && cookieJar && !Object.keys(headers).some((key) => key.toLowerCase() === 'cookie')) {
    const cookieHeader = requestCookieHeader(cookieJar, url);
    if (cookieHeader) headers.Cookie = cookieHeader;
  }
  const transport = { method, url, headers, body: request.body };
  signRequest(transport, input, values, options);
  if (input.auth?.type === 'digest') await prepareDigest(transport, input, values, options);
  if (transport.body === '') transport.body = undefined;
  return transport;
}

async function prepareDigest(request, input, values, { digestRandom }) {
  const { method, url, headers } = request;
  let { body } = request;
  if (body instanceof FormData) {
    // Materialize multipart once so a retry can hash and resend exactly the same entity bytes.
    const prepared = new Request(url, { method, headers, body });
    body = Buffer.from(await prepared.arrayBuffer());
    const multipartType = prepared.headers.get('content-type');
    if (multipartType) setDefaultHeader(headers, 'content-type', multipartType);
  }
  if (body === '') body = undefined;
  request.body = body;
  const data = Object.fromEntries((input.auth.values || []).map((item) => [item.key, item.value]));
  const realm = data.realm == null ? '' : interpolate(String(data.realm), values);
  const nonce = data.nonce == null ? '' : interpolate(String(data.nonce), values);
  if (realm && nonce) {
    setHeader(headers, 'authorization', createDigestAuthorization({
      challenge: { realm, nonce, opaque: data.opaque || undefined, algorithm: data.algorithm || undefined, qop: data.qop || undefined },
      username: interpolate(String(data.username || ''), values), password: interpolate(String(data.password || ''), values),
      method, url, body, nonceCount: data.nonceCount || '1',
      clientNonce: data.clientNonce ? interpolate(String(data.clientNonce), values) : undefined,
      ...(digestRandom ? { random: digestRandom } : {})
    }));
  }
}

function challengeOptions(data, values, challenge) {
  const configured = {};
  for (const key of ['realm', 'nonce', 'opaque', 'algorithm', 'qop']) {
    const raw = data[key];
    if (raw != null && String(raw) !== '') configured[key] = interpolate(String(raw), values);
  }
  const effectiveChallenge = { ...challenge, ...configured };
  return { configured, effectiveChallenge };
}

function refreshDigestCookies(input, cookieJar, url, headers) {
  if (!input.disableCookies && cookieJar && !Object.keys(input.headers || {}).some((key) => key.toLowerCase() === 'cookie')) {
    const cookie = requestCookieHeader(cookieJar, url);
    if (cookie) setHeader(headers, 'cookie', cookie);
  }
}

async function retryDigest(response, request, requestOptions, input, values, options) {
  const { headers, method, url, body } = request;
  const { cookieJar, digestRandom } = options;
  const data = Object.fromEntries((input.auth.values || []).map((item) => [item.key, item.value]));
  const disabledRetry = data.disableRetryRequest === true || String(data.disableRetryRequest).toLowerCase() === 'true';
  const challenge = !disabledRetry && [401, 403].includes(response.status)
    ? findDigestChallenge(response.headers.get('www-authenticate')) : null;
  if (!challenge) return response;
  if (!input.disableCookies && cookieJar) captureResponseCookies(cookieJar, response.url || url, response.headers.getSetCookie?.() || []);
  await response.body?.cancel().catch(() => {});
  const { configured, effectiveChallenge } = challengeOptions(data, values, challenge);
  const authorization = createDigestAuthorization({
    challenge: effectiveChallenge,
    username: interpolate(String(data.username || ''), values),
    password: interpolate(String(data.password || ''), values),
    method, url, body, qop: configured.qop || undefined,
    nonceCount: data.nonceCount || '1',
    clientNonce: data.clientNonce ? interpolate(String(data.clientNonce), values) : undefined,
    ...(digestRandom ? { random: digestRandom } : {})
  });
  setHeader(headers, 'authorization', authorization);
  refreshDigestCookies(input, cookieJar, url, headers);
  return fetch(url, requestOptions());
}

async function readResult(response, started) {
  const { visible, size, truncated } = await readResponseBody(response.body);
  const contentType = response.headers.get('content-type') || '';
  const inlineImage = /^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)(?:\s*;|$)/i.test(contentType);
  const inlinePdf = /^application\/pdf(?:\s*;|$)/i.test(contentType);
  const result = {
    code: response.status,
    status: response.statusText,
    responseTime: Math.round(performance.now() - started),
    size,
    truncated,
    headers: Object.fromEntries(response.headers.entries()),
    cookies: response.headers.getSetCookie?.() || [],
    body: inlinePdf ? '(PDF document — open the Preview tab)' : visible.toString('utf8'),
    bodyBase64: inlineImage || inlinePdf ? visible.toString('base64') : '',
    url: response.url,
    ok: response.ok
  };
  return result;
}

async function executeHttp(input, values, options) {
  const { signal, cookieJar } = options;
  const request = await prepareTransport(input, values, options);
  const { url, headers, body, method } = request;
  const tlsDispatcher = createClientCertificateDispatcher(input.auth, url);
  const controller = new AbortController();
  const removeAbortListener = followAbortSignal(controller, signal);
  const timer = setTimeout(() => controller.abort(), timeoutMs(input));
  const started = performance.now();
  try {
    const requestOptions = () => ({
      method,
      headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : body,
      signal: controller.signal,
      redirect: tlsDispatcher ? 'error' : input.followRedirects === false ? 'manual' : 'follow',
      ...(tlsDispatcher ? { dispatcher: tlsDispatcher } : {})
    });
    let response = await fetch(url, requestOptions());
    if (input.auth?.type === 'digest') {
      response = await retryDigest(response, request, requestOptions, input, values, options);
    }
    if (!input.disableCookies && cookieJar) captureResponseCookies(cookieJar, response.url || url, response.headers.getSetCookie?.() || []);
    return await readResult(response, started);
  } finally {
    clearTimeout(timer);
    removeAbortListener();
    if (tlsDispatcher) await tlsDispatcher.close().catch(() => {});
  }
}

module.exports = { executeHttp, readResponseBody, OAuthClientCredentialsTokenCache, sharedOAuthClientCredentialsTokenCache };
