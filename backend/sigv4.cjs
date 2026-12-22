const { createHash, createHmac } = require('node:crypto');

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
const SIGNING_ALGORITHM = 'AWS4-HMAC-SHA256';
const EXCLUDED_HEADERS = new Set([
  'authorization', 'connection', 'expect', 'presigned-expires', 'range', 'user-agent', 'x-amzn-trace-id'
]);
const AUTH_QUERY_KEYS = new Set([
  'x-amz-algorithm', 'x-amz-credential', 'x-amz-date', 'x-amz-security-token', 'x-amz-signature', 'x-amz-signedheaders'
]);
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function normalizeTimestamp(timestamp) {
  if (typeof timestamp === 'string' && /^\d{8}T\d{6}Z$/.test(timestamp)) return timestamp;
  const date = timestamp === undefined ? new Date() : timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new TypeError('AWS SigV4 timestamp must be a valid Date or date string.');
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function bodyBytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('AWS SigV4 body must be a string, Buffer, ArrayBuffer, or typed array.');
}

function headerEntries(headers) {
  const entries = [];
  if (Array.isArray(headers)) {
    for (const header of headers) {
      if (!header || header.disabled === true || header.key == null || String(header.key) === '') continue;
      entries.push([String(header.key), String(header.value ?? '')]);
    }
  } else if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      entries.push([key, Array.isArray(value) ? value.map(String).join(',') : String(value)]);
    }
  } else if (headers !== undefined && headers !== null) {
    throw new TypeError('AWS SigV4 headers must be an object or an array of key/value records.');
  }
  return entries;
}

function normalizeHeaders(headers, url, payloadHash, sessionToken, queryMode, service) {
  const entries = headerEntries(headers);

  const combined = new Map();
  let authoredHost;
  for (const [rawName, rawValue] of entries) {
    const name = rawName.toLowerCase();
    if (!HEADER_NAME.test(rawName)) throw new TypeError(`Invalid HTTP header name: ${rawName}`);
    if (name === 'host') { authoredHost = rawValue.trim().replace(/[\t ]+/g, ' '); continue; }
    if (['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256'].includes(name)) continue;
    combined.set(name, combined.has(name) ? `${combined.get(name)},${rawValue}` : rawValue);
  }
  if (!queryMode && payloadHash && (bodyBytesPresent(payloadHash) || service === 's3')) {
    combined.set('x-amz-content-sha256', payloadHash);
  }
  if (!queryMode) combined.set('x-amz-date', '');
  if (!queryMode && sessionToken) combined.set('x-amz-security-token', sessionToken);
  combined.set('host', authoredHost || url.host);
  return combined;
}

// Payload hashes are always SHA-256 hex values or the S3 unsigned-payload sentinel.
function bodyBytesPresent(payloadHash) {
  return payloadHash !== EMPTY_SHA256 && payloadHash !== UNSIGNED_PAYLOAD;
}

function canonicalHeaderValue(value) {
  return String(value).replace(/[\0\r\n]+/g, ' ').replace(/[^\x00-\xFF]/g, ' ').trim().replace(/[\t ]+/g, ' ');
}

function canonicalPath(pathname, service) {
  let path = pathname || '/';
  if (service === 's3') {
    try { path = decodeURIComponent(path.replace(/\+/g, ' ')); }
    catch {}
  } else {
    path = path.replace(/\/{2,}/g, '/');
  }
  return rfc3986(path).replace(/%2F/gi, '/');
}

function canonicalQuery(searchParams, service) {
  const pairs = [];
  const seenKeys = new Set();
  for (const [key, value] of searchParams) {
    if (!key) continue;
    if (service === 's3') {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    pairs.push([rfc3986(key), rfc3986(value)]);
  }
  pairs.sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey < rightKey ? -1 : leftKey > rightKey ? 1
    : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0);
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value, 'utf8').digest();
}

function signingKey(secretKey, date, region, service) {
  const dateKey = hmac(`AWS4${secretKey}`, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, 'aws4_request');
}

function canonicalizeHeaders(headers) {
  const selected = [...headers.entries()]
    .filter(([name]) => !EXCLUDED_HEADERS.has(name))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return {
    canonicalHeaders: `${selected.map(([name, value]) => `${name}:${canonicalHeaderValue(value)}`).join('\n')}\n`,
    signedHeaders: selected.map(([name]) => name).join(';')
  };
}

