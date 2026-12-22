'use strict';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;
const FORBIDDEN_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
const VARIANTS = new Set(['Fetch', 'XHR', 'jQuery', 'Axios', 'Native', 'Request', 'Unirest']);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_BASE64_BYTES = Math.ceil(MAX_BODY_BYTES / 3) * 4;
const { createJwtToken } = require('./auth-http.cjs');

function text(value, label, maxBytes = 64 * 1024) {
  if (value === undefined || value === null) return '';
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${label} must be text or a scalar value.`);
  const result = String(value);
  if (result.includes('\0')) throw new Error(`${label} contains a NUL byte.`);
  if (Buffer.byteLength(result, 'utf8') > maxBytes) throw new Error(`${label} is too large.`);
  return result;
}

function js(value) {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string') throw new Error('Snippet input cannot be represented as JavaScript source.');
  return encoded
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function objectLiteral(entries) {
  return `{ ${entries.map(([key, value]) => `${js(key)}: ${value}`).join(', ')} }`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateMethod(value) {
  const method = text(value || 'GET', 'HTTP method', 32).trim().toUpperCase();
  if (!METHOD.test(method) || ['WEBSOCKET', 'GRPC', 'MQTT'].includes(method)) throw new Error('JavaScript snippets require a valid HTTP method.');
  return method;
}

function normalizeUrl(request) {
  const value = text(request.url, 'Request URL', 8192).trim();
  let url;
  try { url = new URL(value); } catch { throw new Error('Request URL must be an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Request URL must use HTTP or HTTPS and must not contain credentials.');
  url.hash = '';
  if (request.query !== undefined) {
    if (!Array.isArray(request.query) || request.query.length > 1000) throw new Error('Request query must be an array with at most 1000 entries.');
    for (const row of request.query) {
      if (!isPlainObject(row)) throw new Error('Request query contains an invalid entry.');
      if (row.enabled === false) continue;
      const key = text(row.key, 'Query key', 4096);
      if (!key) continue;
      url.searchParams.append(key, text(row.value, `Query value for “${key}”`, 16 * 1024));
    }
  }
  return url;
}

function addHeader(headers, name, value) {
  const key = text(name, 'Header name', 256).trim();
  if (!HEADER_NAME.test(key)) throw new Error(`Invalid request header name: ${key || '(empty)'}.`);
  const content = text(value, `Header “${key}”`, 16 * 1024);
  if (/[\r\n]/.test(content)) throw new Error(`Request header “${key}” contains a line break.`);
  if (FORBIDDEN_HEADERS.has(key.toLowerCase())) return;
  const previous = Object.keys(headers).find((item) => item.toLowerCase() === key.toLowerCase());
  if (previous) delete headers[previous];
  headers[key] = content;
}

function normalizeHeaders(source) {
  if (source === undefined || source === null) source = {};
  const headers = Object.create(null);
  if (Array.isArray(source)) {
    if (source.length > 200) throw new Error('Request has too many headers.');
    for (const header of source) {
      if (!isPlainObject(header)) throw new Error('Request headers contain an invalid entry.');
      if (header.disabled === true || header.key == null || String(header.key) === '') continue;
      addHeader(headers, header.key, header.value ?? '');
    }
  } else {
    if (!isPlainObject(source)) throw new Error('Request headers must be a JSON object or key/value array.');
    const entries = Object.entries(source);
    if (entries.length > 200) throw new Error('Request has too many headers.');
    for (const [key, value] of entries) {
      if (value === undefined || value === null || String(value) === '') continue;
      addHeader(headers, key, value);
    }
  }
  return headers;
}

function setDefaultHeader(headers, name, value) {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) addHeader(headers, name, value);
}

function authValues(auth) {
  if (auth == null) return {};
  if (!isPlainObject(auth)) throw new Error('Request authorization must be an object.');
  if (auth.values === undefined) return {};
  if (!Array.isArray(auth.values) || auth.values.length > 64) throw new Error('Request authorization values must be an array with at most 64 entries.');
  const values = Object.create(null);
  for (const item of auth.values) {
    if (!isPlainObject(item)) throw new Error('Request authorization contains an invalid value.');
    const key = text(item.key, 'Authorization key', 200);
    if (key) values[key] = text(item.value, `Authorization ${key}`, 1024 * 1024);
  }
  return values;
}

function valuesForRows(rows, label, valueLimit = 64 * 1024) {
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error(`${label} must contain at most 1000 entries.`);
  const result = [];
  for (const row of rows) {
    if (!isPlainObject(row)) throw new Error(`${label} contains an invalid entry.`);
    if (row.enabled === false) continue;
    const key = text(row.key, `${label} key`, 4096);
    if (!key) continue;
    result.push({
      key,
      value: text(row.value, `${label} value`, valueLimit),
      type: row.type === 'file' ? 'file' : 'text',
      filename: text(row.filename, `${label} filename`, 4096),
      contentType: text(row.contentType, `${label} content type`, 512),
      fileBase64: text(row.fileBase64, `${label} file data`, MAX_BASE64_BYTES)
    });
  }
  return result;
}

function decodeBase64(value, label) {
  if (!value) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error(`${label} must contain valid Base64 data.`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_BODY_BYTES) throw new Error(`${label} exceeds the 4 MiB snippet limit.`);
  return bytes;
}

function graphqlBody(request, headers) {
  if (!isPlainObject(request.graphql)) throw new Error('GraphQL request data must be an object.');
  const query = text(request.graphql.query, 'GraphQL query', 1024 * 1024);
  const variables = request.graphql.variables === undefined ? {} : request.graphql.variables;
  let body;
  try { body = JSON.stringify({ query, variables }); } catch { throw new Error('GraphQL variables must be JSON-serializable.'); }
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('GraphQL body exceeds the 4 MiB snippet limit.');
  setDefaultHeader(headers, 'Content-Type', 'application/json');
  return { mode: 'raw', value: body };
}

function multipartBody(request, headers, warnings) {
  const rows = valuesForRows(request.bodyData, 'Multipart body');
  const contentType = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type');
  if (contentType) {
    delete headers[contentType];
    warnings.add('A configured multipart Content-Type was omitted so the runtime can set its boundary.');
  }
  let total = 0;
  const parts = rows.map((row) => {
    if (row.type === 'file') {
      const bytes = decodeBase64(row.fileBase64, `Multipart file “${row.key}”`);
      if (!bytes) {
        warnings.add(`Multipart file “${row.key}” is omitted because its bytes are unavailable in the request record.`);
        return null;
      }
      total += bytes.length;
      return { ...row, bytes };
    }
    total += Buffer.byteLength(row.value);
    return row;
  }).filter(Boolean);
  if (total > MAX_BODY_BYTES) throw new Error('Multipart body exceeds the 4 MiB snippet limit.');
  return { mode: 'formdata', parts };
}

function normalizeBody(request, headers, warnings) {
  if (request.graphql !== undefined && request.graphql !== null) {
    return graphqlBody(request, headers);
  }

  const mode = text(request.bodyMode || 'raw', 'Body mode', 32).toLowerCase();
  if (mode === 'none') return { mode: 'none' };
  if (mode === 'raw') {
    const value = text(request.body, 'Request body', MAX_BODY_BYTES);
    if (value) setDefaultHeader(headers, 'Content-Type', 'text/plain;charset=UTF-8');
    return { mode: value ? 'raw' : 'none', value };
  }
  if (mode === 'urlencoded') {
    const rows = valuesForRows(request.bodyData, 'URL-encoded body');
    const params = new URLSearchParams();
    for (const row of rows) if (row.type === 'text') params.append(row.key, row.value);
    setDefaultHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    const value = params.toString();
    if (Buffer.byteLength(value) > MAX_BODY_BYTES) throw new Error('URL-encoded body exceeds the 4 MiB snippet limit.');
    return { mode: value ? 'raw' : 'none', value };
  }
  if (mode === 'formdata') {
    return multipartBody(request, headers, warnings);
  }
  if (mode === 'binary') {
    setDefaultHeader(headers, 'Content-Type', text(request.binaryContentType || 'application/octet-stream', 'Binary content type', 512));
    const bytes = decodeBase64(text(request.binaryBase64, 'Binary body', MAX_BASE64_BYTES), 'Binary body');
    if (bytes) return { mode: 'binary', bytes };
    const filename = text(request.binaryFilename, 'Binary filename', 4096);
    if (!filename) {
      warnings.add('Binary request body is omitted because its bytes and source filename are unavailable.');
      return { mode: 'none' };
    }
    return { mode: 'binary-file', filename };
  }
  warnings.add(`Body mode “${mode}” is not represented in this JavaScript snippet.`);
  return { mode: 'none' };
}

function applyJwt(values, url, headers) {
  const token = createJwtToken({
    algorithm: values.algorithm, secret: values.secret, privateKey: values.privateKey,
    isSecretBase64Encoded: values.isSecretBase64Encoded, header: values.header, payload: values.payload
  });
  if ((values.addTokenTo || 'header') === 'queryParam') url.searchParams.set(values.queryParamKey || 'token', token);
  else if ((values.addTokenTo || 'header') === 'header') {
    const prefix = values.headerPrefix == null ? 'Bearer' : values.headerPrefix;
    if (Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) {
      const old = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization'); delete headers[old];
    }
    addHeader(headers, 'Authorization', prefix ? `${prefix} ${token}` : token);
  } else throw new Error('JWT placement must be header or queryParam.');
  return;
}

function applyOAuthToken(values, headers, warnings) {
  if (values.accessToken) {
    const tokenType = values.tokenType || 'Bearer';
    if (tokenType.toLowerCase() !== 'bearer') throw new Error(`Unsupported OAuth token type: ${tokenType}.`);
    addHeader(headers, 'Authorization', `${tokenType} ${values.accessToken}`);
  } else warnings.add('No current OAuth access token is available; authenticate separately before running the snippet.');
  if (values.expiresAt && Number(values.expiresAt) <= Date.now()) warnings.add('The saved OAuth access token is expired. Refresh or authorize before running the snippet.');
  warnings.add('The snippet contains only the current access token; OAuth authorization and refresh are not generated.');
  return;
}

function prepareAuthorization(request, headers) {
  const auth = request.auth || { type: 'none', values: [] };
  if (!isPlainObject(auth)) throw new Error('Request authorization must be an object.');
  const values = authValues(auth);
  const type = text(auth.type || 'none', 'Authorization type', 64).toLowerCase();
  const existingAuthorization = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization');
  if (existingAuthorization) delete headers[existingAuthorization];
  return { type, values };
}

function applyAuth(request, url, headers, warnings) {
  const { type, values } = prepareAuthorization(request, headers);
  if (type === 'none') return;
  if (type === 'bearer') {
    if (values.token) addHeader(headers, 'Authorization', `Bearer ${values.token}`);
    return;
  }
  if (type === 'basic') {
    if (Object.hasOwn(values, 'username')) addHeader(headers, 'Authorization', `Basic ${Buffer.from(`${values.username}:${values.password || ''}`, 'utf8').toString('base64')}`);
    return;
  }
  if (type === 'jwt') {
    return applyJwt(values, url, headers);
  }
  if (type === 'apikey') {
    if (!values.key) return;
    if ((values.addTo || 'header').toLowerCase() === 'query') url.searchParams.set(values.key, values.value || '');
    else addHeader(headers, values.key, values.value || '');
    return;
  }
  if (type === 'oauth2code') {
    return applyOAuthToken(values, headers, warnings);
  }
  if (type === 'oauth2') {
    warnings.add('OAuth client-credentials exchange is not generated; obtain a token and add an Authorization header before running the snippet.');
    return;
  }
  if (type === 'digest') warnings.add('Fetch, XHR, jQuery and the Node.js snippet do not include a Digest challenge-response handler.');
  else warnings.add(`Authorization mode “${type}” is not signed or represented in this snippet.`);
}

function createRequest(request) {
  if (!isPlainObject(request)) throw new Error('A request object is required.');
  const method = request.graphql ? 'POST' : validateMethod(request.method);
  const url = normalizeUrl(request);
  const headers = normalizeHeaders(request.headers);
  const warnings = new Set();
  applyAuth(request, url, headers, warnings);
  const body = normalizeBody(request, headers, warnings);
  if (['GET', 'HEAD'].includes(method) && body.mode !== 'none') {
    warnings.add(`The local requester omits the body for ${method} requests; the generated snippet omits it too.`);
    body.mode = 'none';
  }
  let serialized;
  try { serialized = JSON.stringify(request); } catch { serialized = ''; }
  if (/\{\{[^{}]+\}\}/.test(serialized || '')) warnings.add('Unresolved {{variables}} remain literal; replace them with values before running the snippet.');
  if (request.tests || request.preRequest || request.importSource?.event) warnings.add('Pre-request and test scripts are not represented in the snippet.');
  if (request.disableCookies !== true) warnings.add('The local Cookie Jar state is not included in the snippet.');
  return { method, url: url.toString(), headers, body, warnings };
}

function headersPrelude(data) {
  return `const headers = JSON.parse(${js(JSON.stringify(data.headers))});`;
}

function browserFormData(parts) {
  const lines = ['const body = new FormData();'];
  for (const part of parts) {
    if (part.type === 'file') {
      const type = part.contentType || 'application/octet-stream';
      const bytes = `Uint8Array.from(atob(${js(part.fileBase64)}), (character) => character.charCodeAt(0))`;
      lines.push(`body.append(${js(part.key)}, new Blob([${bytes}], { type: ${js(type)} }), ${js(part.filename || 'file.bin')});`);
    } else lines.push(`body.append(${js(part.key)}, ${js(part.value)});`);
  }
  return lines.join('\n');
}

function nodeFormData(parts) {
  const lines = ['const body = new FormData();'];
  for (const part of parts) {
    if (part.type === 'file') {
      const type = part.contentType || 'application/octet-stream';
      lines.push(`body.append(${js(part.key)}, new Blob([Buffer.from(${js(part.fileBase64)}, 'base64')], { type: ${js(type)} }), ${js(part.filename || 'file.bin')});`);
    } else lines.push(`body.append(${js(part.key)}, ${js(part.value)});`);
  }
  return lines.join('\n');
}

function binaryExpression(body, runtime) {
  if (body.mode === 'none') return { prelude: '', expression: undefined };
  if (body.mode === 'raw') return { prelude: '', expression: js(body.value) };
  if (body.mode === 'binary') {
    const expression = runtime === 'browser'
      ? `Uint8Array.from(atob(${js(body.bytes.toString('base64'))}), (character) => character.charCodeAt(0))`
      : `Buffer.from(${js(body.bytes.toString('base64'))}, 'base64')`;
    return { prelude: '', expression };
  }
  if (body.mode === 'binary-file') {
    return runtime === 'node'
      ? { prelude: "const fs = require('node:fs');", expression: `fs.readFileSync(${js(body.filename)})` }
      : { prelude: '', expression: undefined };
  }
  if (body.mode === 'formdata') return { prelude: runtime === 'browser' ? browserFormData(body.parts) : nodeFormData(body.parts), expression: 'body' };
  return { prelude: '', expression: undefined };
}

function fetchSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'browser');
  const entries = [['method', js(data.method)], ['headers', 'headers']];
  if (expression !== undefined) entries.push(['body', expression]);
  const optionText = objectLiteral(entries);
  if (data.body.mode === 'binary-file') data.warnings.add('Browser snippets cannot read a local file path; reselect the file so its bytes are available in the request record.');
  return [headersPrelude(data), prelude, `const url = ${js(data.url)};`, `const options = ${optionText};`, 'fetch(url, options)', '  .then(async (response) => {', '    console.log(response.status, await response.text());', '  })', '  .catch((error) => console.error(error));'].filter(Boolean).join('\n');
}

function xhrSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'browser');
  if (data.body.mode === 'binary-file') data.warnings.add('Browser snippets cannot read a local file path; reselect the file so its bytes are available in the request record.');
  const lines = [headersPrelude(data), prelude, `const xhr = new XMLHttpRequest();`, `xhr.open(${js(data.method)}, ${js(data.url)});`].filter(Boolean);
  for (const [key, value] of Object.entries(data.headers)) lines.push(`xhr.setRequestHeader(${js(key)}, ${js(value)});`);
  lines.push('xhr.onload = () => console.log(xhr.status, xhr.responseText);', 'xhr.onerror = () => console.error(new Error("Network request failed"));', `xhr.send(${expression === undefined ? 'null' : expression});`);
  return lines.join('\n');
}

function jquerySnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'browser');
  const entries = [['url', js(data.url)], ['method', js(data.method)], ['headers', 'headers']];
  if (expression !== undefined) entries.push(['data', expression]);
  if (data.body.mode === 'formdata') { entries.push(['processData', 'false'], ['contentType', 'false']); }
  const optionText = objectLiteral(entries);
  if (data.body.mode === 'binary-file') data.warnings.add('Browser snippets cannot read a local file path; reselect the file so its bytes are available in the request record.');
  return [headersPrelude(data), prelude, `$.ajax(${optionText})`, '  .done((data, _status, response) => console.log(response.status, data))', '  .fail((response, _status, error) => console.error(error || response.statusText));'].filter(Boolean).join('\n');
}

function axiosSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'node');
  const entries = [['method', js(data.method)], ['url', js(data.url)], ['headers', 'headers']];
  if (expression !== undefined) entries.push(['data', expression]);
  const optionText = objectLiteral(entries);
  return ["const axios = require('axios');", headersPrelude(data), prelude, `axios(${optionText})`, '  .then((response) => console.log(response.status, response.data))', '  .catch((error) => console.error(error));'].filter(Boolean).join('\n');
}

function nodeNativeSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'node');
  const client = new URL(data.url).protocol === 'https:' ? 'https' : 'http';
  const nodePrelude = data.body.mode === 'formdata' ? '' : prelude;
  if (data.body.mode === 'formdata') data.warnings.add('Multipart bodies are omitted for the Node.js Native variant; use a multipart-capable client or construct the boundary body manually.');
  if (data.body.mode === 'binary-file') data.warnings.add('The Node.js snippet reads the configured local filename at runtime; update the path before running it.');
  const options = objectLiteral([['method', js(data.method)], ['headers', 'headers']]);
  const lines = [`const ${client} = require('node:${client}');`, headersPrelude(data), nodePrelude, `const url = new URL(${js(data.url)});`, `const request = ${client}.request(url, ${options}, (response) => {`, '  const chunks = [];', '  response.on("data", (chunk) => chunks.push(chunk));', '  response.on("end", () => console.log(response.statusCode, Buffer.concat(chunks).toString()));', '});', 'request.on("error", (error) => console.error(error));'];
  if (expression !== undefined && data.body.mode !== 'formdata') lines.push(`request.write(${expression});`);
  lines.push('request.end();');
  return lines.filter(Boolean).join('\n');
}

function requestSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'node');
  const entries = [['method', js(data.method)], ['url', js(data.url)], ['headers', 'headers']];
  if (data.body.mode === 'formdata') {
    const formDataLines = ['const formData = Object.create(null);'];
    const seen = new Set();
    for (const part of data.body.parts) {
      if (seen.has(part.key)) data.warnings.add(`The request module formData object cannot preserve duplicate multipart key “${part.key}”; later values replace earlier ones.`);
      seen.add(part.key);
      const value = part.type === 'file'
        ? `{ value: Buffer.from(${js(part.fileBase64)}, 'base64'), options: { filename: ${js(part.filename || 'file.bin')}, contentType: ${js(part.contentType || 'application/octet-stream')} } }`
        : js(part.value);
      formDataLines.push(`Object.defineProperty(formData, ${js(part.key)}, { value: ${value}, enumerable: true, writable: true, configurable: true });`);
    }
    entries.push(['formData', 'formData']);
    return ["const request = require('request');", headersPrelude(data), ...formDataLines, `request(${objectLiteral(entries)}, (error, response, body) => {`, '  if (error) return console.error(error);', '  console.log(response.statusCode, body);', '});'].filter(Boolean).join('\n');
  }
  if (expression !== undefined) entries.push(['body', expression]);
  return ["const request = require('request');", headersPrelude(data), prelude, `request(${objectLiteral(entries)}, (error, response, body) => {`, '  if (error) return console.error(error);', '  console.log(response.statusCode, body);', '});'].filter(Boolean).join('\n');
}

function unirestSnippet(data) {
  const { prelude, expression } = binaryExpression(data.body, 'node');
  const nodePrelude = data.body.mode === 'formdata' ? '' : prelude;
  if (data.body.mode === 'binary-file') data.warnings.add('The Node.js snippet reads the configured local filename at runtime; update the path before running it.');
  const lines = ["const unirest = require('unirest');", headersPrelude(data), nodePrelude, `let request = unirest(${js(data.method)}, ${js(data.url)}).headers(headers);`].filter(Boolean);
  if (data.body.mode === 'formdata') {
    for (const part of data.body.parts) {
      if (part.type === 'file') lines.push(`request = request.attach(${js(part.key)}, Buffer.from(${js(part.fileBase64)}, 'base64'), ${js(part.filename || 'file.bin')});`);
      else lines.push(`request = request.field(${js(part.key)}, ${js(part.value)});`);
    }
  } else if (expression !== undefined) lines.push(`request = request.send(${expression});`);
  lines.push('request.end((response) => {', '  if (response.error) return console.error(response.error);', '  console.log(response.status, response.body);', '});');
  return lines.join('\n');
}

const GENERATORS = {
  Fetch: fetchSnippet,
  XHR: xhrSnippet,
  jQuery: jquerySnippet,
  Axios: axiosSnippet,
  Native: nodeNativeSnippet,
  Request: requestSnippet,
  Unirest: unirestSnippet
};

function generateJavaScriptSnippet(request, variant) {
  if (typeof variant !== 'string' || !VARIANTS.has(variant)) throw new Error(`Unsupported JavaScript snippet variant: ${String(variant)}.`);
  const data = createRequest(request);
  if (data.body.mode === 'binary-file') {
    data.warnings.add(['Fetch', 'XHR', 'jQuery'].includes(variant)
      ? 'Browser snippets cannot read a local file path; reselect the file so its bytes are available in the request record.'
      : 'The Node.js snippet reads the configured local filename at runtime; update the path before running it.');
  }
  const snippet = GENERATORS[variant](data);
  return { snippet, warnings: [...data.warnings] };
}

module.exports = { generateJavaScriptSnippet, JAVASCRIPT_SNIPPET_VARIANTS: [...VARIANTS] };
