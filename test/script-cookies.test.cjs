const test = require('node:test');
const assert = require('node:assert/strict');
const { CookieJar } = require('tough-cookie');
const { createScriptCookieApi } = require('../backend/script-cookies.cjs');

test('response CookieList exposes value lookup, membership, one, all and a safe object', () => {
  const jar = new CookieJar();
  const api = createScriptCookieApi({
    jar,
    responseCookies: [
      'session=abc; Path=/; HttpOnly',
      { name: 'theme', value: 'dark' },
      { key: 'session', value: 'newer' },
      'invalid cookie field',
      { key: '__proto__', value: 'ordinary-data' },
      { key: 'bad name', value: 'ignored' }
    ]
  });

  assert.equal(api.get('session'), 'abc');
  assert.equal(api.get('missing'), undefined);
  assert.equal(api.has('theme'), true);
  assert.equal(api.has('missing'), false);
  assert.equal(api.one('theme').key, 'theme');
  assert.equal(api.one('theme').value, 'dark');
  assert.equal(api.one('missing'), undefined);
  assert.deepEqual(api.all().map(({ key, value }) => ({ key, value })), [
    { key: 'session', value: 'abc' },
    { key: 'theme', value: 'dark' },
    { key: 'session', value: 'newer' },
    { key: '__proto__', value: 'ordinary-data' }
  ]);
  const object = api.toObject();
  assert.equal(Object.getPrototypeOf(object), Object.prototype);
  assert.equal(object.session, 'newer');
  assert.equal(object.__proto__, 'ordinary-data');
  assert.equal(api.jar(), api.jar());
});

test('script jar supports Promise set/get/getAll/unset/clear and bounded http/secure filters', async () => {
  const jar = new CookieJar();
  const api = createScriptCookieApi({ jar });
  const cookies = api.jar();

  await cookies.set('https://api.example.test/v1/login', {
    key: 'session', value: 'secret', path: '/v1', httpOnly: true, secure: true
  });
  await cookies.set('https://api.example.test/v1/login', 'theme', 'dark');
  await cookies.set('https://api.example.test/v1/login', 'wide', 'yes');
  await cookies.set('https://api.example.test/v1/login', 'shared=yes; Domain=example.test; Path=/');

  assert.equal(await cookies.get('https://api.example.test/v1/me', 'session'), 'secret');
  assert.equal(await cookies.get('https://api.example.test/other', 'session'), undefined);
  assert.equal(await cookies.get('https://api.example.test/v1/me', 'theme'), 'dark');
  assert.deepEqual((await cookies.getAll('https://api.example.test/v1/me')).map(({ key }) => key).sort(), ['session', 'shared', 'theme', 'wide']);
  assert.deepEqual((await cookies.getAll('https://api.example.test/v1/me', { http: false })).map(({ key }) => key).sort(), ['shared', 'theme', 'wide']);
  assert.deepEqual((await cookies.getAll('https://api.example.test/v1/me', { secure: false })).map(({ key }) => key).sort(), ['shared', 'theme', 'wide']);
  assert.deepEqual((await cookies.getAll('http://api.example.test/v1/me', { secure: true })).map(({ key }) => key).sort(), ['shared', 'theme', 'wide']);
  assert.equal(await cookies.unset('https://api.example.test/v1/me', 'session'), 1);
  assert.equal(await cookies.get('https://api.example.test/v1/me', 'session'), undefined);
  assert.equal(await cookies.clear('https://api.example.test/v1/me'), 3);
  assert.deepEqual(await cookies.getAll('https://api.example.test/v1/me'), []);
});

test('script jar accepts raw Set-Cookie and callback overloads with Node-style errors', async () => {
  const api = createScriptCookieApi({ jar: new CookieJar() });
  const cookies = api.jar();

  await new Promise((resolve, reject) => {
    cookies.set('https://callback.example.test/a', { key: 'first', value: '1' }, (error, cookie) => {
      if (error) return reject(error);
      assert.equal(cookie.key, 'first');
      resolve();
    });
  });
  await new Promise((resolve, reject) => {
    cookies.set('https://callback.example.test/a', 'raw=value; Path=/; HttpOnly', (error, cookie) => {
      if (error) return reject(error);
      assert.equal(cookie.key, 'raw');
      resolve();
    });
  });
  const callbackResult = await new Promise((resolve, reject) => {
    cookies.get('https://callback.example.test/a', 'raw', (error, value) => error ? reject(error) : resolve(value));
  });
  assert.equal(callbackResult, 'value');
  const all = await new Promise((resolve, reject) => {
    cookies.getAll('https://callback.example.test/a', { http: false }, (error, result) => error ? reject(error) : resolve(result));
  });
  assert.deepEqual(all.map(({ key }) => key), ['first']);

  const callbackError = await new Promise((resolve) => {
    cookies.get('file:///tmp/a', 'x', (error) => resolve(error));
  });
  assert.match(callbackError.message, /HTTP or HTTPS/i);
});

test('script cookie API validates jar, URL, names, values, options and cookie attributes', async () => {
  assert.throws(() => createScriptCookieApi({ jar: {} }), /CookieJar instance/i);
  assert.throws(() => createScriptCookieApi({ jar: new CookieJar(), responseCookies: {} }), /array/i);

  const cookies = createScriptCookieApi({ jar: new CookieJar() }).jar();
  for (const url of ['not a URL', 'file:///tmp/a', 'https://user:pass@example.test/']) {
    await assert.rejects(cookies.get(url, 'x'), /HTTP or HTTPS/i);
  }
  for (const name of ['', 'bad name', 'a=b', '☃']) {
    await assert.rejects(cookies.get('https://example.test/', name), /name is invalid/i);
  }
  await assert.rejects(cookies.set('https://example.test/', 'bad name', 'value'), /name is invalid/i);
  await assert.rejects(cookies.set('https://example.test/', 'ok', 'space value'), /value is invalid/i);
  await assert.rejects(cookies.set('https://example.test/', { key: 'x', value: 'x'.repeat(4097) }), /4 KiB/i);
  await assert.rejects(cookies.set('https://example.test/', { key: 'x', value: 'v', path: 'relative' }), /path must start/i);
  await assert.rejects(cookies.set('https://example.test/', { key: 'x', value: 'v', domain: 'other.test' }), /domain/i);
  await assert.rejects(cookies.set('https://example.test/', { key: 'x', value: 'v', sameSite: 'unknown' }), /SameSite/i);
  await assert.rejects(cookies.getAll('https://example.test/', { secure: 'yes' }), /must be a boolean/i);
  await assert.rejects(cookies.getAll('https://example.test/', { allPaths: true }), /Unsupported cookie option/i);
  await assert.rejects(cookies.set('https://example.test/', { key: 'x', value: 'v' }, 'extra'), /does not accept/i);
  await assert.rejects(cookies.get('https://example.test/', 'x', 'callback'), /Callback must be a function/i);
});
