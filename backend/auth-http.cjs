const { createHash, createHmac, randomBytes, sign: cryptoSign } = require('node:crypto');

const DIGEST_ALGORITHMS = new Map([
  ['MD5', 'md5'], ['MD5-SESS', 'md5'],
  ['SHA-256', 'sha256'], ['SHA-256-SESS', 'sha256'],
  ['SHA-512-256', 'sha512-256'], ['SHA-512-256-SESS', 'sha512-256']
]);
const JWT_ALGORITHMS = new Map([
  ['HS256', { kind: 'hmac', digest: 'sha256' }], ['HS384', { kind: 'hmac', digest: 'sha384' }], ['HS512', { kind: 'hmac', digest: 'sha512' }],
  ['RS256', { kind: 'rsa', digest: 'sha256' }], ['RS384', { kind: 'rsa', digest: 'sha384' }], ['RS512', { kind: 'rsa', digest: 'sha512' }],
  ['ES256', { kind: 'ecdsa', digest: 'sha256' }], ['ES384', { kind: 'ecdsa', digest: 'sha384' }], ['ES512', { kind: 'ecdsa', digest: 'sha512' }],
  ['PS256', { kind: 'pss', digest: 'sha256' }], ['PS384', { kind: 'pss', digest: 'sha384' }], ['PS512', { kind: 'pss', digest: 'sha512' }]
]);

function readDigestValue(source, index) {
  let result = '';
  if (source[index] === '"') {
    index++;
    while (index < source.length && source[index] !== '"') {
      if (source[index] === '\\' && index + 1 < source.length) index++;
      result += source[index++];
    }
    if (source[index] === '"') index++;
  } else {
    const valueStart = index;
    while (index < source.length && source[index] !== ',') index++;
    result = source.slice(valueStart, index).trim();
  }
  return { result, index };
}

function digestSource(value) {
  const input = String(value || '');
  if (input.length > 16 * 1024) throw new Error('Digest challenge exceeds the 16 KiB limit.');
  const start = input.search(/(?:^|,)\s*Digest\s+/i);
  if (start < 0) return null;
  const source = input.slice(start).replace(/^(?:,\s*)?Digest\s+/i, '');
  return source;
}

function digestParts(value) {
  const source = digestSource(value);
  if (source === null) return null;
  const parameters = {};
  let index = 0;
  while (index < source.length) {
    while (/[\s,]/.test(source[index] || '')) index++;
    const keyStart = index;
    while (/[A-Za-z0-9_-]/.test(source[index] || '')) index++;
    if (keyStart === index) { index++; continue; }
    const key = source.slice(keyStart, index).toLowerCase();
    while (/\s/.test(source[index] || '')) index++;
    if (source[index] !== '=') { while (index < source.length && source[index] !== ',') index++; continue; }
    index++;
    while (/\s/.test(source[index] || '')) index++;
    const { result, index: nextIndex } = readDigestValue(source, index);
    index = nextIndex;
    if (!Object.hasOwn(parameters, key)) parameters[key] = result;
    while (index < source.length && source[index] !== ',') index++;
    if (source[index] === ',') index++;
  }
  return Object.keys(parameters).length ? parameters : null;
}

function findDigestChallenge(value) {
  const header = Array.isArray(value) ? value.join(', ') : String(value || '');
  const parts = digestParts(header);
  return parts && parts.realm != null && parts.nonce != null ? parts : null;
}

function hashDigest(algorithm, value, encoding = 'hex') {
  return createHash(algorithm).update(value).digest(encoding);
}

function digestAlgorithm(challenge) {
  const value = String(challenge.algorithm || 'MD5').trim();
  const normalized = value.toUpperCase();
  const hash = DIGEST_ALGORITHMS.get(normalized);
  if (!hash) throw new Error(`Digest challenge uses unsupported algorithm ${value}.`);
  return { value, hash, session: normalized.endsWith('-SESS') };
}

function quoteAuthValue(value) {
  return `"${String(value).replace(/[\\"\r\n\0]/g, (char) => `\\${char}`)}"`;
}

function digestCredentials(challenge, username, password) {
  if (!challenge || typeof challenge !== 'object' || !challenge.realm || !challenge.nonce) throw new Error('Digest authentication requires a realm and nonce challenge.');
  const user = String(username ?? '');
  const secret = String(password ?? '');
  if (!user) throw new Error('Digest authentication requires a username.');
  const { value: algorithm, hash, session } = digestAlgorithm(challenge);
  return { session, hash, user, secret, algorithm };
}

function selectDigestQop(challenge, qop) {
  const supportedQops = String(challenge.qop || '').split(',').map((item) => item.trim().toLowerCase()).filter((item) => item === 'auth' || item === 'auth-int');
  const requestedQop = String(qop || '').trim().toLowerCase();
  const selectedQop = requestedQop ? (supportedQops.includes(requestedQop) ? requestedQop : null) : (supportedQops.includes('auth') ? 'auth' : supportedQops[0] || '');
  if (requestedQop && !selectedQop) throw new Error('Digest challenge does not support the selected qop.');
  if (challenge.qop && !selectedQop) throw new Error('Digest challenge has no supported qop value.');
  return selectedQop;
}

function formatNonceCount(nonceCount) {
  let count = Number.parseInt(String(nonceCount || '1'), 16);
  if (!Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) count = 1;
  const nc = count.toString(16).padStart(8, '0');
  return nc;
}