function validateSigningTarget(request, auth) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('AWS SigV4 request must be an object.');
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new TypeError('AWS SigV4 authorization settings must be an object.');
  let url;
  try { url = new URL(String(request.url || '')); }
  catch { throw new TypeError('AWS SigV4 request URL must be an absolute URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('AWS SigV4 request URL must use HTTP or HTTPS and must not contain credentials.');
  }
  return url;
}

function signAwsV4(request, auth, options = {}) {
  const url = validateSigningTarget(request, auth);

  const accessKey = String(auth.accessKey ?? '');
  const secretKey = String(auth.secretKey ?? '');
  const sessionToken = auth.sessionToken == null ? '' : String(auth.sessionToken);
  const region = String(auth.region || 'us-east-1');
  const service = String(auth.service || 'execute-api');
  const queryMode = Boolean(auth.addAuthDataToQuery);
  const datetime = normalizeTimestamp(options.timestamp);
  const date = datetime.slice(0, 8);
  const method = String(request.method || (request.body ? 'POST' : 'GET')).toUpperCase();
  const body = bodyBytes(request.body);
  const payloadHash = queryMode
    ? (service === 's3' ? UNSIGNED_PAYLOAD : EMPTY_SHA256)
    : createHash('sha256').update(body).digest('hex');

  // Strip any old SigV4 fields so repeated signing is deterministic and does not
  // accidentally include a stale signature in the canonical request.
  for (const key of [...url.searchParams.keys()]) {
    if (AUTH_QUERY_KEYS.has(key.toLowerCase())) url.searchParams.delete(key);
  }

  const headers = normalizeHeaders(request.headers, url, payloadHash, sessionToken, queryMode, service);
  if (!queryMode) headers.set('x-amz-date', datetime);
  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headers);
  const canonicalRequest = [
    method,
    canonicalPath(url.pathname, service),
    queryMode ? canonicalQuery(addSigningQuery(url, { accessKey, date, datetime, region, service, signedHeaders, sessionToken, expiresIn: options.expiresIn }), service) : canonicalQuery(url.searchParams, service),
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');
  const credentialScope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [SIGNING_ALGORITHM, datetime, credentialScope, createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
  const signature = createHmac('sha256', signingKey(secretKey, date, region, service)).update(stringToSign, 'utf8').digest('hex');
  let authorization;
  if (queryMode) {
    url.searchParams.set('X-Amz-Signature', signature);
  } else {
    authorization = `${SIGNING_ALGORITHM} Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    headers.set('authorization', authorization);
  }

  const outputHeaders = Object.fromEntries([...headers.entries()].map(([name, value]) => [formatHeaderName(name), value]));
  return {
    method,
    url: url.toString(),
    headers: outputHeaders,
    payloadHash,
    signedHeaders,
    signature,
    canonicalRequest,
    stringToSign,
    ...(authorization ? { authorization } : {})
  };
}

function addSigningQuery(url, { accessKey, date, datetime, region, service, signedHeaders, sessionToken, expiresIn }) {
  const credentialScope = `${date}/${region}/${service}/aws4_request`;
  url.searchParams.set('X-Amz-Algorithm', SIGNING_ALGORITHM);
  url.searchParams.set('X-Amz-Credential', `${accessKey}/${credentialScope}`);
  url.searchParams.set('X-Amz-Date', datetime);
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders);
  if (expiresIn !== undefined) {
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
      throw new RangeError('AWS SigV4 presigned URL expiration must be an integer from 1 to 604800 seconds.');
    }
    url.searchParams.set('X-Amz-Expires', String(expiresIn));
  } else if (service === 's3' && !url.searchParams.has('X-Amz-Expires')) {
    url.searchParams.set('X-Amz-Expires', '86400');
  }
  if (sessionToken) url.searchParams.set('X-Amz-Security-Token', sessionToken);
  return url.searchParams;
}

function formatHeaderName(name) {
  const known = {
    authorization: 'Authorization', host: 'Host', 'x-amz-content-sha256': 'X-Amz-Content-Sha256',
    'x-amz-date': 'X-Amz-Date', 'x-amz-security-token': 'X-Amz-Security-Token'
  };
  return known[name] || name.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('-');
}

module.exports = { signAwsV4 };
