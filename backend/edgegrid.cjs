'use strict';

const { createHash, createHmac, randomUUID } = require('node:crypto');

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SIGNATURE_PREFIX = 'EG1-HMAC-SHA256';
const DEFAULT_MAX_BODY_SIZE = 131072;
const MAX_CREDENTIAL_LENGTH = 16384;
const MAX_NONCE_LENGTH = 256;

function hmacBase64(key, value) {
  return createHmac('sha256', key).update(value, 'utf8').digest('base64');
}

function normalizeTimestamp(value) {
  if (value === undefined || value === null || value === '') {
    const date = new Date();
    return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}T${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}:${String(date.getUTCSeconds()).padStart(2, '0')}+0000`;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new TypeError('EdgeGrid timestamp must be a valid Date or UTC timestamp string.');
    return `${value.getUTCFullYear()}${String(value.getUTCMonth() + 1).padStart(2, '0')}${String(value.getUTCDate()).padStart(2, '0')}T${String(value.getUTCHours()).padStart(2, '0')}:${String(value.getUTCMinutes()).padStart(2, '0')}:${String(value.getUTCSeconds()).padStart(2, '0')}+0000`;
  }
  if (typeof value !== 'string' || !/^\d{8}T\d{2}:\d{2}:\d{2}\+0000$/.test(value)) {
    throw new TypeError('EdgeGrid timestamp must use UTC format yyyyMMddTHH:mm:ss+0000.');
  }
  return value;
}

function bodyBytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('EdgeGrid request body must be a string, Buffer, ArrayBuffer, or typed array.');
}

function normalizeHeaderEntries(headers) {
  const entries = [];
  if (headers === undefined || headers === null) return entries;
  if (Array.isArray(headers)) {
    for (const header of headers) {
      if (!header || header.disabled === true || header.key == null || String(header.key) === '') continue;
      entries.push([String(header.key), String(header.value ?? '')]);
    }
    return entries;
  }
  if (typeof headers !== 'object') throw new TypeError('EdgeGrid request headers must be an object or an array of header entries.');
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    entries.push([name, Array.isArray(value) ? value.map(String).join(',') : String(value)]);
  }
  return entries;
}

function normalizeHeaders(headers) {
  const values = new Map();
  const names = new Map();
  for (const [name, value] of normalizeHeaderEntries(headers)) {
    if (!HEADER_NAME.test(name)) throw new TypeError(`Invalid HTTP header name: ${name}`);
    const lowerName = name.toLowerCase();
    if (lowerName === 'authorization') continue;
    if (!values.has(lowerName)) names.set(lowerName, name);
    values.set(lowerName, values.has(lowerName) ? `${values.get(lowerName)},${value}` : value);
  }
  return { values, names };
}

function normalizeHeadersToSign(value) {
  if (value === undefined || value === null || value === '') return [];
  const names = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
    throw new TypeError('EdgeGrid headersToSign must be a comma-separated string or an array of header names.');
  }
  return names.map((name) => name.trim().toLowerCase()).filter(Boolean);
}

function normalizeBaseHost(baseURL, requestUrl) {
  if (baseURL === undefined || baseURL === null || baseURL === '') return requestUrl.host;
  if (typeof baseURL !== 'string' || baseURL.length > 2048) throw new TypeError('EdgeGrid baseURL must be a string no longer than 2048 characters.');
  let parsed;
  try {
    parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(baseURL) ? baseURL : `${requestUrl.protocol}//${baseURL}`);
  } catch {
    throw new TypeError('EdgeGrid baseURL must contain a valid host, with or without a protocol.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host || parsed.username || parsed.password) {
    throw new TypeError('EdgeGrid baseURL must identify an HTTP(S) host without credentials.');
  }
  return parsed.host;
}

function normalizeNonce(value) {
  const nonce = value || randomUUID();
  if (typeof nonce !== 'string' || nonce.length > MAX_NONCE_LENGTH || /[\0\r\n]/.test(nonce)) {
    throw new TypeError(`EdgeGrid nonce must be a string of at most ${MAX_NONCE_LENGTH} characters without control line breaks.`);
  }
  return nonce;
}

function validateCredential(value, key) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CREDENTIAL_LENGTH) {
    throw new TypeError(`EdgeGrid ${key} must be a non-empty string of at most ${MAX_CREDENTIAL_LENGTH} characters.`);
  }
  return value;
}

function hashPostBody(method, body, maxBodySize) {
  if (method !== 'POST' || body.length === 0) return '';
  const prefix = body.subarray(0, maxBodySize);
  return createHash('sha256').update(prefix).digest('base64');
}

function validateSigningInputs(request, auth, options) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('EdgeGrid request must be an object.');
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new TypeError('EdgeGrid authorization settings must be an object.');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('EdgeGrid signing options must be an object.');
}

function edgeGridUrl(request) {
  let url;
  try { url = new URL(String(request.url || '')); }
  catch { throw new TypeError('EdgeGrid request URL must be an absolute HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('EdgeGrid request URL must use HTTP or HTTPS and must not contain credentials.');
  }
  return url;
}

function signEdgeGrid(request, auth, options = {}) {
  validateSigningInputs(request, auth, options);

  const url = edgeGridUrl(request);

  const accessToken = validateCredential(auth.accessToken, 'accessToken');
  const clientToken = validateCredential(auth.clientToken, 'clientToken');
  const clientSecret = validateCredential(auth.clientSecret, 'clientSecret');
  const method = String(request.method || 'GET').toUpperCase();
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Z]+$/.test(method)) throw new TypeError('EdgeGrid request method is invalid.');

  const maxBodySize = auth.maxBodySize || DEFAULT_MAX_BODY_SIZE;
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 1) throw new RangeError('EdgeGrid maxBodySize must be a positive safe integer.');
  const body = bodyBytes(request.body);
  const bodyHash = hashPostBody(method, body, maxBodySize);
  const timestamp = normalizeTimestamp(options.timestamp ?? auth.timestamp);
  const nonce = normalizeNonce(options.nonce ?? auth.nonce);
  const baseURL = normalizeBaseHost(auth.baseURL, url);
  const headers = normalizeHeaders(request.headers);
  const headersToSign = normalizeHeadersToSign(auth.headersToSign);
  const signedHeaders = [];

  for (const name of headersToSign) {
    const value = headers.values.get(name);
    if (typeof value === 'string' && value !== '') signedHeaders.push(`${name}:${value.trim().replace(/\s+/g, ' ')}`);
  }

  const unsignedAuthorization = `${SIGNATURE_PREFIX} client_token=${clientToken};access_token=${accessToken};timestamp=${timestamp};nonce=${nonce};`;
  const canonicalRequest = [
    method,
    url.protocol.replace(/:$/, ''),
    baseURL,
    url.pathname || '/',
    signedHeaders.join('\t'),
    bodyHash,
    unsignedAuthorization
  ].join('\t');
  // The original runtime uses the Base64 text returned by the first HMAC as
  // the UTF-8 key for the second HMAC (it does not Base64-decode that value).
  const intermediateKey = hmacBase64(clientSecret, timestamp);
  const signature = hmacBase64(intermediateKey, canonicalRequest);
  const authorization = `${unsignedAuthorization}signature=${signature}`;
  const outputHeaders = Object.fromEntries([...headers.values].map(([lowerName, value]) => [headers.names.get(lowerName), value]));
  outputHeaders.Authorization = authorization;

  return {
    method,
    url: url.toString(),
    headers: outputHeaders,
    authorization,
    timestamp,
    nonce,
    bodyHash,
    canonicalRequest,
    signature
  };
}

module.exports = { signEdgeGrid };
