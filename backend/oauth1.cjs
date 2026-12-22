'use strict';

const {
  createHash,
  createHmac,
  createSign,
  createPrivateKey,
  randomBytes
} = require('node:crypto');

const AUTH_KEYS = new Set([
  'oauth_consumer_key', 'oauth_token', 'oauth_signature_method', 'oauth_timestamp', 'oauth_nonce',
  'oauth_version', 'oauth_signature', 'oauth_callback', 'oauth_verifier', 'oauth_body_hash'
]);
const METHODS = new Set([
  'HMAC-SHA1', 'HMAC-SHA256', 'HMAC-SHA512',
  'RSA-SHA1', 'RSA-SHA256', 'RSA-SHA512', 'PLAINTEXT'
]);
const HASHES = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_PARAM_BYTES = 64 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function parameterString(value, label = 'OAuth 1 parameter') {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const result = String(value);
    if (Buffer.byteLength(result, 'utf8') > MAX_PARAM_BYTES) throw new RangeError(`${label} exceeds the supported size limit.`);
    return result;
  }
  throw new TypeError(`${label} must be a string, number, or boolean.`);
}

function parseParameterList(input, label) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array of key/value records.`);
  if (input.length > 10_000) throw new RangeError(`${label} exceeds the 10000 parameter limit.`);
  return input.map((entry, index) => {
    if (!isRecord(entry) || entry.key === undefined || entry.key === null) throw new TypeError(`${label}[${index}] must have a key.`);
    const key = parameterString(entry.key, `${label}[${index}] key`);
    if (!key) throw new TypeError(`${label}[${index}] key must not be empty.`);
    const value = entry.value == null ? '' : parameterString(entry.value, `${label}[${index}] value`);
    return { key, value, ...(entry.disabled === true ? { disabled: true } : {}) };
  });
}

function parseFormQuery(search) {
  if (!search) return [];
  const source = search[0] === '?' ? search.slice(1) : search;
  if (!source) return [];
  const output = [];
  for (const component of source.split('&')) {
    if (!component) continue;
    const separator = component.indexOf('=');
    const encodedKey = separator < 0 ? component : component.slice(0, separator);
    const encodedValue = separator < 0 ? '' : component.slice(separator + 1);
    let key;
    let value;
    try {
      key = decodeURIComponent(encodedKey.replace(/\+/g, ' '));
      value = decodeURIComponent(encodedValue.replace(/\+/g, ' '));
    } catch {
      throw new TypeError('OAuth 1 request URL contains malformed percent-encoding in its query.');
    }
    if (key) output.push({ key, value });
  }
  return output;
}

function encodeFormQuery(parameters) {
  return parameters.map(({ key, value }) => `${percentEncode(key)}=${percentEncode(value)}`).join('&');
}

function normalizeUrl(url) {
  const protocol = url.protocol.toLowerCase();
  let hostname = url.hostname.toLowerCase();
  if (hostname.includes(':') && !hostname.startsWith('[')) hostname = `[${hostname}]`;
  const port = url.port && !((protocol === 'http:' && url.port === '80') || (protocol === 'https:' && url.port === '443'))
    ? `:${url.port}` : '';
  return `${protocol}//${hostname}${port}${url.pathname || '/'}`;
}

