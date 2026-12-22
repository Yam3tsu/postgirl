const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_COOKIE_VALUE_BYTES,
  MAX_JAR_COOKIES,
  MAX_REQUEST_COOKIE_HEADER_BYTES,
  captureResponseCookies,
  cookieJarChanged,
  createCookieJar,
  deleteCookie,
  listCookies,
  requestCookieHeader,
  serializeCookieJar,
  upsertCookie
} = require('../backend/cookie-jar.cjs');

test('cookie jar captures response cookies and matches domain, path, secure and expiry rules', () => {
  const jar = createCookieJar();
  captureResponseCookies(jar, 'https://api.example.test/auth/login', [
    'session=secret-value; HttpOnly; Secure; SameSite=Lax; Path=/auth',
    'shared=yes; Domain=example.test; Path=/',
    'bad=expired; Max-Age=0; Path=/',
    'invalid cookie field'
  ]);

  assert.equal(requestCookieHeader(jar, 'https://api.example.test/auth/me'), 'session=secret-value; shared=yes');
  assert.equal(requestCookieHeader(jar, 'https://api.example.test/other'), 'shared=yes');
  assert.equal(requestCookieHeader(jar, 'http://api.example.test/auth/me'), 'shared=yes');
  assert.equal(requestCookieHeader(jar, 'https://sub.example.test/'), 'shared=yes');
  assert.deepEqual(listCookies(jar).map(({ key, value, hostOnly, path, secure, httpOnly, sameSite }) => ({ key, value, hostOnly, path, secure, httpOnly, sameSite })), [
    { key: 'session', value: 'secret-value', hostOnly: true, path: '/auth', secure: true, httpOnly: true, sameSite: 'lax' },
    { key: 'shared', value: 'yes', hostOnly: false, path: '/', secure: false, httpOnly: false, sameSite: null }
  ]);
  assert.deepEqual(listCookies(jar, 'example.test').map((cookie) => cookie.key), ['session', 'shared']);
  assert.deepEqual(listCookies(jar, 'elsewhere.test'), []);
});

test('cookie manager upserts, replaces, filters and deletes exact cookie keys', async () => {
  const jar = createCookieJar();
  upsertCookie(jar, { url: 'https://api.example.test/v1/me', key: 'theme', value: 'light', path: '/' });
  upsertCookie(jar, { url: 'https://api.example.test/v1/me', key: 'theme', value: 'dark', path: '/' });
  upsertCookie(jar, { url: 'https://api.example.test/v1/me', domain: 'example.test', hostOnly: false, key: 'shared', value: '1' });
  assert.equal(requestCookieHeader(jar, 'https://api.example.test/'), 'theme=dark; shared=1');
  assert.equal(requestCookieHeader(jar, 'https://child.example.test/'), 'shared=1');
  await deleteCookie(jar, { domain: 'api.example.test', path: '/', key: 'theme' });
  assert.deepEqual(listCookies(jar).map((cookie) => cookie.key), ['shared']);
  await deleteCookie(jar, { domain: 'example.test', path: '/', key: 'shared' });
  assert.deepEqual(listCookies(jar), []);
});

test('cookie jar validates manager inputs, serialized data and request header bounds', async () => {
  const invalid = [
    [{ url: 'file:///tmp/a', key: 'a', value: 'b' }, /HTTP or HTTPS/i],
    [{ url: 'this is not a URL', key: 'a', value: 'b' }, /valid HTTP or HTTPS/i],
    [{ url: 'https://user:pass@example.test/', key: 'a', value: 'b' }, /must not contain credentials/i],
    [{ url: 'https://example.test/', key: '', value: 'b' }, /name is invalid/i],
    [{ url: 'https://example.test/', key: 'bad name', value: 'b' }, /name is invalid/i],
    [{ url: 'https://example.test/', key: 'a', value: 'x'.repeat(MAX_COOKIE_VALUE_BYTES + 1) }, /4 KiB/i],
    [{ url: 'https://example.test/', key: 'a', value: 'space value' }, /must be encoded/i],
    [{ url: 'https://example.test/', key: 'a', value: 'b', path: 'no-leading-slash' }, /path must start/i],
    [{ url: 'https://example.test/', key: 'a', value: 'b', path: '/\n' }, /path must start/i],
    [{ url: 'https://example.test/', key: 'a', value: 'b', sameSite: 'none-ish' }, /SameSite/i],
    [{ url: 'https://example.test/', domain: 'other.test', hostOnly: false, key: 'a', value: 'b' }, /domain must match/i],
    [{ url: 'https://example.test/', key: 'a', value: 'b', expires: 'invalid' }, /valid date/i]
  ];
  for (const [input, message] of invalid) assert.throws(() => upsertCookie(createCookieJar(), input), message);
  assert.throws(() => upsertCookie(createCookieJar(), null), /object/i);
  assert.throws(() => createCookieJar([]), /invalid shape/i);
  assert.throws(() => createCookieJar({ cookies: Array(MAX_JAR_COOKIES + 1).fill({}) }), /limited/i);
  assert.throws(() => serializeCookieJar({ serializeSync: () => ({ cookies: Array(MAX_JAR_COOKIES + 1) }) }), /limited/i);
  await assert.rejects(deleteCookie(createCookieJar(), {}), /domain, path, and name/i);
  assert.throws(() => requestCookieHeader(createCookieJar(), 'ftp://example.test/'), /HTTP or HTTPS/i);

  const jar = createCookieJar();
  for (let index = 0; index < 5; index++) upsertCookie(jar, { url: 'https://large.example.test/', key: `k${index}`, value: 'x'.repeat(3500) });
  assert.ok(MAX_REQUEST_COOKIE_HEADER_BYTES < 5 * 3500);
  assert.throws(() => requestCookieHeader(jar, 'https://large.example.test/'), /16 KiB/i);
  captureResponseCookies(createCookieJar(), 'https://example.test/', ['a='.padEnd(MAX_COOKIE_VALUE_BYTES + 2, 'x')]);
  assert.throws(() => requestCookieHeader(createCookieJar(), 'not a URL'), /valid HTTP or HTTPS/i);
});

test('cookie jar semantic comparison ignores access timestamps and detects changes', () => {
  const jar = createCookieJar();
  const initial = serializeCookieJar(jar);
  const accessed = structuredClone(initial);
  accessed.cookies.push({ key: 'a', value: 'one', domain: 'example.test', path: '/', lastAccessed: '2025-01-01T00:00:00.000Z' });
  const reaccessed = structuredClone(accessed);
  reaccessed.cookies[0].lastAccessed = '2026-01-01T00:00:00.000Z';
  assert.equal(cookieJarChanged(accessed, reaccessed), false);
  reaccessed.cookies[0].value = 'two';
  assert.equal(cookieJarChanged(accessed, reaccessed), true);
  captureResponseCookies(jar, 'https://example.test/', 'not an array');
});
