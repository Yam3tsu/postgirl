const test = require('node:test');
const assert = require('node:assert/strict');
const { signEdgeGrid } = require('../backend/edgegrid.cjs');

const auth = {
  accessToken: 'access',
  clientToken: 'client',
  clientSecret: 'secret'
};
const deterministic = { timestamp: '20240102T03:04:05+0000', nonce: 'nonce-123' };

test('EdgeGrid signs a deterministic POST using selected normalized headers and bounded body bytes', () => {
  const signed = signEdgeGrid({
    url: 'https://api.example.test/v1/items?ignored=yes',
    method: 'POST',
    headers: [
      { key: 'Content-Type', value: 'application/json' },
      { key: 'X-Edge', value: '  a\t b\n c  ' },
      { key: 'Authorization', value: 'stale' },
      { key: 'X-Other', value: 'not signed' }
    ],
    body: '{"ok":true}'
  }, {
    ...auth,
    baseURL: 'api.example.test',
    headersToSign: 'content-type, X-Edge, missing'
  }, deterministic);

  assert.equal(signed.method, 'POST');
  assert.equal(signed.url, 'https://api.example.test/v1/items?ignored=yes');
  assert.equal(signed.bodyHash, 'QGLtr3UPuAdOfoPgyQKMlOMkaKi28WFHdDKO8EUVD5M=');
  assert.equal(signed.canonicalRequest, [
    'POST', 'https', 'api.example.test', '/v1/items',
    'content-type:application/json\tx-edge:a b c',
    'QGLtr3UPuAdOfoPgyQKMlOMkaKi28WFHdDKO8EUVD5M=',
    'EG1-HMAC-SHA256 client_token=client;access_token=access;timestamp=20240102T03:04:05+0000;nonce=nonce-123;'
  ].join('\t'));
  assert.equal(signed.signature, 'eD+/yZztIm+sfFVSnLa7VuzOgezc8pb1t7w3Z8lYkfw=');
  assert.equal(signed.authorization, `EG1-HMAC-SHA256 client_token=client;access_token=access;timestamp=${deterministic.timestamp};nonce=${deterministic.nonce};signature=${signed.signature}`);
  assert.equal(signed.headers.Authorization, signed.authorization);
  assert.equal(signed.headers['X-Other'], 'not signed');
  assert.equal(signed.timestamp, deterministic.timestamp);
  assert.equal(signed.nonce, deterministic.nonce);
});

test('EdgeGrid accepts header arrays, preserves duplicate header values, and honors per-auth canonical fields', () => {
  const signed = signEdgeGrid({
    url: 'http://actual.example:8080/a%20b?query=not-in-canonical',
    method: 'post',
    headers: [
      { key: 'X-Signed', value: ' first  value ' },
      { key: 'x-signed', value: 'second' },
      { key: 'X-Disabled', value: 'ignored', disabled: true }
    ],
    body: Buffer.from('abcdef')
  }, {
    ...auth,
    timestamp: deterministic.timestamp,
    nonce: deterministic.nonce,
    baseURL: 'http://canonical.example:9000/ignored-path',
    headersToSign: [' X-SIGNED '],
    maxBodySize: 3
  });

  assert.equal(signed.headers['X-Signed'], ' first  value ,second');
  assert.equal(signed.headers['X-Disabled'], undefined);
  assert.equal(signed.bodyHash, require('node:crypto').createHash('sha256').update('abc').digest('base64'));
  assert.match(signed.canonicalRequest, /^POST\thttp\tcanonical\.example:9000\t\/a%20b\tx-signed:first value ,second\t/);
  assert.doesNotMatch(signed.canonicalRequest, /query=not-in-canonical/);
  assert.match(signed.authorization, /^EG1-HMAC-SHA256 client_token=client;access_token=access;/);
});

test('EdgeGrid skips body hashing for non-POST methods and empty POST bodies', () => {
  const get = signEdgeGrid({ url: 'https://api.example.test/get', method: 'GET', body: 'ignored' }, auth, deterministic);
  const emptyPost = signEdgeGrid({ url: 'https://api.example.test/post', method: 'POST', body: '' }, auth, deterministic);
  assert.equal(get.bodyHash, '');
  assert.equal(emptyPost.bodyHash, '');
  assert.equal(get.canonicalRequest.split('\t')[5], '');
  assert.equal(emptyPost.canonicalRequest.split('\t')[5], '');
});

test('EdgeGrid supports binary views and injected Date timestamp and nonce', () => {
  const view = new Uint8Array([0, 1, 2, 255]);
  const signed = signEdgeGrid({ url: 'https://api.example.test/binary', method: 'POST', body: view }, auth, {
    timestamp: new Date('2024-01-02T03:04:05Z'),
    nonce: 'fixed-nonce'
  });
  assert.equal(signed.timestamp, deterministic.timestamp);
  assert.equal(signed.nonce, 'fixed-nonce');
  assert.equal(signed.bodyHash, require('node:crypto').createHash('sha256').update(Buffer.from([0, 1, 2, 255])).digest('base64'));
  assert.equal(view.join(','), '0,1,2,255');
});

test('EdgeGrid creates valid defaults for timestamp and nonce', () => {
  const signed = signEdgeGrid({ url: 'https://api.example.test/' }, auth);
  assert.match(signed.timestamp, /^\d{8}T\d{2}:\d{2}:\d{2}\+0000$/);
  assert.match(signed.nonce, /^[0-9a-f-]{36}$/i);
  assert.equal(signed.headers.Authorization, signed.authorization);
});

test('EdgeGrid validates request, credential, canonicalization and bound inputs', () => {
  assert.throws(() => signEdgeGrid(null, auth), /request must be an object/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, null), /authorization settings must be an object/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, auth, null), /signing options must be an object/);
  assert.throws(() => signEdgeGrid({ url: '/relative' }, auth), /absolute HTTP\(S\) URL/);
  assert.throws(() => signEdgeGrid({ url: 'ftp://api.example.test' }, auth), /must use HTTP or HTTPS/);
  assert.throws(() => signEdgeGrid({ url: 'https://user:pass@api.example.test' }, auth), /must not contain credentials/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', method: 'bad method' }, auth), /method is invalid/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, accessToken: '' }), /accessToken must be a non-empty string/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, clientToken: 'x'.repeat(16385) }), /clientToken must be a non-empty string/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', body: {} }, auth), /body must be a string/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', headers: 'invalid' }, auth), /headers must be an object/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', headers: { 'bad name': 'x' } }, auth), /Invalid HTTP header name/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, headersToSign: ['x-ok', 1] }), /headersToSign must be/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, baseURL: 'ftp://api.example.test' }), /baseURL must identify an HTTP/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, baseURL: 'https://[invalid' }), /baseURL must contain a valid host/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, nonce: 'bad\nnonce' }), /nonce must be/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, { ...auth, timestamp: 'not-a-timestamp' }), /yyyyMMddTHH:mm:ss\+0000/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test' }, auth, { timestamp: new Date('invalid') }), /valid Date/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', method: 'POST', body: 'x' }, { ...auth, maxBodySize: -1 }), /maxBodySize must be a positive/);
  assert.throws(() => signEdgeGrid({ url: 'https://api.example.test', method: 'POST', body: 'x' }, { ...auth, maxBodySize: 1.5 }), /maxBodySize must be a positive/);
});
