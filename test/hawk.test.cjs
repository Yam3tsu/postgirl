'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signHawk } = require('../backend/hawk.cjs');

const CREDENTIALS = {
  authId: 'dh37fgj492je',
  authKey: 'werxhqb98p0x1co0wp3ut1q9h4zwh2zdxp',
  algorithm: 'sha256'
};

test('local Hawk fixture signs the canonical request and replaces stale Authorization', () => {
  const signed = signHawk({
    url: 'https://example.com:8080/resource/1?b=2&a=1',
    method: 'get',
    headers: { Accept: 'application/json', Authorization: 'stale' }
  }, CREDENTIALS, { timestamp: 1353832234, nonce: 'j4h3g2' });

  assert.equal(signed.resource, '/resource/1?b=2&a=1');
  assert.equal(signed.host, 'example.com');
  assert.equal(signed.port, '8080');
  assert.equal(signed.normalized, 'hawk.1.header\n1353832234\nj4h3g2\nGET\n/resource/1?b=2&a=1\nexample.com\n8080\n\n\n');
  assert.equal(signed.mac, 'WrTIy/lry+Xqo/YFjLbUXga1IRcyKVKjPyCtctTmXoo=');
  assert.equal(signed.authorization, 'Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="WrTIy/lry+Xqo/YFjLbUXga1IRcyKVKjPyCtctTmXoo="');
  assert.equal(signed.headers.Authorization, signed.authorization);
  assert.equal(signed.headers.Accept, 'application/json');
  assert.equal(signed.payloadHash, undefined);
});

test('ext line breaks are escaped in the MAC input and Authorization value', () => {
  const signed = signHawk({ url: 'https://example.com/a' }, {
    ...CREDENTIALS, extraData: 'first line\nsecond line'
  }, { timestamp: 10, nonce: 'fixed' });
  assert.match(signed.normalized, /first line\\nsecond line\n/);
  assert.match(signed.authorization, /ext="first line\\nsecond line"/);
  assert.doesNotMatch(signed.authorization, /\n/);
});

test('SHA-256 payload fixture includes normalized content type, ext, app and delegation', () => {
  const signed = signHawk({
    url: 'https://example.com:8080/resource/1?b=2&a=1',
    method: 'get',
    headers: { 'Content-Type': 'Application/JSON; charset=utf-8', Authorization: 'old' },
    body: '{"hello":"hawk"}'
  }, {
    ...CREDENTIALS,
    includePayloadHash: true,
    extraData: 'some-app-data',
    app: 'some-app',
    delegation: 'delegate'
  }, { timestamp: '1353832234', nonce: 'j4h3g2' });

  assert.equal(signed.payloadHash, 'cwBakB8hw6Em0kGCHwEYRlYKLQLbGLUnK5Fm5bR7v3Q=');
  assert.equal(signed.normalized, 'hawk.1.header\n1353832234\nj4h3g2\nGET\n/resource/1?b=2&a=1\nexample.com\n8080\ncwBakB8hw6Em0kGCHwEYRlYKLQLbGLUnK5Fm5bR7v3Q=\nsome-app-data\nsome-app\ndelegate\n');
  assert.equal(signed.mac, 'eclGjKZGxNGl6+tuSZ8SOZrHGeUGOTo5VEzrigYKI1g=');
  assert.equal(signed.authorization, 'Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", hash="cwBakB8hw6Em0kGCHwEYRlYKLQLbGLUnK5Fm5bR7v3Q=", ext="some-app-data", mac="eclGjKZGxNGl6+tuSZ8SOZrHGeUGOTo5VEzrigYKI1g=", app="some-app", dlg="delegate"');
  assert.equal(signed.headers.Authorization, signed.authorization);
});

