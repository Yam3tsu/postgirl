'use strict';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;
const FORBIDDEN_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
const { generateJavaScriptSnippet } = require('./codegen-js.cjs');
const { generatePythonGoSnippet } = require('./codegen-python-go.cjs');
const { generateCliLanguageSnippet } = require('./codegen-cli.cjs');
const { generateCompiledLanguageSnippet } = require('./codegen-compiled.cjs');
const { generateDartPhpSnippet } = require('./codegen-dart-php.cjs');
const { generateOtherLanguageSnippet } = require('./codegen-other-langs.cjs');
const { createJwtToken } = require('./auth-http.cjs');

const CODEGEN_TARGETS = Object.freeze([
  { id: 'curl.posix', label: 'cURL · POSIX', language: 'curl', variant: 'cURL' },
  { id: 'curl.powershell', label: 'cURL · PowerShell', language: 'curl', variant: 'cURL' },
  { id: 'csharp.httpclient', label: 'C# · HttpClient', language: 'csharp', variant: 'HttpClient' },
  { id: 'csharp.restsharp', label: 'C# · RestSharp', language: 'csharp', variant: 'RestSharp' },
  { id: 'dart.dio', label: 'Dart · dio', language: 'dart', variant: 'dio' },
  { id: 'dart.http', label: 'Dart · http', language: 'dart', variant: 'http' },
  { id: 'go.native', label: 'Go · Native', language: 'go', variant: 'Native' },
  { id: 'http.http', label: 'HTTP · HTTP message', language: 'http', variant: 'HTTP' },
  { id: 'java.okhttp', label: 'Java · OkHttp', language: 'java', variant: 'OkHttp' },
  { id: 'java.unirest', label: 'Java · Unirest', language: 'java', variant: 'Unirest' },
  ...['Fetch', 'XHR', 'jQuery'].map((variant) => ({ id: `javascript.${variant.toLowerCase()}`, label: `JavaScript · ${variant}`, language: 'javascript', variant })),
  { id: 'kotlin.okhttp', label: 'Kotlin · Okhttp', language: 'kotlin', variant: 'Okhttp' },
  { id: 'c.libcurl', label: 'C · libcurl', language: 'c', variant: 'libcurl' },
  ...['Axios', 'Native', 'Request', 'Unirest'].map((variant) => ({ id: `nodejs.${variant.toLowerCase()}`, label: `Node.js · ${variant}`, language: 'nodejs', variant })),
  { id: 'objective-c.nsurlsession', label: 'Objective-C · NSURLSession', language: 'objective-c', variant: 'NSURLSession' },
  { id: 'ocaml.cohttp', label: 'OCaml · Cohttp', language: 'ocaml', variant: 'Cohttp' },
  { id: 'php.curl', label: 'PHP · cURL', language: 'php', variant: 'cURL' },
  { id: 'php.guzzle', label: 'PHP · Guzzle', language: 'php', variant: 'Guzzle' },
  { id: 'php.http-request2', label: 'PHP · HTTP_Request2', language: 'php', variant: 'HTTP_Request2' },
  { id: 'php.pecl-http', label: 'PHP · pecl_http', language: 'php', variant: 'pecl_http' },
  { id: 'postgirl-cli.collection', label: 'Postgirl CLI · Collection', language: 'postgirl cli', variant: 'Collection' },
  { id: 'external-cli.collection', label: 'External CLI · Collection v2.1', language: 'external cli', variant: 'Collection v2.1' },
  { id: 'powershell.restmethod', label: 'PowerShell · RestMethod', language: 'powershell', variant: 'RestMethod' },
  { id: 'python.requests', label: 'Python · Requests', language: 'python', variant: 'Requests' },
  { id: 'python.http-client', label: 'Python · http.client', language: 'python', variant: 'http.client' },
  { id: 'r.httr', label: 'R · httr', language: 'r', variant: 'httr' },
  { id: 'r.rcurl', label: 'R · RCurl', language: 'r', variant: 'RCurl' },
  { id: 'ruby.net-http', label: 'Ruby · Net::HTTP', language: 'ruby', variant: 'Net::HTTP' },
  { id: 'rust.reqwest', label: 'Rust · reqwest', language: 'rust', variant: 'reqwest' },
  { id: 'shell.httpie', label: 'Shell · HTTPie', language: 'shell', variant: 'Httpie' },
  { id: 'shell.wget', label: 'Shell · wget', language: 'shell', variant: 'wget' },
  { id: 'swift.urlsession', label: 'Swift · URLSession', language: 'swift', variant: 'URLSession' }
]);