function normalizeParameters(parameters) {
  const encoded = parameters
    .filter(({ key }) => key !== 'oauth_signature')
    .map(({ key, value }) => [percentEncode(key), percentEncode(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey < rightKey ? -1
      : leftKey > rightKey ? 1
        : leftValue < rightValue ? -1
          : leftValue > rightValue ? 1 : 0);
  return encoded.map(([key, value]) => `${key}=${value}`).join('&');
}

function bodyBytes(options, request, bodyMode, body, bodyObject) {
  let bytes = options.bodyBytes ?? request.bodyBytes;

  if (bytes === undefined && bodyMode === 'raw') {
    if (typeof body === 'string') bytes = Buffer.from(body, 'utf8');
    else if (Buffer.isBuffer(body)) bytes = body;
    else if (body instanceof ArrayBuffer) bytes = Buffer.from(body);
    else if (ArrayBuffer.isView(body)) bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    else if (bodyObject && typeof bodyObject.raw === 'string') bytes = Buffer.from(bodyObject.raw, 'utf8');
  }
  if (bytes !== undefined && !Buffer.isBuffer(bytes) && typeof bytes !== 'string' && !(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) {
    throw new TypeError('OAuth 1 bodyBytes must be a string, Buffer, ArrayBuffer, or typed array.');
  }
  if (typeof bytes === 'string') bytes = Buffer.from(bytes, 'utf8');
  else if (bytes instanceof ArrayBuffer) bytes = Buffer.from(bytes);
  else if (ArrayBuffer.isView(bytes) && !Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return bytes;
}

function bodyDetails(request, options) {
  const body = request.body;
  const bodyObject = isRecord(body) ? body : null;
  const bodyMode = String(request.bodyMode || bodyObject?.mode || (body == null ? 'none' : 'raw')).toLowerCase();
  const rawParams = request.bodyParams ?? bodyObject?.urlencoded ?? bodyObject?.params;
  const bodyParams = bodyMode === 'urlencoded' ? parseParameterList(rawParams, 'OAuth 1 URL-encoded body') : [];
  const bytes = bodyBytes(options, request, bodyMode, body, bodyObject);
  return { body, bodyMode, bodyParams, bytes };
}

function normalizeHeaders(headers) {
  const entries = [];
  if (Array.isArray(headers)) {
    for (const header of headers) {
      if (!header || header.disabled === true || header.key == null || String(header.key) === '') continue;
      entries.push([String(header.key), String(header.value ?? '')]);
    }
  } else if (isRecord(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      entries.push([key, Array.isArray(value) ? value.map(String).join(', ') : String(value)]);
    }
  } else if (headers !== undefined && headers !== null) {
    throw new TypeError('OAuth 1 headers must be an object or an array of key/value records.');
  }

  const normalized = {};
  const names = new Map();
  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name)) throw new TypeError(`Invalid HTTP header name: ${name}`);
    const lower = name.toLowerCase();
    if (lower === 'authorization') continue;
    const outputName = names.get(lower) || name;
    if (names.has(lower)) normalized[outputName] = `${normalized[outputName]}, ${value}`;
    else {
      names.set(lower, outputName);
      normalized[outputName] = value;
    }
  }
  return normalized;
}

function timestampValue(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new TypeError('OAuth 1 timestamp must be a valid Date or Unix timestamp.');
    return String(Math.floor(value.getTime() / 1000));
  }
  if (value === undefined || value === null || String(value).trim() === '') return String(Math.floor(Date.now() / 1000));
  if (typeof value !== 'string' && typeof value !== 'number') throw new TypeError('OAuth 1 timestamp must be a string, number, or Date.');
  const result = String(value).trim();
  if (!/^[0-9]{1,20}$/.test(result)) throw new TypeError('OAuth 1 timestamp must contain Unix seconds.');
  return result;
}

function randomNonce() {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXTZabcdefghiklmnopqrstuvwxyz';
  const bytes = randomBytes(11);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function nonceValue(value) {
  if (value === undefined || value === null || String(value) === '') return randomNonce();
  const result = parameterString(value, 'OAuth 1 nonce');
  if (result.length > 256 || /[\r\n\0]/.test(result)) throw new TypeError('OAuth 1 nonce is invalid or too long.');
  return result;
}

function signatureMethod(value) {
  const method = String(value || 'HMAC-SHA1').toUpperCase();
  if (!METHODS.has(method)) throw new TypeError(`OAuth 1 signature method is unsupported: ${method}`);
  return method;
}

function buildOAuthParameters(auth, signature, timestamp, nonce, bodyHash, addEmptyParamsToSign) {
  const parameters = [
    { key: 'oauth_consumer_key', value: auth.consumerKey },
    { key: 'oauth_token', value: auth.token ?? '' },
    { key: 'oauth_signature_method', value: signature.method },
    { key: 'oauth_timestamp', value: timestamp },
    { key: 'oauth_nonce', value: nonce },
    { key: 'oauth_version', value: auth.version }
  ];
  if (bodyHash !== undefined) parameters.push({ key: 'oauth_body_hash', value: bodyHash });
  if (auth.callback) parameters.push({ key: 'oauth_callback', value: auth.callback });
  if (auth.verifier) parameters.push({ key: 'oauth_verifier', value: auth.verifier });
  const filtered = addEmptyParamsToSign ? parameters : parameters.filter(({ value }) => value !== '');
  return [...filtered, { key: 'oauth_signature', value: signature.value }];
}

function formatAuthorizationHeader(realm, parameters, disableHeaderEncoding) {
  const parts = [];
  const shouldEncode = !disableHeaderEncoding;
  if (realm) parts.push(`realm="${shouldEncode ? percentEncode(realm) : realm}"`);
  for (const { key, value } of parameters) {
    if (!key.startsWith('oauth_') || !value) continue;
    const headerKey = shouldEncode ? percentEncode(key) : key;
    const headerValue = shouldEncode ? percentEncode(value) : value;
    parts.push(`${headerKey}="${headerValue}"`);
  }
  return `OAuth ${parts.join(',')}`;
}

function signBaseString(baseString, method, auth) {
  if (method === 'PLAINTEXT') return `${percentEncode(auth.consumerSecret)}&${percentEncode(auth.tokenSecret ?? '')}`;
  if (method.startsWith('HMAC-')) {
    const key = `${percentEncode(auth.consumerSecret)}&${percentEncode(auth.tokenSecret ?? '')}`;
    return createHmac(HASHES[method.slice(5)], key).update(baseString, 'utf8').digest('base64');
  }
  const key = String(auth.privateKey ?? '');
  if (!/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]+-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(key)) {
    throw new TypeError('OAuth 1 RSA signing requires a PEM-encoded private key.');
  }
  let privateKey;
  try { privateKey = createPrivateKey(key); }
  catch { throw new TypeError('OAuth 1 RSA private key could not be loaded.'); }
  try {
    const signer = createSign(HASHES[method.slice(4)]);
    signer.update(baseString, 'utf8');
    signer.end();
    return signer.sign(privateKey, 'base64');
  } catch {
    throw new TypeError('OAuth 1 RSA signing failed.');
  }
}

