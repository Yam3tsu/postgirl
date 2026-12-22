'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createHash,
  createPublicKey,
  createVerify,
  generateKeyPairSync
} = require('node:crypto');
const { signOAuth1, normalizeOAuth1Url, percentEncode } = require('../backend/oauth1.cjs');

const RFC_AUTH = {
  consumerKey: 'dpf43f3p2l4k3l03',
  consumerSecret: 'j49sk3j29djdhsdhjdskdjskidjs9fksdf',
  token: 'nnch976p3hl1dmg',
  tokenSecret: 'dh893hdasih9',
  signatureMethod: 'HMAC-SHA1',
  timestamp: '137131201',
  nonce: 'kllo9940pd9333jh',
  version: '1.0',
  addParamsToHeader: true
};

test('RFC 5849 normalized form example produces the corrected POST HMAC-SHA1 vector', () => {
  const signed = signOAuth1({
    method: 'POST',
    url: 'http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b',
    body: { mode: 'urlencoded', urlencoded: [{ key: 'c2', value: '' }, { key: 'a3', value: '2 q' }] }
  }, {
    consumerKey: '9djdj82h48djs9d2',
    consumerSecret: 'j49sk3j29djd',
    token: 'kkk9d7dh3k39sjv7',
    tokenSecret: 'dh893hdasih9',
    signatureMethod: 'HMAC-SHA1',
    timestamp: '137131201',
    nonce: '7d8f3e4a',
    version: '',
    addParamsToHeader: true
  });

  assert.equal(signed.signature, 'r6/TJjbCOr97/+UU0NsvSne7s5g=');
  assert.equal(signed.signatureBaseString, [
    'POST',
    'http%3A%2F%2Fexample.com%2Frequest',
    'a2%3Dr%2520b%26a3%3D2%2520q%26a3%3Da%26b5%3D%253D%25253D%26c%2540%3D%26c2%3D%26oauth_consumer_key%3D9djdj82h48djs9d2%26oauth_nonce%3D7d8f3e4a%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D137131201%26oauth_token%3Dkkk9d7dh3k39sjv7'
  ].join('&'));
  assert.equal(signed.headers.Authorization, 'OAuth oauth_consumer_key="9djdj82h48djs9d2",oauth_token="kkk9d7dh3k39sjv7",oauth_signature_method="HMAC-SHA1",oauth_timestamp="137131201",oauth_nonce="7d8f3e4a",oauth_signature="r6%2FTJjbCOr97%2F%2BUU0NsvSne7s5g%3D"');
  assert.equal(signed.url, 'http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b');
});

test('HMAC SHA-256 and SHA-512 use the selected digest and normalize method and URL', () => {
  const request = { method: 'patch', url: 'HTTP://API.EXAMPLE:80/path?z=2&a=hello+world#fragment' };
  const sha256 = signOAuth1(request, { ...RFC_AUTH, signatureMethod: 'HMAC-SHA256' }, { nonce: 'fixed', timestamp: '1' });
  const sha512 = signOAuth1(request, { ...RFC_AUTH, signatureMethod: 'HMAC-SHA512' }, { nonce: 'fixed', timestamp: '1' });
  assert.equal(sha256.method, 'PATCH');
  assert.equal(sha256.signature, 'MLZpzvRHf+m72SgcEW67MW2avKYuRucEHPsSIgPAcZA=');
  assert.equal(sha512.signature, 'NTxSyPxTPw46iKjjnHpw0OlfMy5/L/CpONGjXlDnMX3tazmunSQjNZnA2BvAovtrjBeAvxScIBDly2UpNJnvzw==');
  assert.equal(sha256.url, 'http://api.example/path?z=2&a=hello%20world');
  assert.equal(normalizeOAuth1Url(new URL('HTTPS://EXAMPLE.COM:443')), 'https://example.com/');
  assert.equal(percentEncode("a!*'()~ b"), 'a%21%2A%27%28%29~%20b');
  assert.notEqual(sha256.signature, sha512.signature);
});

test('RSA-SHA1, SHA-256, and SHA-512 sign with PEM keys and verify locally', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const publicKeyObject = createPublicKey(publicPem);

  for (const [method, digest] of [['RSA-SHA1', 'sha1'], ['RSA-SHA256', 'sha256'], ['RSA-SHA512', 'sha512']]) {
    const signed = signOAuth1({ url: 'https://rsa.example/resource' }, {
      ...RFC_AUTH, signatureMethod: method, privateKey: privatePem
    }, { timestamp: '5', nonce: 'rsa' });
    const verifier = createVerify(digest);
    verifier.update(signed.signatureBaseString, 'utf8');
    verifier.end();
    assert.equal(verifier.verify(publicKeyObject, signed.signature, 'base64'), true, method);
  }
});