function asText(value, label, maxBytes = 64 * 1024) {
  if (value === undefined || value === null) return '';
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${label} must be text or a scalar value.`);
  const text = String(value);
  if (text.includes('\0')) throw new Error(`${label} contains a NUL byte that cannot be represented in a shell command.`);
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`${label} is too large.`);
  return text;
}

function quotePosix(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function quotePowerShell(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function addHeader(headers, name, value) {
  const key = String(name).trim();
  const text = asText(value, `Header “${key}”`, 16 * 1024);
  if (!HEADER_NAME.test(key)) throw new Error(`Invalid request header name: ${key || '(empty)'}.`);
  if (/[\r\n]/.test(text)) throw new Error(`Request header “${key}” contains a line break.`);
  if (FORBIDDEN_HEADERS.has(key.toLowerCase())) return;
  const prior = Object.keys(headers).find((item) => item.toLowerCase() === key.toLowerCase());
  if (prior) delete headers[prior];
  headers[key] = text;
}

function setDefaultHeader(headers, name, value) {
  if (Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) return;
  addHeader(headers, name, value);
}

function readAuthValues(auth) {
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return {};
  if (!Array.isArray(auth.values)) throw new Error('Request authorization values must be an array.');
  if (auth.values.length > 64) throw new Error('Request authorization has too many values.');
  const values = {};
  for (const item of auth.values) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Request authorization contains an invalid value.');
    const key = asText(item.key, 'Authorization key', 200);
    if (!key) continue;
    values[key] = asText(item.value, `Authorization ${key}`, 1024 * 1024);
  }
  return values;
}

function buildQuery(url, rows) {
  if (rows === undefined) return;
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error('Request query must be an array with at most 1000 entries.');
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Request query contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = asText(row.key, 'Query key', 4096);
    if (!key) continue;
    const value = asText(row.value, `Query value for “${key}”`, 16 * 1024);
    url.searchParams.append(key, value);
  }
}

function encodedArgs(request, headers, args) {
  if (!Array.isArray(request.bodyData) || request.bodyData.length > 1000) throw new Error('URL-encoded body must contain at most 1000 entries.');
  const form = new URLSearchParams();
  for (const row of request.bodyData) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('URL-encoded body contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = asText(row.key, 'Form key', 4096);
    if (!key) continue;
    form.append(key, asText(row.value, 'Form value', 64 * 1024));
  }
  setDefaultHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  if (!form.size) return args;
  return ['--data-raw', form.toString()];
}

function multipartArgs(request, headers, warnings, args) {
  if (!Array.isArray(request.bodyData) || request.bodyData.length > 1000) throw new Error('Multipart body must contain at most 1000 entries.');
  const contentType = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
  if (contentType) {
    delete headers[contentType];
    warnings.add('A manually configured multipart Content-Type was omitted so cURL can set its boundary.');
  }
  for (const row of request.bodyData) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Multipart body contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = asText(row.key, 'Multipart key', 4096);
    if (!key) continue;
    if (row.type === 'file') {
      const filename = asText(row.filename, `File name for “${key}”`, 4096);
      if (!filename) {
        warnings.add(`Multipart file field “${key}” has no filename and was omitted.`);
        continue;
      }
      args.push('--form', `${key}=@${filename}`);
      warnings.add('File contents are not embedded in the snippet; update each @filename path before running it.');
    } else {
      const value = asText(row.value, `Multipart value for “${key}”`, 64 * 1024);
      args.push('--form', `${key}=${value}`);
    }
  }
  return args;
}

function bodyArgs(request, headers, warnings) {
  const mode = request.bodyMode || 'raw';
  const args = [];
  if (request.graphql && typeof request.graphql === 'object') {
    const query = asText(request.graphql.query, 'GraphQL query', 1024 * 1024);
    const variables = request.graphql.variables === undefined ? {} : request.graphql.variables;
    const body = JSON.stringify({ query, variables });
    setDefaultHeader(headers, 'Content-Type', 'application/json');
    return ['--data-raw', body];
  }
  if (mode === 'raw') {
    const body = asText(request.body, 'Request body', 4 * 1024 * 1024);
    if (body) setDefaultHeader(headers, 'Content-Type', 'text/plain;charset=UTF-8');
    return body ? ['--data-raw', body] : args;
  }
  if (mode === 'urlencoded') {
    return encodedArgs(request, headers, args);
  }
  if (mode === 'formdata') {
    return multipartArgs(request, headers, warnings, args);
  }
  if (mode === 'binary') {
    const filename = asText(request.binaryFilename, 'Binary filename', 4096);
    if (!filename) {
      warnings.add('Binary request body has no source filename and was omitted.');
      return args;
    }
    setDefaultHeader(headers, 'Content-Type', request.binaryContentType || 'application/octet-stream');
    warnings.add('Binary file contents are not embedded in the snippet; update the @filename path before running it.');
    return ['--data-binary', `@${filename}`];
  }
  warnings.add(`Body mode “${mode}” is not represented in the cURL snippet.`);
  return args;
}

function curlTarget(request, shell) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('A request object is required.');
  if (!['posix', 'powershell'].includes(shell)) throw new Error('Choose the POSIX or PowerShell cURL format.');
  const method = request.graphql ? 'POST' : asText(request.method || 'GET', 'HTTP method', 32).trim().toUpperCase();
  if (!METHOD.test(method) || ['WEBSOCKET', 'GRPC', 'MQTT'].includes(method)) throw new Error('cURL snippets require a valid HTTP method.');
  const inputUrl = asText(request.url, 'Request URL', 8192).trim();
  let url;
  try { url = new URL(inputUrl); } catch { throw new Error('Request URL must be an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Request URL must use HTTP or HTTPS and must not contain credentials.');
  buildQuery(url, request.query);

  return { url, inputUrl, method };
}

function curlHeaders(request) {
  const headers = {};
  const sourceHeaders = request.headers === undefined ? {} : request.headers;
  if (!sourceHeaders || typeof sourceHeaders !== 'object' || Array.isArray(sourceHeaders)) throw new Error('Request headers must be a JSON object.');
  const headerEntries = Object.entries(sourceHeaders);
  if (headerEntries.length > 200) throw new Error('Request has too many headers.');
  for (const [name, value] of headerEntries) {
    if (!String(name) || value === undefined || value === null || String(value) === '') continue;
    addHeader(headers, name, value);
  }
  return headers;
}

function addJwt(authValues, url, headers) {
  const token = createJwtToken({
    algorithm: authValues.algorithm, secret: authValues.secret, privateKey: authValues.privateKey,
    isSecretBase64Encoded: authValues.isSecretBase64Encoded, header: authValues.header, payload: authValues.payload
  });
  const placement = authValues.addTokenTo || 'header';
  if (placement === 'queryParam') url.searchParams.set(authValues.queryParamKey || 'token', token);
  else if (placement === 'header') {
    const prefix = authValues.headerPrefix == null ? 'Bearer' : authValues.headerPrefix;
    addHeader(headers, 'Authorization', prefix ? `${prefix} ${token}` : token);
  } else throw new Error('JWT placement must be header or queryParam.');
}

function addOAuthToken(authValues, headers, warnings) {
  const tokenType = authValues.tokenType || 'Bearer';
  if (authValues.accessToken) {
    if (tokenType.toLowerCase() !== 'bearer') throw new Error(`Unsupported OAuth token type: ${tokenType}.`);
    addHeader(headers, 'Authorization', `${tokenType} ${authValues.accessToken}`);
  } else warnings.add('No current OAuth access token is available; authenticate separately before running the snippet.');
  if (authValues.expiresAt && Number(authValues.expiresAt) <= Date.now()) warnings.add('The saved OAuth access token is expired. Refresh or authorize before running the snippet.');
  warnings.add('The snippet contains only the current access token; OAuth authorization and refresh are not generated.');
}

function warnAboutRuntimeValues({ inputUrl, url, request, headers, auth, warnings }) {
  const variableSource = JSON.stringify({ inputUrl, url: url.toString(), query: request.query || [], headers, auth, body: request.body || '', bodyData: request.bodyData || [], graphql: request.graphql || null, importSource: request.importSource || null });
  if (/\{\{[^{}]+\}\}/.test(variableSource)) {
    warnings.add('Unresolved {{variables}} remain literal; replace them with values before running the snippet.');
  }
  if (request.tests || request.preRequest || /"listen"\s*:\s*"(?:prerequest|test)"/i.test(variableSource)) {
    warnings.add('Pre-request and test scripts are not represented in the cURL snippet.');
  }
  if (request.disableCookies !== true) warnings.add('The local Cookie Jar state is not included in the cURL snippet.');
}

function digestOption(headers, authValues, warnings) {
  let digestCredentials = null;
  const authorization = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
  if (authorization) delete headers[authorization];
  if (!Object.hasOwn(authValues, 'username')) warnings.add('Digest authentication needs a username and password; the cURL auth flags were omitted.');
  else digestCredentials = `${authValues.username}:${authValues.password || ''}`;
  return digestCredentials;
}

function addApiKey(authValues, url, headers) {
  const key = authValues.key || '';
  if (key) {
    if ((authValues.addTo || 'header').toLowerCase() === 'query') url.searchParams.set(key, authValues.value || '');
    else addHeader(headers, key, authValues.value || '');
  }
}

function applyCurlAuthorization(request, headers, warnings, url) {
  let digestCredentials = null;
  const auth = request.auth || { type: 'none', values: [] };
  const authValues = readAuthValues(auth);
  switch (auth.type || 'none') {
    case 'none': break;
    case 'bearer':
      if (authValues.token) addHeader(headers, 'Authorization', `Bearer ${authValues.token}`);
      break;
    case 'basic':
      if (Object.hasOwn(authValues, 'username')) {
        const encoded = Buffer.from(`${authValues.username}:${authValues.password || ''}`, 'utf8').toString('base64');
        addHeader(headers, 'Authorization', `Basic ${encoded}`);
      }
      break;
    case 'digest': {
      digestCredentials = digestOption(headers, authValues, warnings);
      break;
    }
    case 'jwt': {
      addJwt(authValues, url, headers);
      break;
    }
    case 'apikey': {
      addApiKey(authValues, url, headers);
      break;
    }
    case 'oauth2code': {
      addOAuthToken(authValues, headers, warnings);
      break;
    }
    case 'oauth2':
      warnings.add('OAuth client-credentials exchange is not generated; obtain a token and add an Authorization header before running the snippet.');
      break;
    case 'mtls':
      warnings.add('mTLS certificate, private key, passphrase and CA settings are not included in the snippet.');
      break;
    default:
      warnings.add(`Authorization mode “${String(auth.type)}” is not represented in the cURL snippet.`);
  }
  return { auth, digestCredentials };
}

function generateCurlSnippet(request, { shell = 'posix' } = {}) {
  const { url, inputUrl, method } = curlTarget(request, shell);
  const headers = curlHeaders(request);

  const warnings = new Set();
  const { auth, digestCredentials } = applyCurlAuthorization(request, headers, warnings, url);

  warnAboutRuntimeValues({ inputUrl, url, request, headers, auth, warnings });

  // bodyArgs may add an implicit content type, so render headers after preparing the body.
  const bodyHeaders = Object.fromEntries(Object.entries(headers));
  const body = bodyArgs(request, bodyHeaders, warnings);
  if (['GET', 'HEAD'].includes(method) && body.length) warnings.add(`The local requester omits the body for ${method} requests; body arguments are not generated.`);
  const finalArgs = ['curl', '--location', '--request', method, url.toString()];
  if (digestCredentials !== null) finalArgs.push('--digest', '--user', digestCredentials);
  for (const [name, value] of Object.entries(bodyHeaders)) finalArgs.push('--header', `${name}: ${value}`);
  if (!['GET', 'HEAD'].includes(method)) finalArgs.push(...body);
  const quote = shell === 'powershell' ? quotePowerShell : quotePosix;
  const command = shell === 'powershell'
    ? `& curl.exe ${finalArgs.slice(1).map(quote).join(' `\n  ')}`
    : finalArgs.map(quote).join(' \\\n  ');
  return { command, warnings: [...warnings] };
}

function generateCodeSnippet(request, { target = 'curl.posix' } = {}) {
  const selected = CODEGEN_TARGETS.find((item) => item.id === target);
  if (!selected) throw new Error('Choose a supported Code snippet language and variant.');
  let result;
  if (selected.language === 'curl') {
    result = generateCurlSnippet(request, { shell: selected.id === 'curl.powershell' ? 'powershell' : 'posix' });
    result.snippet = result.command;
  } else if (selected.language === 'javascript' || selected.language === 'nodejs') {
    result = generateJavaScriptSnippet(request, selected.variant);
  } else if (selected.language === 'python' || selected.language === 'go') {
    result = generatePythonGoSnippet(request, selected.language, selected.variant);
  } else if (selected.language === 'shell' || selected.language === 'http') {
    result = generateCliLanguageSnippet(request, selected.language, selected.variant);
  } else if (['csharp', 'java', 'kotlin', 'objective-c', 'swift'].includes(selected.language)) {
    result = generateCompiledLanguageSnippet(request, { language: selected.language, variant: selected.variant });
  } else if (['dart', 'php'].includes(selected.language)) {
    result = generateDartPhpSnippet(request, selected.language, selected.variant);
  } else {
    result = generateOtherLanguageSnippet(request, { language: selected.language, variant: selected.variant });
  }
  return { ...result, target, label: selected.label, language: selected.language, variant: selected.variant };
}

module.exports = { CODEGEN_TARGETS, generateCodeSnippet, generateCurlSnippet, quotePosix, quotePowerShell };