function validateOAuthRequest(request, auth, options) {
  if (!isRecord(request)) throw new TypeError('OAuth 1 request must be an object.');
  if (!isRecord(auth)) throw new TypeError('OAuth 1 authorization settings must be an object.');
  if (!isRecord(options)) throw new TypeError('OAuth 1 options must be an object.');

  let url;
  try { url = new URL(String(request.url || '')); }
  catch { throw new TypeError('OAuth 1 request URL must be an absolute URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('OAuth 1 request URL must use HTTP or HTTPS and must not contain credentials.');
  }
  // URL fragments never reach an HTTP server and are excluded from the signed URL.
  url.hash = '';
  return url;
}

function oauthCredentials(auth) {
  const consumerKey = parameterString(auth.consumerKey, 'OAuth 1 consumer key');
  if (!consumerKey) throw new TypeError('OAuth 1 consumer key is required.');
  const method = signatureMethod(auth.signatureMethod);
  const consumerSecret = parameterString(auth.consumerSecret, 'OAuth 1 consumer secret');
  if (!method.startsWith('RSA-') && !consumerSecret) throw new TypeError('OAuth 1 consumer secret is required.');
  const tokenSecret = parameterString(auth.tokenSecret, 'OAuth 1 token secret');
  const normalizedAuth = {
    ...auth,
    consumerKey,
    consumerSecret,
    token: parameterString(auth.token, 'OAuth 1 token'),
    tokenSecret,
    version: parameterString(auth.version === undefined ? '1.0' : auth.version, 'OAuth 1 version'),
    callback: parameterString(auth.callback, 'OAuth 1 callback'),
    verifier: parameterString(auth.verifier, 'OAuth 1 verifier'),
    realm: parameterString(auth.realm, 'OAuth 1 realm')
  };
  return { method, normalizedAuth };
}

function oauthBodyHash(auth, method, signableBody, body) {
  let bodyHash;
  if (auth.includeBodyHash === true && method !== 'PLAINTEXT' && signableBody) {
    const hashName = HASHES[method.includes('-') ? method.slice(method.indexOf('-') + 1) : ''];
    if (hashName && body.bytes !== undefined) bodyHash = createHash(hashName).update(body.bytes).digest('base64');
    else if (hashName && body.bytes === undefined && (body.body == null || body.body === '')) bodyHash = createHash(hashName).update(Buffer.alloc(0)).digest('base64');
  }
  return bodyHash;
}

function withBodyParameters(body, params) {
  const key = Array.isArray(body.params) && !Array.isArray(body.urlencoded) ? 'params' : 'urlencoded';
  return { ...body, [key]: params };
}

function applyOAuthParameters(request, body, oauthParameters, {
  methodName, url, realm, bodyWithoutAuth, queryWithoutAuth,
  addParamsToHeader, disableHeaderEncoding, disableUrlEncoding
}) {
  const headers = normalizeHeaders(request.headers);
  let signedBody = body.body;
  let bodyParams = body.bodyParams;
  let authorization;
  const addToBody = !addParamsToHeader && /^(?:PUT|POST)$/.test(methodName) && body.bodyMode === 'urlencoded';

  if (body.bodyMode === 'urlencoded') {
    bodyParams = addToBody
      ? [...bodyWithoutAuth, ...oauthParameters.map((item) => ({ ...item, system: true }))]
      : bodyWithoutAuth;
    if (isRecord(signedBody)) signedBody = withBodyParameters(signedBody, bodyParams);
    else if (addToBody) signedBody = { mode: 'urlencoded', urlencoded: bodyParams };
  }
  if (addParamsToHeader) {
    authorization = formatAuthorizationHeader(realm, oauthParameters, disableHeaderEncoding);
    headers.Authorization = authorization;
  }
  const queryAuth = addParamsToHeader || addToBody ? [] : oauthParameters;
  const signedUrl = withQuery(url, queryWithoutAuth, queryAuth, disableUrlEncoding);
  return { signedUrl, headers, signedBody, bodyParams, authorization };
}

function signOAuth1(request, auth, options = {}) {
  const url = validateOAuthRequest(request, auth, options);
  const { method, normalizedAuth } = oauthCredentials(auth);
  const timestamp = timestampValue(options.timestamp ?? auth.timestamp);
  const nonce = nonceValue(options.nonce ?? auth.nonce);
  const addEmptyParamsToSign = auth.addEmptyParamsToSign === true;
  const addParamsToHeader = auth.addParamsToHeader === true;
  const disableHeaderEncoding = auth.disableHeaderEncoding === true;
  const disableUrlEncoding = options.disableUrlEncoding === true || request.settings?.disableUrlEncoding === true;
  const body = bodyDetails(request, options);
  const methodName = String(request.method || 'GET').toUpperCase();
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(methodName)) throw new TypeError('OAuth 1 HTTP method is invalid.');

  const initialQuery = parseFormQuery(url.search);
  const queryWithoutAuth = initialQuery.filter(({ key }) => !AUTH_KEYS.has(key.toLowerCase()));
  const bodyWithoutAuth = body.bodyParams.filter(({ key }) => !AUTH_KEYS.has(key.toLowerCase()));
  const signableBody = body.bodyMode !== 'formdata' && body.bodyMode !== 'urlencoded' && body.bodyMode !== 'none';
  const bodyHash = oauthBodyHash(auth, method, signableBody, body);

  const oauthWithoutSignature = buildOAuthParameters(normalizedAuth, { method, value: '' }, timestamp, nonce, bodyHash, addEmptyParamsToSign)
    .filter(({ key }) => key !== 'oauth_signature');
  const signableParameters = [...queryWithoutAuth, ...oauthWithoutSignature, ...bodyWithoutAuth.filter((entry) => !entry.disabled)];
  const baseString = [
    percentEncode(methodName),
    percentEncode(normalizeUrl(url)),
    percentEncode(normalizeParameters(signableParameters))
  ].join('&');
  const signature = signBaseString(baseString, method, normalizedAuth);
  const oauthParameters = [...oauthWithoutSignature, { key: 'oauth_signature', value: signature }];

  const { signedUrl, headers, signedBody, bodyParams, authorization } =
    applyOAuthParameters(request, body, oauthParameters, {
      methodName, url, realm: normalizedAuth.realm, bodyWithoutAuth, queryWithoutAuth,
      addParamsToHeader, disableHeaderEncoding, disableUrlEncoding
    });

  return {
    method: methodName,
    url: signedUrl,
    headers,
    body: signedBody,
    bodyParams,
    authParameters: oauthParameters,
    signature,
    signatureMethod: method,
    signatureBaseString: baseString,
    normalizedParameters: normalizeParameters(signableParameters),
    ...(authorization ? { authorization } : {}),
    ...(bodyHash !== undefined ? { bodyHash } : {})
  };
}

function withQuery(url, existingParameters, addedParameters, disableUrlEncoding) {
  const all = [...existingParameters, ...addedParameters.map(({ key, value }) => ({ key, value }))];
  const next = new URL(url.toString());
  const encoded = disableUrlEncoding
    ? all.map(({ key, value }) => `${key}=${value}`).join('&')
    : encodeFormQuery(all);
  next.search = encoded ? `?${encoded}` : '';
  return next.toString();
}

module.exports = { signOAuth1, percentEncode, normalizeOAuth1Url: normalizeUrl };
