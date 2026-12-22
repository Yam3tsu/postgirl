const { Cookie, CookieJar } = require('tough-cookie');

const MAX_COOKIE_VALUE_BYTES = 4096;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE = /^[\x21-\x3A\x3C-\x5B\x5D-\x7E]*$/;
const COOKIE_SAME_SITE = new Set(['strict', 'lax', 'none']);

/**
 * Build the script-facing `pm.cookies` adapter.
 *
 * `responseCookies` is a list of tough-cookie Cookies, Cookie JSON-like
 * objects, or Set-Cookie strings. Invalid response entries are ignored, as
 * malformed Set-Cookie headers should not invalidate an otherwise usable
 * response. Jar URLs must be credential-free HTTP(S) URLs. `getAll` accepts
 * only `{ http, secure }`: `http:false` hides HttpOnly cookies and
 * `secure:false` hides Secure cookies. `secure:true` does not override the
 * URL scheme, so a Secure cookie is never exposed for an HTTP URL.
 *
 * Jar methods return Promises when no callback is provided. With a callback,
 * they use Node style `(error, value)` and return undefined.
 */
function createScriptCookieApi({ jar, responseCookies = [] } = {}) {
  if (!(jar instanceof CookieJar)) throw new TypeError('A tough-cookie CookieJar instance is required.');
  if (!Array.isArray(responseCookies)) throw new TypeError('Response cookies must be an array.');

  const responseList = responseCookies.map(normalizeResponseCookie).filter(Boolean);
  const api = Object.freeze({
    get(name) {
      const cookie = findResponseCookie(responseList, name);
      return cookie ? cookie.value : undefined;
    },
    has(name) {
      return Boolean(findResponseCookie(responseList, name));
    },
    one(name) {
      const cookie = findResponseCookie(responseList, name);
      return cookie ? cookie.toJSON() : undefined;
    },
    all() {
      return responseList.map((cookie) => cookie.toJSON());
    },
    toObject() {
      return Object.fromEntries(responseList.map((cookie) => [cookie.key, cookie.value]));
    },
    jar() {
      return jarApi;
    }
  });

  const jarApi = Object.freeze({
    get(url, name, callback) {
      return withCallback(async () => {
        const parsedUrl = parseHttpUrl(url);
        const cookieName = validateCookieName(name);
        const cookies = await getMatchingCookies(jar, parsedUrl);
        return cookies.find((cookie) => cookie.key === cookieName)?.value;
      }, callback);
    },
    getAll(url, options, callback) {
      if (typeof options === 'function') {
        callback = options;
        options = undefined;
      }
      return withCallback(async () => {
        const parsedUrl = parseHttpUrl(url);
        const filters = validateGetAllOptions(options);
        const cookies = await getMatchingCookies(jar, parsedUrl, { http: filters.http });
        return cookies
          .filter((cookie) => filters.secure !== false || cookie.secure !== true)
          .map((cookie) => cookie.toJSON());
      }, callback);
    },
    set(url, cookieOrName, valueOrCallback, callback) {
      let cookieInput;
      if (typeof cookieOrName === 'string') {
        if ((valueOrCallback === undefined || typeof valueOrCallback === 'function') && cookieOrName.includes('=')) {
          cookieInput = cookieOrName;
          if (typeof valueOrCallback === 'function') callback = valueOrCallback;
        } else {
          cookieInput = { key: cookieOrName, value: valueOrCallback };
        }
      } else {
        cookieInput = cookieOrName;
        if (typeof valueOrCallback === 'function') callback = valueOrCallback;
        else if (valueOrCallback !== undefined) {
          return withCallback(async () => { throw new TypeError('Cookie object form does not accept a value argument.'); }, callback);
        }
      }
      return withCallback(async () => {
        const parsedUrl = parseHttpUrl(url);
        const cookie = makeCookie(cookieInput);
        const stored = await jar.setCookie(cookie, parsedUrl.toString());
        return stored ? stored.toJSON() : undefined;
      }, callback);
    },
    unset(url, name, callback) {
      return withCallback(async () => {
        const parsedUrl = parseHttpUrl(url);
        const cookieName = validateCookieName(name);
        const cookies = await getMatchingCookies(jar, parsedUrl, { allPaths: true });
        const matching = cookies.filter((cookie) => cookie.key === cookieName);
        for (const cookie of matching) await removeCookie(jar, cookie);
        return matching.length;
      }, callback);
    },
    clear(url, callback) {
      return withCallback(async () => {
        const parsedUrl = parseHttpUrl(url);
        const cookies = await getMatchingCookies(jar, parsedUrl, { allPaths: true });
        for (const cookie of cookies) await removeCookie(jar, cookie);
        return cookies.length;
      }, callback);
    }
  });

  return api;
}

function normalizeResponseCookie(input) {
  try {
    let cookie;
    if (input instanceof Cookie) cookie = input.clone();
    else if (typeof input === 'string') cookie = Cookie.parse(input);
    else if (input && typeof input === 'object' && !Array.isArray(input)) {
      const key = input.key ?? input.name;
      if (typeof key !== 'string' || !COOKIE_NAME.test(key)) return null;
      const value = input.value == null ? '' : String(input.value);
      if (!isValidCookieValue(value)) return null;
      cookie = new Cookie({
        key,
        value,
        domain: optionalString(input.domain),
        path: optionalString(input.path),
        expires: input.expires == null ? undefined : input.expires,
        secure: input.secure === true,
        httpOnly: input.httpOnly === true,
        sameSite: normalizeSameSite(input.sameSite),
        hostOnly: typeof input.hostOnly === 'boolean' ? input.hostOnly : undefined
      });
    }
    if (!cookie || typeof cookie.key !== 'string' || !COOKIE_NAME.test(cookie.key) || !isValidCookieValue(cookie.value || '')) return null;
    return cookie;
  } catch {
    return null;
  }
}