test('PLAINTEXT encodes the consumer and token secrets without depending on the base string', () => {
  const signed = signOAuth1({ url: 'https://plain.example/a?x=1' }, {
    ...RFC_AUTH, signatureMethod: 'PLAINTEXT', consumerSecret: 'c&onsumer%', tokenSecret: 't=secret'
  }, { timestamp: '6', nonce: 'plain' });
  assert.equal(signed.signature, 'c%26onsumer%25&t%3Dsecret');
  assert.equal(signed.authParameters.find(({ key }) => key === 'oauth_signature').value, signed.signature);
});

test('query destination removes prior OAuth parameters and appends signed fields without changing ordinary duplicates', () => {
  const signed = signOAuth1({
    url: 'https://query.example/path?x=1&x=2&oauth_nonce=old&oauth_signature=stale',
    headers: [{ key: 'X-Test', value: 'kept' }, { key: 'Authorization', value: 'old' }]
  }, { ...RFC_AUTH, addParamsToHeader: false }, { timestamp: '7', nonce: 'query' });
  const url = new URL(signed.url);
  assert.deepEqual(url.searchParams.getAll('x'), ['1', '2']);
  assert.equal(url.searchParams.get('oauth_nonce'), 'query');
  assert.equal(url.searchParams.get('oauth_signature'), signed.signature);
  assert.equal(url.searchParams.getAll('oauth_signature').length, 1);
  assert.equal(signed.headers.Authorization, undefined);
  assert.equal(signed.headers['X-Test'], 'kept');
  assert.equal(signed.signatureBaseString.includes('oauth_signature%3D'), false);
});

test('POST and PUT URL-encoded body destinations append auth fields and sign active duplicate body parameters', () => {
  const body = {
    mode: 'urlencoded',
    urlencoded: [
      { key: 'a', value: 'first' }, { key: 'a', value: 'second' },
      { key: 'oauth_token', value: 'stale' }, { key: 'ignored', value: 'x', disabled: true }
    ]
  };
  const signed = signOAuth1({ url: 'https://form.example/path?keep=yes', method: 'POST', body }, {
    ...RFC_AUTH, addParamsToHeader: false
  }, { timestamp: '8', nonce: 'body' });
  assert.equal(new URL(signed.url).searchParams.get('keep'), 'yes');
  assert.equal(new URL(signed.url).searchParams.has('oauth_signature'), false);
  assert.deepEqual(signed.body.urlencoded.slice(0, 3), [
    { key: 'a', value: 'first' }, { key: 'a', value: 'second' }, { key: 'ignored', value: 'x', disabled: true }
  ]);
  assert.equal(signed.body.urlencoded.at(-1).key, 'oauth_signature');
  assert.equal(signed.bodyParams.at(-1).system, true);
  assert.equal(signed.normalizedParameters.includes('a=first'), true);
  assert.equal(signed.normalizedParameters.includes('a=second'), true);
  assert.equal(signed.normalizedParameters.includes('ignored=x'), false);
  assert.equal(signed.normalizedParameters.includes('oauth_token%3Dstale'), false);

  const put = signOAuth1({ url: 'https://form.example/path', method: 'PUT', body: { mode: 'urlencoded', params: [] } }, {
    ...RFC_AUTH, addParamsToHeader: false
  }, { timestamp: '9', nonce: 'put' });
  assert.equal(put.body.params.at(-1).key, 'oauth_signature');
});

test('query destination handles URL-encoded body for non-POST methods and protocol URL encoding override', () => {
  const signed = signOAuth1({
    url: 'https://query.example/path?old=a%20b', method: 'PATCH',
    body: { mode: 'urlencoded', urlencoded: [{ key: 'x', value: 'body value' }] }
  }, { ...RFC_AUTH, addParamsToHeader: false }, { timestamp: '10', nonce: 'patch' });
  const query = new URL(signed.url).searchParams;
  assert.equal(query.get('oauth_signature'), signed.signature);
  assert.equal(query.get('old'), 'a b');
  assert.equal(signed.body.urlencoded.length, 1);

  const legacy = signOAuth1({ url: 'https://query.example/path?x=hello%20world' }, {
    ...RFC_AUTH, addParamsToHeader: false
  }, { timestamp: '11', nonce: 'raw', disableUrlEncoding: true });
  assert.match(legacy.url, /x=hello%20world&oauth_consumer_key=/);
});

