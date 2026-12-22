const { Cookie, CookieJar, domainMatch } = require('tough-cookie');

const MAX_COOKIE_VALUE_BYTES = 4096;
const MAX_REQUEST_COOKIE_HEADER_BYTES = 16 * 1024;
const MAX_JAR_COOKIES = 5000;
const SAME_SITE_VALUES = new Set(['strict', 'lax', 'none']);

function createCookieJar(serialized) {
  if (serialized == null) return new CookieJar();
  if (!serialized || typeof serialized !== 'object' || Array.isArray(serialized) || !Array.isArray(serialized.cookies)) {
    throw new TypeError('Cookie jar data has an invalid shape.');
  }
  if (serialized.cookies.length > MAX_JAR_COOKIES) throw new RangeError(`Cookie jar is limited to ${MAX_JAR_COOKIES} cookies.`);
  const jar = CookieJar.deserializeSync(serialized);
  if (!jar || jar.serializeSync().cookies.length > MAX_JAR_COOKIES) throw new RangeError(`Cookie jar is limited to ${MAX_JAR_COOKIES} cookies.`);
  return jar;
}

function serializeCookieJar(jar) {
  const serialized = jar.serializeSync();
  if (serialized.cookies.length > MAX_JAR_COOKIES) throw new RangeError(`Cookie jar is limited to ${MAX_JAR_COOKIES} cookies.`);
  return serialized;
}

function cookieJarChanged(previous, next) {
  const semanticCookies = (serialized) => (serialized?.cookies || []).map((cookie) => {
    const { lastAccessed, ...semantic } = cookie;
    return semantic;
  });
  return JSON.stringify(semanticCookies(previous)) !== JSON.stringify(semanticCookies(next));
}

function requestCookieHeader(jar, url) {
  const parsed = parseHttpUrl(url);
  const header = jar.getCookieStringSync(parsed.toString());
  if (Buffer.byteLength(header) > MAX_REQUEST_COOKIE_HEADER_BYTES) throw new RangeError('Matching cookies exceed the 16 KiB HTTP request header limit.');
  return header;
}

function captureResponseCookies(jar, url, setCookieHeaders) {
  const parsed = parseHttpUrl(url);
  if (!Array.isArray(setCookieHeaders)) return;
  for (const header of setCookieHeaders) {
    if (typeof header !== 'string' || !header || Buffer.byteLength(header) > MAX_COOKIE_VALUE_BYTES) continue;
    try { jar.setCookieSync(header, parsed.toString(), { ignoreError: true }); }
    catch { /* Ignore malformed Set-Cookie fields without failing the HTTP response. */ }
  }
}

function listCookies(jar, domainFilter = '') {
  const filter = String(domainFilter || '').replace(/^\./, '').toLowerCase();
  return serializeCookieJar(jar).cookies
    .filter((cookie) => !cookie.expires || cookie.expires === 'Infinity' || Date.parse(cookie.expires) > Date.now())
    .filter((cookie) => !filter || cookie.domain.toLowerCase() === filter || cookie.domain.toLowerCase().endsWith(`.${filter}`))
    .map((cookie) => ({
      key: cookie.key,
      value: cookie.value,
      domain: cookie.domain,
      hostOnly: cookie.hostOnly !== false,
      path: cookie.path || '/',
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      sameSite: cookie.sameSite || null,
      expires: cookie.expires || null
    }));
}

function cookiePair(input) {
  const key = String(input.key || '').trim();
  const value = input.value == null ? '' : String(input.value);
  if (!key || /[\x00-\x20\x7f()<>@,;:\\"/[\]?={}]/.test(key)) throw new TypeError('Cookie name is invalid.');
  if (/[\x00-\x20\x22\x2c\x3b\x5c\x7f]/.test(value)) throw new TypeError('Cookie value contains a character that must be encoded.');
  if (Buffer.byteLength(value, 'utf8') > MAX_COOKIE_VALUE_BYTES) throw new RangeError('Cookie values are limited to 4 KiB.');
  return { key, value };
}

function cookieAttributes(input) {
  const path = input.path == null || input.path === '' ? '/' : String(input.path);
  if (!path.startsWith('/') || /[\r\n\0]/.test(path)) throw new TypeError('Cookie path must start with /.');
  const sameSite = input.sameSite == null || input.sameSite === '' ? undefined : String(input.sameSite).toLowerCase();
  if (sameSite && !SAME_SITE_VALUES.has(sameSite)) throw new TypeError('SameSite must be Strict, Lax, or None.');
  let expires = 'Infinity';
  if (input.expires) {
    const expiresAt = new Date(input.expires);
    if (!Number.isFinite(expiresAt.getTime())) throw new TypeError('Cookie expiry must be a valid date.');
    expires = expiresAt;
  }
  return { path, sameSite, expires };
}

function upsertCookie(jar, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Cookie data must be an object.');
  const url = parseHttpUrl(input.url);
  const { key, value } = cookiePair(input);
  const { path, sameSite, expires } = cookieAttributes(input);
  const cookie = new Cookie({
    key,
    value,
    path,
    secure: input.secure === true,
    httpOnly: input.httpOnly === true,
    sameSite,
    expires
  });
  if (input.domain && input.hostOnly !== true) {
    const domain = String(input.domain).replace(/^\./, '').toLowerCase();
    if (!domainMatch(url.hostname, domain, true)) throw new TypeError('Cookie domain must match the cookie URL host.');
    cookie.domain = domain;
    cookie.hostOnly = false;
  }
  const serialized = cookie.toString();
  if (!serialized) throw new TypeError('Cookie data is invalid.');
  jar.setCookieSync(serialized, url.toString());
  if (serializeCookieJar(jar).cookies.length > MAX_JAR_COOKIES) throw new RangeError(`Cookie jar is limited to ${MAX_JAR_COOKIES} cookies.`);
  return jar;
}

async function deleteCookie(jar, input) {
  if (!input || typeof input !== 'object') throw new TypeError('Cookie selector must be an object.');
  const domain = String(input.domain || '').replace(/^\./, '').toLowerCase();
  const path = String(input.path || '/');
  const key = String(input.key || '');
  if (!domain || !key || !path.startsWith('/')) throw new TypeError('Cookie domain, path, and name are required.');
  await jar.store.removeCookie(domain, path, key);
  return jar;
}

function parseHttpUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw new TypeError('Cookie URL must be a valid HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Cookie URL must use HTTP or HTTPS and must not contain credentials.');
  }
  return url;
}

module.exports = {
  MAX_COOKIE_VALUE_BYTES,
  MAX_REQUEST_COOKIE_HEADER_BYTES,
  MAX_JAR_COOKIES,
  captureResponseCookies,
  cookieJarChanged,
  createCookieJar,
  deleteCookie,
  listCookies,
  requestCookieHeader,
  serializeCookieJar,
  upsertCookie
};