function findResponseCookie(cookies, name) {
  if (typeof name !== 'string') return undefined;
  return cookies.find((cookie) => cookie.key === name);
}

function parseCookieString(input) {
  const parsed = Cookie.parse(input);
  if (!parsed) throw new TypeError('Cookie string is invalid.');
  validateCookieName(parsed.key);
  if (!isValidCookieValue(parsed.value || '')) throw new TypeError('Cookie value is invalid.');
  if (parsed.domain && typeof parsed.domain === 'string') parsed.domain = parsed.domain.replace(/^\./, '').toLowerCase();
  return parsed;
}

function cookieFields(input) {
  const key = validateCookieName(input.key ?? input.name);
  const value = input.value == null ? '' : String(input.value);
  if (!isValidCookieValue(value)) throw new TypeError('Cookie value is invalid or exceeds 4 KiB.');
  const domain = input.domain == null || input.domain === '' ? null : validateDomain(input.domain);
  const path = input.path == null || input.path === '' ? null : String(input.path);
  if (path != null && (!path.startsWith('/') || /[\r\n\0]/.test(path))) throw new TypeError('Cookie path must start with /.');
  if (input.hostOnly != null && typeof input.hostOnly !== 'boolean') throw new TypeError('Cookie hostOnly must be a boolean.');
  if (input.secure != null && typeof input.secure !== 'boolean') throw new TypeError('Cookie secure must be a boolean.');
  if (input.httpOnly != null && typeof input.httpOnly !== 'boolean') throw new TypeError('Cookie httpOnly must be a boolean.');
  return { key, value, domain, path };
}

function cookieLifetime(input) {
  let expires;
  if (input.expires != null && input.expires !== '' && input.expires !== 'Infinity') {
    expires = input.expires instanceof Date ? input.expires : new Date(input.expires);
    if (!Number.isFinite(expires.getTime())) throw new TypeError('Cookie expiry must be a valid date.');
  } else if (input.expires === 'Infinity') {
    expires = 'Infinity';
  }
  let maxAge;
  if (input.maxAge != null) {
    maxAge = Number(input.maxAge);
    if (!Number.isSafeInteger(maxAge)) throw new TypeError('Cookie maxAge must be a safe integer.');
  }
  return { expires, maxAge };
}

function makeCookie(input) {
  if (typeof input === 'string') {
    return parseCookieString(input);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Cookie must be a string or an object.');

  const { key, value, domain, path } = cookieFields(input);

  const { expires, maxAge } = cookieLifetime(input);

  return new Cookie({
    key,
    value,
    domain,
    hostOnly: domain ? input.hostOnly : undefined,
    path,
    expires,
    maxAge,
    secure: input.secure === true,
    httpOnly: input.httpOnly === true,
    sameSite: normalizeSameSite(input.sameSite)
  });
}

function validateGetAllOptions(options) {
  if (options == null) return { http: true, secure: undefined };
  if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Cookie options must be an object.');
  for (const key of Object.keys(options)) {
    if (!['http', 'secure'].includes(key)) throw new TypeError(`Unsupported cookie option: ${key}`);
    if (typeof options[key] !== 'boolean') throw new TypeError(`Cookie option ${key} must be a boolean.`);
  }
  return { http: options.http !== false, secure: options.secure };
}

async function getMatchingCookies(jar, url, options = {}) {
  return jar.getCookies(url.toString(), {
    http: options.http !== false,
    allPaths: options.allPaths === true
  });
}

async function removeCookie(jar, cookie) {
  await jar.store.removeCookie(cookie.domain, cookie.path, cookie.key);
}

function validateCookieName(value) {
  if (typeof value !== 'string' || !COOKIE_NAME.test(value)) throw new TypeError('Cookie name is invalid.');
  return value;
}

function validateDomain(value) {
  if (typeof value !== 'string' || !value.trim() || /[\s/@?#\0]/.test(value)) throw new TypeError('Cookie domain is invalid.');
  return value.trim().replace(/^\./, '').toLowerCase();
}

function parseHttpUrl(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { throw new TypeError('Cookie URL must be a valid HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Cookie URL must use HTTP or HTTPS and must not contain credentials.');
  }
  return url;
}

function isValidCookieValue(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_COOKIE_VALUE_BYTES && COOKIE_VALUE.test(value);
}

function normalizeSameSite(value) {
  if (value == null || value === '') return undefined;
  const normalized = String(value).toLowerCase();
  if (!COOKIE_SAME_SITE.has(normalized)) throw new TypeError('Cookie SameSite must be Strict, Lax, or None.');
  return normalized;
}

function optionalString(value) {
  return value == null ? undefined : String(value);
}

function withCallback(operation, callback) {
  if (callback != null && typeof callback !== 'function') return Promise.reject(new TypeError('Callback must be a function.'));
  const promise = Promise.resolve().then(operation);
  if (typeof callback !== 'function') return promise;
  promise.then(
    (value) => callback(null, value),
    (error) => callback(error)
  );
  return undefined;
}

module.exports = { createScriptCookieApi };