function digestEntityHash(verb, uri, selectedQop, body, hash) {
  let ha2Input = `${verb}:${uri}`;
  if (selectedQop === 'auth-int') {
    if (body != null && !Buffer.isBuffer(body) && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      throw new Error('Digest auth-int cannot sign a streamed multipart body. Choose qop auth or use a non-streaming body.');
    }
    const bytes = body == null ? Buffer.alloc(0) : body;
    ha2Input += `:${hashDigest(hash, bytes)}`;
  }
  const ha2 = hashDigest(hash, ha2Input);
  return ha2;
}

function createDigestAuthorization({ challenge, username, password, method, url, body, qop, nonceCount, clientNonce, random = randomBytes }) {
  const { session, hash, user, secret, algorithm } = digestCredentials(challenge, username, password);
  const selectedQop = selectDigestQop(challenge, qop);
  const cnonce = String(clientNonce || random(16).toString('hex'));
  if ((session || selectedQop) && !cnonce) throw new Error('Digest session/qop authentication requires a client nonce.');
  const nc = formatNonceCount(nonceCount);
  const requestUrl = new URL(url);
  const uri = `${requestUrl.pathname || '/'}${requestUrl.search}`;
  const verb = String(method || 'GET').toUpperCase();
  const initialHa1 = hashDigest(hash, `${user}:${challenge.realm}:${secret}`);
  const ha1 = session ? hashDigest(hash, `${initialHa1}:${challenge.nonce}:${cnonce}`) : initialHa1;
  const ha2 = digestEntityHash(verb, uri, selectedQop, body, hash);
  const response = selectedQop
    ? hashDigest(hash, `${ha1}:${challenge.nonce}:${nc}:${cnonce}:${selectedQop}:${ha2}`)
    : hashDigest(hash, `${ha1}:${challenge.nonce}:${ha2}`);
  const fields = [
    `username=${quoteAuthValue(user)}`,
    `realm=${quoteAuthValue(challenge.realm)}`,
    `nonce=${quoteAuthValue(challenge.nonce)}`,
    `uri=${quoteAuthValue(uri)}`
  ];
  if (challenge.opaque != null) fields.push(`opaque=${quoteAuthValue(challenge.opaque)}`);
  if (challenge.algorithm != null) fields.push(`algorithm=${algorithm}`);
  if (selectedQop) fields.push(`qop=${selectedQop}`, `nc=${nc}`, `cnonce=${quoteAuthValue(cnonce)}`);
  else if (session) fields.push(`cnonce=${quoteAuthValue(cnonce)}`);
  fields.push(`response=${quoteAuthValue(response)}`);
  return `Digest ${fields.join(', ')}`;
}

function parseJsonObject(value, label) {
  if (value == null || value === '') return {};
  let parsed;
  try { parsed = typeof value === 'string' ? JSON.parse(value) : value; }
  catch { throw new Error(`JWT ${label} must contain valid JSON.`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`JWT ${label} must be a JSON object.`);
  if (Buffer.byteLength(JSON.stringify(parsed)) > 64 * 1024) throw new Error(`JWT ${label} exceeds the 64 KiB limit.`);
  return parsed;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function createJwtToken(options = {}) {
  const algorithm = String(options.algorithm || 'HS256').toUpperCase();
  const signing = JWT_ALGORITHMS.get(algorithm);
  if (!signing) throw new Error(`JWT uses unsupported algorithm ${algorithm}.`);
  const protectedHeader = parseJsonObject(options.header, 'header');
  const payload = parseJsonObject(options.payload, 'payload');
  const header = { ...protectedHeader, alg: algorithm };
  const encoded = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  let signature;
  if (signing.kind === 'hmac') {
    let secret = String(options.secret || '');
    if (options.isSecretBase64Encoded === true || String(options.isSecretBase64Encoded).toLowerCase() === 'true') {
      if (!secret || !/^[A-Za-z0-9+/]*={0,2}$/.test(secret) || secret.length % 4 === 1) throw new Error('JWT base64 secret is invalid.');
      secret = Buffer.from(secret, 'base64');
    }
    if (!secret || (Buffer.isBuffer(secret) && secret.length === 0)) throw new Error(`JWT requires a secret for ${algorithm}.`);
    signature = createHmac(signing.digest, secret).update(encoded).digest();
  } else {
    const privateKey = String(options.privateKey || '');
    if (!privateKey || Buffer.byteLength(privateKey) > 1024 * 1024) throw new Error(`JWT requires a PEM private key for ${algorithm}.`);
    const signOptions = { key: privateKey };
    if (signing.kind === 'pss') {
      signOptions.padding = require('node:crypto').constants.RSA_PKCS1_PSS_PADDING;
      signOptions.saltLength = require('node:crypto').constants.RSA_PSS_SALTLEN_DIGEST;
    }
    if (signing.kind === 'ecdsa') signOptions.dsaEncoding = 'ieee-p1363';
    try { signature = cryptoSign(signing.digest, Buffer.from(encoded), signOptions); }
    catch { throw new Error(`JWT private key is invalid or cannot sign with ${algorithm}.`); }
  }
  return `${encoded}.${base64url(signature)}`;
}

module.exports = { findDigestChallenge, createDigestAuthorization, parseJsonObject, createJwtToken, DIGEST_ALGORITHMS, JWT_ALGORITHMS };