test('SHA-1 payload fixture hashes byte input with the content type base and default HTTP port', () => {
  const signed = signHawk({
    url: 'http://example.com/resource?x=1',
    method: 'POST',
    headers: [{ key: 'Content-Type', value: 'text/plain; charset=UTF-8' }],
    body: new Uint8Array([0, 1, 2])
  }, { ...CREDENTIALS, algorithm: 'sha1', includePayloadHash: true }, { timestamp: 1234567890, nonce: 'nonce-123' });

  assert.equal(signed.port, '80');
  assert.equal(signed.payloadHash, '+sgOGYjarrfuQUUdvBF1gtTigUI=');
  assert.equal(signed.mac, '5duMvMTrDejs3+H4AFh/ENMXiKE=');
  assert.equal(signed.authorization, 'Hawk id="dh37fgj492je", ts="1234567890", nonce="nonce-123", hash="+sgOGYjarrfuQUUdvBF1gtTigUI=", mac="5duMvMTrDejs3+H4AFh/ENMXiKE="');
});

test('payload hash is optional and empty payloads do not emit a hash', () => {
  const omitted = signHawk({ url: 'https://example.com/a', body: 'payload' }, { ...CREDENTIALS, includePayloadHash: false }, { timestamp: 1, nonce: 'a' });
  const empty = signHawk({ url: 'https://example.com/a', body: '' }, { ...CREDENTIALS, includePayloadHash: true }, { timestamp: 1, nonce: 'a' });
  assert.equal(omitted.payloadHash, undefined);
  assert.equal(empty.payloadHash, undefined);
  assert.doesNotMatch(omitted.authorization, /hash=/);
  assert.doesNotMatch(empty.authorization, /hash=/);
});

test('Hawk defaults timestamp and nonce at runtime and keeps auth input immutable', () => {
  const auth = { ...CREDENTIALS, timestamp: '', nonce: '' };
  const original = { ...auth };
  const signed = signHawk({ url: 'https://example.com' }, auth);
  assert.match(signed.timestamp, /^\d{1,16}$/);
  assert.match(signed.nonce, /^[A-Za-z0-9]{6}$/);
  assert.equal(signed.resource, '/');
  assert.deepEqual(auth, original);
});

test('IPv6 canonical host omits URL brackets', () => {
  const signed = signHawk({ url: 'http://[::1]:8081/test' }, CREDENTIALS, { timestamp: 123, nonce: 'fixed' });
  assert.equal(signed.host, '::1');
  assert.equal(signed.port, '8081');
  assert.match(signed.normalized, /\n::1\n8081\n/);
});

test('Hawk validates request, authorization, timestamp, nonce, body and headers', () => {
  assert.throws(() => signHawk(null, CREDENTIALS), /request must be an object/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, null), /authorization settings must be an object/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, CREDENTIALS, null), /signing options must be an object/);
  assert.throws(() => signHawk({ url: '/relative' }, CREDENTIALS), /absolute HTTP\(S\) URL/);
  assert.throws(() => signHawk({ url: 'ftp://example.com' }, CREDENTIALS), /must use HTTP or HTTPS/);
  assert.throws(() => signHawk({ url: 'https://user:pass@example.com' }, CREDENTIALS), /must not contain credentials/);
  assert.throws(() => signHawk({ url: 'https://example.com', method: 'BAD METHOD' }, CREDENTIALS), /valid HTTP token/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, { ...CREDENTIALS, authId: '' }), /authId is required/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, { ...CREDENTIALS, authKey: '' }), /authKey is required/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, { ...CREDENTIALS, algorithm: 'md5' }), /algorithm must be sha1 or sha256/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, CREDENTIALS, { timestamp: 'now' }), /timestamp must be a non-negative integer/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, CREDENTIALS, { timestamp: -1 }), /timestamp must be a non-negative integer/);
  assert.throws(() => signHawk({ url: 'https://example.com' }, CREDENTIALS, { nonce: 'bad\nnonce' }), /nonce must not contain control line breaks/);
  assert.throws(() => signHawk({ url: 'https://example.com', body: { mode: 'formdata' } }, { ...CREDENTIALS, includePayloadHash: true }), /payload body must be a string/);
  assert.throws(() => signHawk({ url: 'https://example.com', headers: 'bad' }, CREDENTIALS), /headers must be an object/);
  assert.throws(() => signHawk({ url: 'https://example.com', headers: { 'bad name': 'value' } }, CREDENTIALS), /Invalid HTTP header name/);
});
