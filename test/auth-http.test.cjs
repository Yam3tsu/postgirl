const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { findDigestChallenge, createDigestAuthorization, createJwtToken, parseJsonObject } = require('../backend/auth-http.cjs');

test('Digest challenge parser handles multiple schemes, quoted commas, escapes, and bounded input', () => {
  const challenge = findDigestChallenge('Basic realm="fallback", Digest realm="test, realm", nonce="n\\"1", qop="auth,auth-int", opaque="o"');
  assert.deepEqual(challenge, { realm: 'test, realm', nonce: 'n"1', qop: 'auth,auth-int', opaque: 'o' });
  assert.equal(findDigestChallenge('Bearer abc'), null);
  assert.throws(() => findDigestChallenge(`Digest ${'a'.repeat(17 * 1024)}`), /16 KiB/);
});

test('Digest authorization matches the RFC 2617 MD5 qop=auth vector', () => {
  const authorization = createDigestAuthorization({
    challenge: { realm: 'testrealm@host.com', nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093', qop: 'auth', opaque: '5ccc069c403ebaf9f0171e9517f40e41' },
    username: 'Mufasa', password: 'Circle Of Life', method: 'GET', url: 'http://www.example.com/dir/index.html',
    nonceCount: '00000001', clientNonce: '0a4f113b'
  });
  assert.equal(authorization, 'Digest username="Mufasa", realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", uri="/dir/index.html", opaque="5ccc069c403ebaf9f0171e9517f40e41", qop=auth, nc=00000001, cnonce="0a4f113b", response="6629fae49393a05397450978507c4ef1"');
});

test('Digest supports auth-int and session algorithms and rejects unsupported challenge choices', () => {
  const authInt = createDigestAuthorization({
    challenge: { realm: 'r', nonce: 'n', algorithm: 'SHA-256', qop: 'auth-int' }, username: 'u', password: 'p',
    method: 'POST', url: 'https://api.test/a?x=1', body: Buffer.from('payload'), nonceCount: '2', clientNonce: 'fixed'
  });
  const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const ha1 = hash('u:r:p');
  const ha2 = hash(`POST:/a?x=1:${hash('payload')}`);
  const expected = hash(`${ha1}:n:00000002:fixed:auth-int:${ha2}`);
  assert.match(authInt, new RegExp(`qop=auth-int, nc=00000002, cnonce="fixed", response="${expected}"`));
  const session = createDigestAuthorization({
    challenge: { realm: 'r', nonce: 'n', algorithm: 'MD5-sess' }, username: 'u', password: 'p', method: 'GET', url: 'http://api.test/', clientNonce: 'c'
  });
  assert.match(session, /algorithm=MD5-sess/);
  assert.match(session, /cnonce="c"/);
  assert.throws(() => createDigestAuthorization({ challenge: { realm: 'r', nonce: 'n', algorithm: 'SHA-1' }, username: 'u', method: 'GET', url: 'http://api.test' }), /unsupported algorithm/);
  assert.throws(() => createDigestAuthorization({ challenge: { realm: 'r', nonce: 'n', qop: 'auth' }, username: 'u', method: 'GET', url: 'http://api.test', clientNonce: 'c', qop: 'auth-int' }), /does not support/);
  assert.throws(() => createDigestAuthorization({ challenge: { realm: 'r', nonce: 'n', qop: 'auth-int' }, username: 'u', method: 'POST', url: 'http://api.test', body: new FormData() }), /streamed multipart/);
});

test('JWT HS256 creates an interoperable compact token and can decode a Base64 secret', () => {
  const token = createJwtToken({ algorithm: 'HS256', secret: 'secret', header: { typ: 'JWT', alg: 'HS512' }, payload: { sub: 'user-1', role: 'reader' } });
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(encodedHeader, 'base64url')), { typ: 'JWT', alg: 'HS256' });
  assert.deepEqual(JSON.parse(Buffer.from(encodedPayload, 'base64url')), { sub: 'user-1', role: 'reader' });
  const expected = crypto.createHmac('sha256', 'secret').update(`${encodedHeader}.${encodedPayload}`).digest('base64url');
  assert.equal(encodedSignature, expected);
  const b64 = createJwtToken({ algorithm: 'HS256', secret: Buffer.from('secret').toString('base64'), isSecretBase64Encoded: true, payload: '{}' });
  assert.equal(b64.split('.')[2], crypto.createHmac('sha256', 'secret').update(b64.split('.').slice(0, 2).join('.')).digest('base64url'));
  assert.throws(() => createJwtToken({ algorithm: 'HS256', payload: '{}' }), /requires a secret/);
});

test('JWT signs asymmetric algorithms and validates key and JSON input', () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const algorithm of ['RS256', 'PS256']) {
    const token = createJwtToken({ algorithm, privateKey: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }), payload: { sub: 'a' } });
    const parts = token.split('.');
    const valid = crypto.verify(algorithm === 'PS256' ? 'sha256' : 'sha256', Buffer.from(parts.slice(0, 2).join('.')), {
      key: rsa.publicKey,
      ...(algorithm === 'PS256' ? { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST } : {})
    }, Buffer.from(parts[2], 'base64url'));
    assert.equal(valid, true, algorithm);
  }
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const token = createJwtToken({ algorithm: 'ES256', privateKey: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }), payload: {} });
  const parts = token.split('.');
  assert.equal(crypto.verify('sha256', Buffer.from(parts.slice(0, 2).join('.')), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url')), true);
  assert.throws(() => createJwtToken({ algorithm: 'none', payload: {} }), /unsupported algorithm/);
  assert.throws(() => createJwtToken({ algorithm: 'RS256', privateKey: 'not a key', payload: {} }), /private key is invalid/);
  assert.throws(() => createJwtToken({ algorithm: 'HS256', secret: 's', payload: '[]' }), /must be a JSON object/);
  assert.throws(() => parseJsonObject('{', 'payload'), /valid JSON/);
});
