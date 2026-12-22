const test = require('node:test');
const assert = require('node:assert/strict');
const { signAwsV4 } = require('../backend/sigv4.cjs');

const credentials = {
  accessKey: 'AKIDEXAMPLE',
  secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
};

test('AWS documentation fixture produces a deterministic header signature', () => {
  const signed = signAwsV4({
    url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
    method: 'GET'
  }, { ...credentials, service: 'iam', region: 'us-east-1' }, { timestamp: '2015-08-30T12:36:00Z' });

  assert.equal(signed.payloadHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(signed.canonicalRequest, [
    'GET', '/', 'Action=ListUsers&Version=2010-05-08', 'host:iam.amazonaws.com',
    'x-amz-date:20150830T123600Z', '', 'host;x-amz-date',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  ].join('\n'));
  assert.equal(signed.signature, 'dad145687cde2dbf9684236b386711320b5997e4d31b3b5efe762858f46cc755');
  assert.equal(signed.headers.Host, 'iam.amazonaws.com');
  assert.equal(signed.headers['X-Amz-Date'], '20150830T123600Z');
  assert.equal(signed.headers.Authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=host;x-amz-date, Signature=dad145687cde2dbf9684236b386711320b5997e4d31b3b5efe762858f46cc755');
});

test('header signing hashes a string payload, includes session credentials, and canonicalizes duplicate headers', () => {
  const headers = [
    { key: 'Content-Type', value: 'application/json' },
    { key: 'X-Note', value: ' a   b\n c ' },
    { key: 'x-note', value: 'second' },
    { key: 'X-Ignored', value: 'disabled', disabled: true },
    { key: 'Authorization', value: 'stale' },
    { key: 'x-amz-date', value: 'stale' },
    { key: 'x-amz-security-token', value: 'stale' }
  ];
  const signed = signAwsV4({ url: 'https://service.example/path', method: 'POST', headers, body: '{"ok":true}' }, {
    ...credentials, sessionToken: 'temporary'
  }, { timestamp: '2024-01-02T03:04:05Z' });

  assert.equal(signed.payloadHash, '4062edaf750fb8074e7e83e0c9028c94e32468a8b6f1614774328ef045150f93');
  assert.equal(signed.headers['X-Amz-Content-Sha256'], signed.payloadHash);
  assert.equal(signed.headers['X-Amz-Security-Token'], 'temporary');
  assert.equal(signed.headers['X-Amz-Date'], '20240102T030405Z');
  assert.equal(signed.headers['X-Ignored'], undefined);
  assert.equal(signed.headers.Authorization, `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20240102/us-east-1/execute-api/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-note, Signature=${signed.signature}`);
  assert.match(signed.canonicalRequest, /x-note:a b c ,second\n/);
  assert.deepEqual(headers.map((header) => header.value), ['application/json', ' a   b\n c ', 'second', 'disabled', 'stale', 'stale', 'stale']);
});

test('header signing defaults service and region and supports array-buffer views without mutating input', () => {
  const view = new Uint8Array([0, 1, 2, 255]);
  const request = { url: 'https://api.example:8443/a//b', headers: { host: 'wrong.example', 'x-test': ' value\twith\tspaces ' }, body: view };
  const signed = signAwsV4(request, credentials, { timestamp: new Date('2024-01-02T03:04:05Z') });
  assert.equal(signed.method, 'POST');
  assert.equal(signed.headers.Host, 'wrong.example');
  assert.equal(signed.canonicalRequest.split('\n')[1], '/a/b');
  assert.equal(signed.signedHeaders, 'host;x-amz-content-sha256;x-amz-date;x-test');
  assert.equal(signed.stringToSign.split('\n')[2], '20240102/us-east-1/execute-api/aws4_request');
  assert.match(signed.canonicalRequest, /x-test:value with spaces\n/);
  assert.equal(request.headers.host, 'wrong.example');
  assert.equal(request.url, 'https://api.example:8443/a//b');
});

test('pre-signed mode canonicalizes existing query values and places auth fields in the URL', () => {
  const signed = signAwsV4({
    url: 'https://example.amazonaws.com/a//b%20c?z=last&a=hello%20world&a=&X-Amz-Expires=60&X-Amz-Signature=old',
    method: 'GET',
    headers: { Accept: 'application/json', 'X-Amz-Date': 'stale', Authorization: 'stale' }
  }, { ...credentials, sessionToken: 'session/+= token', addAuthDataToQuery: true }, {
    timestamp: '2024-01-02T03:04:05Z', expiresIn: 120
  });
  const url = new URL(signed.url);

  assert.equal(signed.headers.Authorization, undefined);
  assert.equal(signed.headers['X-Amz-Date'], undefined);
  assert.equal(signed.headers.Accept, 'application/json');
  assert.equal(signed.payloadHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKIDEXAMPLE/20240102/us-east-1/execute-api/aws4_request');
  assert.equal(url.searchParams.get('X-Amz-Date'), '20240102T030405Z');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '120');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'accept;host');
  assert.equal(url.searchParams.get('X-Amz-Security-Token'), 'session/+= token');
  assert.equal(url.searchParams.get('X-Amz-Signature'), signed.signature);
  assert.equal(signed.signature, 'ce046261dfae822d527b0ad551b784d6f780e45b1492c96a1fac6f49aa8c34bf');
  assert.equal(signed.canonicalRequest.split('\n')[1], '/a/b%2520c');
  assert.match(signed.canonicalRequest, /X-Amz-Security-Token=session%2F%2B%3D%20token/);
  assert.equal(signed.headers.Host, 'example.amazonaws.com');
});

test('S3 preserves repeated path separators, signs an empty payload hash in header mode, and uses unsigned payload for presigning', () => {
  const headerSigned = signAwsV4({ url: 'https://bucket.s3.amazonaws.com/a//b%20c', method: 'GET' }, {
    ...credentials, service: 's3', region: 'us-east-1'
  }, { timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(headerSigned.canonicalRequest.split('\n')[1], '/a//b%20c');
  assert.equal(headerSigned.headers['X-Amz-Content-Sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

  const querySigned = signAwsV4({ url: 'https://bucket.s3.amazonaws.com/a//b' }, {
    ...credentials, service: 's3', addAuthDataToQuery: true, sessionToken: 's3-token'
  }, { timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(querySigned.payloadHash, 'UNSIGNED-PAYLOAD');
  assert.equal(querySigned.canonicalRequest.split('\n').at(-1), 'UNSIGNED-PAYLOAD');
  assert.equal(new URL(querySigned.url).searchParams.get('X-Amz-Security-Token'), 's3-token');
  assert.equal(new URL(querySigned.url).searchParams.get('X-Amz-Expires'), '86400');

  const repeated = signAwsV4({ url: 'https://bucket.s3.amazonaws.com/object?part=first&part=second' }, {
    ...credentials, service: 's3', addAuthDataToQuery: true
  }, { timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(repeated.canonicalRequest.split('\n')[2].match(/part=/g).length, 1);
});

test('presigned expiration is optional, retained from the URL, and range checked when supplied', () => {
  const base = { url: 'https://service.example/path?X-Amz-Expires=77' };
  const retained = signAwsV4(base, { ...credentials, addAuthDataToQuery: true }, { timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(new URL(retained.url).searchParams.get('X-Amz-Expires'), '77');
  const absent = signAwsV4({ url: 'https://service.example/path' }, { ...credentials, addAuthDataToQuery: true }, { timestamp: '2024-01-02T03:04:05Z' });
  assert.equal(new URL(absent.url).searchParams.has('X-Amz-Expires'), false);
  for (const expiresIn of [0, 604801, 1.5, '60']) {
    assert.throws(() => signAwsV4({ url: 'https://service.example/path' }, { ...credentials, addAuthDataToQuery: true }, { timestamp: '2024-01-02T03:04:05Z', expiresIn }), /expiration must be an integer/);
  }
  assert.doesNotThrow(() => signAwsV4({ url: 'https://service.example/path' }, { ...credentials, addAuthDataToQuery: true }, { timestamp: '2024-01-02T03:04:05Z', expiresIn: 604800 }));
});

test('invalid request, auth, URL, timestamp, body, and headers are rejected', () => {
  assert.throws(() => signAwsV4(null, credentials), /request must be an object/);
  assert.throws(() => signAwsV4({ url: 'https://service.example' }, null), /authorization settings must be an object/);
  assert.throws(() => signAwsV4({ url: '/relative' }, credentials), /absolute URL/);
  assert.throws(() => signAwsV4({ url: 'ftp://service.example' }, credentials), /HTTP or HTTPS/);
  assert.throws(() => signAwsV4({ url: 'https://user:pass@service.example' }, credentials), /must not contain credentials/);
  assert.throws(() => signAwsV4({ url: 'https://service.example' }, credentials, { timestamp: 'not-a-date' }), /valid Date or date string/);
  assert.throws(() => signAwsV4({ url: 'https://service.example', body: { type: 'raw', raw: 'x' } }, credentials), /body must be a string/);
  assert.throws(() => signAwsV4({ url: 'https://service.example', headers: 'bad' }, credentials), /headers must be an object/);
  assert.throws(() => signAwsV4({ url: 'https://service.example', headers: { 'bad name': 'value' } }, credentials), /Invalid HTTP header name/);
});