test('header output supports realm, callback, verifier, empty signing fields, and raw header encoding', () => {
  const signed = signOAuth1({ url: 'https://header.example/path' }, {
    ...RFC_AUTH,
    token: '',
    callback: 'https://client.example/callback?a=1&b=2',
    verifier: 'v/+',
    realm: 'my realm',
    addEmptyParamsToSign: true,
    disableHeaderEncoding: true
  }, { timestamp: '12', nonce: 'header' });
  assert.match(signed.authorization, /^OAuth realm="my realm",oauth_consumer_key=/);
  assert.match(signed.authorization, /oauth_callback="https:\/\/client\.example\/callback\?a=1&b=2"/);
  assert.match(signed.authorization, /oauth_verifier="v\/\+"/);
  assert.equal(signed.authorization.includes('oauth_token='), false);
  assert.equal(signed.normalizedParameters.includes('oauth_token='), true);
  assert.equal(signed.normalizedParameters.includes('oauth_callback%3D'), false);
  assert.equal(signed.authParameters.some(({ key }) => key === 'oauth_callback'), true);
});

test('optional body hash uses selected digest and is omitted for URL-encoded and multipart bodies', () => {
  const bytes = Buffer.from('{"hello":"world"}', 'utf8');
  const expectedSha256 = createHash('sha256').update(bytes).digest('base64');
  const raw = signOAuth1({ url: 'https://hash.example/path', method: 'POST', bodyMode: 'raw', body: bytes }, {
    ...RFC_AUTH, signatureMethod: 'HMAC-SHA256', includeBodyHash: true
  }, { timestamp: '13', nonce: 'hash' });
  assert.equal(raw.bodyHash, expectedSha256);
  assert.equal(raw.authParameters.find(({ key }) => key === 'oauth_body_hash').value, expectedSha256);

  const empty = signOAuth1({ url: 'https://hash.example/path', bodyMode: 'raw' }, {
    ...RFC_AUTH, includeBodyHash: true
  }, { timestamp: '14', nonce: 'empty' });
  assert.equal(empty.bodyHash, createHash('sha1').update(Buffer.alloc(0)).digest('base64'));

  const form = signOAuth1({ url: 'https://hash.example/path', body: { mode: 'urlencoded', urlencoded: [] } }, {
    ...RFC_AUTH, includeBodyHash: true
  }, { timestamp: '15', nonce: 'form' });
  const multipart = signOAuth1({ url: 'https://hash.example/path', bodyMode: 'formdata', body: Buffer.from('multipart') }, {
    ...RFC_AUTH, includeBodyHash: true
  }, { timestamp: '16', nonce: 'multipart' });
  assert.equal(form.bodyHash, undefined);
  assert.equal(multipart.bodyHash, undefined);
});

test('signer does not mutate request, headers, or URL-encoded body inputs', () => {
  const request = {
    url: 'https://immutable.example/path?x=1',
    headers: [{ key: 'X-Test', value: 'original' }],
    body: { mode: 'urlencoded', urlencoded: [{ key: 'a', value: 'b' }] }
  };
  const original = structuredClone(request);
  signOAuth1(request, RFC_AUTH, { timestamp: '17', nonce: 'immutable' });
  assert.deepEqual(request, original);
});

test('input validation rejects malformed request, credentials, body, timestamp, method, and RSA key', () => {
  assert.throws(() => signOAuth1(null, RFC_AUTH), /request must be an object/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, null), /authorization settings must be an object/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, RFC_AUTH, []), /options must be an object/);
  assert.throws(() => signOAuth1({ url: '/relative' }, RFC_AUTH), /absolute URL/);
  assert.throws(() => signOAuth1({ url: 'ftp://example.test' }, RFC_AUTH), /HTTP or HTTPS/);
  assert.throws(() => signOAuth1({ url: 'https://user:pass@example.test' }, RFC_AUTH), /must not contain credentials/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, consumerKey: '' }), /consumer key is required/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, consumerSecret: '' }), /consumer secret is required/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, signatureMethod: 'HMAC-MD5' }), /unsupported/);
  assert.throws(() => signOAuth1({ url: 'https://example.test', method: 'BAD METHOD' }, RFC_AUTH), /HTTP method is invalid/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, RFC_AUTH, { timestamp: 'yesterday' }), /Unix seconds/);
  assert.throws(() => signOAuth1({ url: 'https://example.test', bodyMode: 'urlencoded', bodyParams: 'bad' }, RFC_AUTH), /URL-encoded body/);
  assert.throws(() => signOAuth1({ url: 'https://example.test', bodyBytes: {} }, RFC_AUTH), /bodyBytes must/);
  assert.throws(() => signOAuth1({ url: 'https://example.test', headers: 'bad' }, RFC_AUTH), /headers must/);
  assert.throws(() => signOAuth1({ url: 'https://example.test', headers: { 'bad name': 'x' } }, RFC_AUTH), /Invalid HTTP header/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, signatureMethod: 'RSA-SHA256' }), /PEM-encoded private key/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, signatureMethod: 'RSA-SHA256', privateKey: '-----BEGIN PRIVATE KEY-----bad-----END PRIVATE KEY-----' }), /could not be loaded/);
  assert.throws(() => signOAuth1({ url: 'https://example.test' }, { ...RFC_AUTH, nonce: 'bad\r\nnonce' }), /nonce is invalid/);
});
