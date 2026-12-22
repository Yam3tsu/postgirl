'use strict';

const { createHash, createHmac, randomBytes } = require('node:crypto');

const SUPPORTED_ALGORITHMS = new Set(['sha1', 'sha256']);
const NONCE_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function text(value, name, { required = false, maxLength = 4096, allowNewline = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new TypeError(`Hawk ${name} is required.`);
    return '';
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new TypeError(`Hawk ${name} must be text.`);
  const result = String(value);
  if (required && !result) throw new TypeError(`Hawk ${name} is required.`);
  if (result.length > maxLength) throw new RangeError(`Hawk ${name} exceeds ${maxLength} characters.`);
  if (/[\0\r]/.test(result) || (!allowNewline && /\n/.test(result))) throw new TypeError(`Hawk ${name} must not contain control line breaks.`);
  return result;
}

function normalizeTimestamp(timestamp) {
  const candidate = timestamp === undefined ? Math.floor(Date.now() / 1000) : timestamp;
  const value = typeof candidate === 'number' ? candidate : typeof candidate === 'string' && /^\d{1,16}$/.test(candidate) ? Number(candidate) : NaN;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Hawk timestamp must be a non-negative integer in Unix seconds.');
  return String(value);
}

function normalizeNonce(nonce) {
  const value = nonce === undefined || nonce === null || nonce === ''
    ? [...randomBytes(6)].map((byte) => NONCE_ALPHABET[byte % NONCE_ALPHABET.length]).join('')
    : text(nonce, 'nonce', { required: true, maxLength: 128 });
  if (!/^[\x21-\x7e]+$/.test(value)) throw new TypeError('Hawk nonce must contain printable ASCII characters only.');
  return value;
}

function bodyBytes(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('Hawk payload body must be a string, Buffer, ArrayBuffer, or typed array.');
}

function activeHeaders(headers) {
  const entries = [];
  if (headers === undefined || headers === null) return entries;
  if (Array.isArray(headers)) {
    for (const header of headers) {
      if (!header || header.disabled === true || header.key == null || String(header.key) === '') continue;
      entries.push([String(header.key), String(header.value ?? '')]);
    }
  } else if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      entries.push([key, Array.isArray(value) ? value.map(String).join(',') : String(value)]);
    }
  } else {
    throw new TypeError('Hawk request headers must be an object or an array of key/value records.');
  }
  for (const [name] of entries) {
    if (!HEADER_NAME.test(name)) throw new TypeError(`Invalid HTTP header name: ${name}`);
  }
  return entries;
}

function contentTypeOf(headers) {
  const entry = headers.find(([name]) => name.toLowerCase() === 'content-type');
  return entry ? entry[1].split(';', 1)[0].trim().toLowerCase() : '';
}

function payloadDigest(body, algorithm, contentType) {
  if (!body || body.length === 0) return undefined;
  const hash = createHash(algorithm);
  hash.update('hawk.1.payload\n', 'utf8');
  hash.update(`${contentType}\n`, 'utf8');
  hash.update(body);
  hash.update('\n', 'utf8');
  return hash.digest('base64');
}

function escapeQuoted(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function canonicalExt(value) {
  // Match the original runtime helper, which escapes the first backslash and newline.
  return value.replace('\\', '\\\\').replace('\n', '\\n');
}

function withAuthorization(headers, authorization) {
  if (Array.isArray(headers)) {
    const retained = headers.filter((header) => !header || String(header.key || '').toLowerCase() !== 'authorization')
      .map((header) => header && typeof header === 'object' ? { ...header } : header);
    retained.push({ key: 'Authorization', value: authorization, system: true });
    return retained;
  }
  const result = {};
  if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== 'authorization') result[key] = value;
    }
  }
  result.Authorization = authorization;
  return result;
}

function validateHawkInputs(request, auth, options) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Hawk request must be an object.');
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new TypeError('Hawk authorization settings must be an object.');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Hawk signing options must be an object.');
}

function hawkTarget(request) {
  let url;
  try { url = new URL(String(request.url || '')); }
  catch { throw new TypeError('Hawk request URL must be an absolute HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Hawk request URL must use HTTP or HTTPS and must not contain credentials.');
  }

  const method = String(request.method || 'GET').toUpperCase();
  if (!METHOD_TOKEN.test(method)) throw new TypeError('Hawk request method must be a valid HTTP token.');
  return { url, method };
}

function hawkCredentials(auth) {
  const id = text(auth.authId, 'authId', { required: true, maxLength: 1024 });
  const key = text(auth.authKey, 'authKey', { required: true, maxLength: 4096 });
  const algorithm = text(auth.algorithm, 'algorithm', { required: true, maxLength: 16 });
  if (!SUPPORTED_ALGORITHMS.has(algorithm)) throw new TypeError('Hawk algorithm must be sha1 or sha256.');
  return { algorithm, key, id };
}

/**
 * Sign an HTTP request with the Hawk HTTP Authentication scheme.
 *
 * request.body must contain the exact body bytes that will be sent. Payload
 * hashing is omitted unless auth.includePayloadHash is true and a non-empty
 * byte body is supplied. options.timestamp and options.nonce allow deterministic
 * fixtures; otherwise explicit auth values are used before generating defaults.
 */
function signHawk(request, auth, options = {}) {
  validateHawkInputs(request, auth, options);

  const { url, method } = hawkTarget(request);
  const { algorithm, key, id } = hawkCredentials(auth);

  const headers = activeHeaders(request.headers);
  const body = bodyBytes(request.body);
  const storedTimestamp = Number.parseInt(auth.timestamp, 10) ? auth.timestamp : undefined;
  const timestamp = normalizeTimestamp(options.timestamp === undefined ? storedTimestamp : options.timestamp);
  const nonce = normalizeNonce(options.nonce ?? auth.nonce);
  const ext = text(auth.extraData, 'extraData', { maxLength: 4096, allowNewline: true });
  const app = text(auth.app, 'app', { maxLength: 1024 });
  const delegation = text(auth.delegation, 'delegation', { maxLength: 1024 });
  // The original signer reads `user` but does not pass it to the Hawk header builder.
  text(auth.user, 'user', { maxLength: 1024 });

  const contentType = contentTypeOf(headers);
  const payloadHash = auth.includePayloadHash === true ? payloadDigest(body, algorithm, contentType) : undefined;
  const resource = `${url.pathname || '/'}${url.search || ''}`;
  const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const port = url.port || (url.protocol === 'http:' ? '80' : '443');
  let normalized = `hawk.1.header\n${timestamp}\n${nonce}\n${method}\n${resource}\n${host}\n${port}\n${payloadHash || ''}\n${canonicalExt(ext)}\n`;
  if (app) normalized += `${app}\n${delegation}\n`;
  const mac = createHmac(algorithm, key).update(normalized, 'utf8').digest('base64');

  let authorization = `Hawk id="${escapeQuoted(id)}", ts="${timestamp}", nonce="${escapeQuoted(nonce)}`;
  if (payloadHash) authorization += `", hash="${payloadHash}`;
  if (ext) authorization += `", ext="${escapeQuoted(ext)}`;
  authorization += `", mac="${mac}"`;
  if (app) authorization += `, app="${escapeQuoted(app)}${delegation ? `", dlg="${escapeQuoted(delegation)}` : ''}"`;

  return {
    method,
    url: url.toString(),
    resource,
    host,
    port,
    timestamp,
    nonce,
    algorithm,
    payloadHash,
    normalized,
    mac,
    authorization,
    headers: withAuthorization(request.headers, authorization)
  };
}

module.exports = { signHawk };
