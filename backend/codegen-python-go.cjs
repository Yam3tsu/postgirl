'use strict';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;
const OMIT_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);

function text(value, label, maxBytes = 64 * 1024) {
  if (value === undefined || value === null) return '';
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${label} must be text or a scalar value.`);
  const result = String(value);
  if (result.includes('\0')) throw new Error(`${label} contains a NUL byte.`);
  if (Buffer.byteLength(result, 'utf8') > maxBytes) throw new Error(`${label} is too large.`);
  return result;
}

function python(value, depth = 0, budget = { nodes: 0 }) {
  if (depth > 64 || ++budget.nodes > 50_000) throw new RangeError('Request data exceeds the snippet nesting or item limit.');
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => python(item, depth + 1, budget)).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${python(key, depth + 1, budget)}: ${python(item, depth + 1, budget)}`).join(', ')}}`;
  }
  throw new Error('Request value cannot be represented in Python.');
}

function goString(value) {
  return JSON.stringify(String(value));
}

function requestTarget(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('A request object is required.');
  const method = request.graphql ? 'POST' : text(request.method || 'GET', 'HTTP method', 32).trim().toUpperCase();
  if (!METHOD.test(method) || ['WEBSOCKET', 'GRPC', 'MQTT'].includes(method)) throw new Error('Code snippets require a valid HTTP method.');
  const inputUrl = text(request.url, 'Request URL', 8192).trim();
  let url;
  try { url = new URL(inputUrl); } catch { throw new Error('Request URL must be an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Request URL must use HTTP or HTTPS and must not contain credentials.');
  url.hash = '';
  return { url, method };
}

function queryFields(request) {
  if (request.query !== undefined && !Array.isArray(request.query)) throw new Error('Request query must be an array.');
  if ((request.query || []).length > 1000) throw new Error('Request query exceeds the 1000 entry limit.');
  const query = [];
  for (const row of request.query || []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Request query contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = text(row.key, 'Query key', 4096);
    if (!key) continue;
    query.push([key, text(row.value, `Query value for “${key}”`, 16 * 1024)]);
  }
  return query;
}

function requestHeaders(request) {
  const headers = {};
  const source = request.headers === undefined ? {} : request.headers;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('Request headers must be a JSON object.');
  const entries = Array.isArray(source)
    ? source.filter((item) => item && item.disabled !== true).map((item) => [item.key, item.value])
    : Object.entries(source);
  if (entries.length > 200) throw new Error('Request has too many headers.');
  for (const [rawName, rawValue] of entries) {
    const name = text(rawName, 'Header name', 200).trim();
    const value = text(rawValue, `Header “${name}”`, 16 * 1024);
    if (!name || !value) continue;
    if (!HEADER_NAME.test(name)) throw new Error(`Invalid request header name: ${name || '(empty)'}.`);
    if (/[\r\n]/.test(value)) throw new Error(`Request header “${name}” contains a line break.`);
    if (OMIT_HEADERS.has(name.toLowerCase())) continue;
    const prior = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
    if (prior) delete headers[prior];
    headers[name] = value;
  }
  return headers;
}

function authFields(request) {
  const auth = request.auth || { type: 'none', values: [] };
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new Error('Request authorization must be an object.');
  if (auth.values !== undefined && !Array.isArray(auth.values)) throw new Error('Request authorization values must be an array.');
  if ((auth.values || []).length > 64) throw new Error('Request authorization has too many values.');
  const authValues = {};
  for (const item of auth.values || []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Request authorization contains an invalid value.');
    const key = text(item.key, 'Authorization key', 200);
    if (key) authValues[key] = text(item.value, `Authorization ${key}`, 1024 * 1024);
  }
  return { auth, authValues };
}

function appendFormFields({ request, bodyMode, warnings, files, form, headers }) {
  if (!Array.isArray(request.bodyData) || request.bodyData.length > 1000) throw new Error('Form body must contain at most 1000 entries.');
  for (const row of request.bodyData) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Form body contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = text(row.key, 'Form key', 4096);
    if (!key) continue;
    if (bodyMode === 'formdata' && row.type === 'file') {
      const filename = text(row.filename, `File name for “${key}”`, 4096);
      if (!filename) { warnings.add(`Multipart file field “${key}” has no path and was omitted.`); continue; }
      files.push({ key, filename });
    } else form.push([key, text(row.value, `Form value for “${key}”`, 64 * 1024)]);
  }
  if (bodyMode === 'urlencoded') setDefault(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  else {
    const contentType = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
    if (contentType) { delete headers[contentType]; warnings.add('The multipart Content-Type is generated with its boundary and overrides the configured value.'); }
  }
}

function applyApiKey(authValues, query, headers) {
  const key = authValues.key || '';
  if (key && (authValues.addTo || 'header').toLowerCase() === 'query') query.push([key, authValues.value || '']);
  else if (key) headers[key] = authValues.value || '';
}

function applyOAuthToken(authValues, headers, warnings) {
  if (authValues.accessToken) headers.Authorization = `${authValues.tokenType || 'Bearer'} ${authValues.accessToken}`;
  else warnings.add('No current OAuth access token is available; authorize separately before running the snippet.');
  if (authValues.expiresAt && Number(authValues.expiresAt) <= Date.now()) warnings.add('The saved OAuth access token is expired. Refresh or authorize before running the snippet.');
  warnings.add('The snippet contains only the current OAuth access token; authorization and refresh are not generated.');
}

function applyAuthorization(auth, headers, authValues, warnings, query) {
  const type = String(auth.type || 'none').toLowerCase();
  let basic = null;
  let digest = null;
  const existingAuthorization = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
  if (type !== 'none' && existingAuthorization) delete headers[existingAuthorization];
  if (type === 'bearer') {
    if (authValues.token) headers.Authorization = `Bearer ${authValues.token}`;
  } else if (type === 'basic') {
    if (Object.hasOwn(authValues, 'username')) basic = [authValues.username, authValues.password || ''];
  } else if (type === 'digest') {
    if (Object.hasOwn(authValues, 'username')) digest = [authValues.username, authValues.password || ''];
    else warnings.add('Digest authentication needs a username and password.');
  } else if (type === 'apikey') {
    applyApiKey(authValues, query, headers);
  } else if (type === 'oauth2code') {
    applyOAuthToken(authValues, headers, warnings);
  } else if (!['none', '', 'digest'].includes(type)) warnings.add(`Authorization mode “${type}” is not signed or exchanged by this generator.`);
  return { basic, digest };
}

function warnAboutRuntimeValues({ url, query, headers, auth, body, form, warnings, request }) {
  if (/\{\{[^{}]+\}\}/.test(JSON.stringify({ url: url.toString(), query, headers, auth, body, form }))) warnings.add('Unresolved {{variables}} remain literal; replace them with resolved values before running the snippet.');
  if (request.tests || request.preRequest || /"listen"\s*:\s*"(?:prerequest|test)"/i.test(JSON.stringify(request.importSource || null))) warnings.add('Pre-request and test scripts are not represented in the snippet.');
  if (request.disableCookies !== true) warnings.add('The local Cookie Jar state is not included in the snippet.');
}

function normalize(request) {
  const { url, method } = requestTarget(request);
  const query = queryFields(request);
  const headers = requestHeaders(request);
  const { auth, authValues } = authFields(request);
  const bodyMode = request.graphql ? 'graphql' : String(request.bodyMode || 'none').toLowerCase();
  const warnings = new Set();
  let body = null;
  let form = [];
  let files = [];
  if (request.graphql) {
    const queryText = text(request.graphql.query, 'GraphQL query', 1024 * 1024);
    body = { query: queryText, variables: request.graphql.variables === undefined ? {} : request.graphql.variables };
    setDefault(headers, 'Content-Type', 'application/json');
  } else if (bodyMode === 'raw') {
    body = text(request.body, 'Request body', 4 * 1024 * 1024);
    if (body) setDefault(headers, 'Content-Type', 'text/plain;charset=UTF-8');
  } else if (bodyMode === 'urlencoded' || bodyMode === 'formdata') {
    appendFormFields({ request, bodyMode, warnings, files, form, headers });
  } else if (bodyMode === 'binary') {
    const filename = text(request.binaryFilename, 'Binary filename', 4096);
    if (filename) files.push({ key: '', filename, binary: true });
    else warnings.add('Binary request body has no source filename and was omitted.');
    setDefault(headers, 'Content-Type', request.binaryContentType || 'application/octet-stream');
  } else if (!['none', ''].includes(bodyMode)) warnings.add(`Body mode “${bodyMode}” is not represented in the snippet.`);

  const { basic, digest } = applyAuthorization(auth, headers, authValues, warnings, query);

  warnAboutRuntimeValues({ url, query, headers, auth, body, form, warnings, request });
  if (['GET', 'HEAD'].includes(method) && (body || form.length || files.length)) {
    warnings.add(`The local requester omits the body for ${method} requests; body fields are not generated.`);
    body = null; form = []; files = [];
  }
  return { method, url: url.toString(), query, headers, bodyMode, body, form, files, basic, digest, warnings: [...warnings] };
}

function setDefault(headers, name, value) {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) headers[name] = value;
}

function queryUrl(model) {
  const url = new URL(model.url);
  for (const [key, value] of model.query) url.searchParams.append(key, value);
  return url;
}

function generatePythonRequests(request) {
  const model = normalize(request);
  if (model.digest) model.warnings.push('Python Requests sends Digest credentials with HTTPDigestAuth and negotiates the server challenge.');
  const url = model.url;
  const query = [...model.query];
  const lines = ['import requests', ...(model.digest ? ['from requests.auth import HTTPDigestAuth'] : []), '', `url = ${python(url)}`, `params = ${python(query)}`, `headers = ${python(model.headers)}`];
  const kwargs = ['    params=params', '    headers=headers'];
  if (model.basic) kwargs.push(`    auth=${python(model.basic)}`);
  if (model.digest) kwargs.push(`    auth=HTTPDigestAuth(${python(model.digest[0])}, ${python(model.digest[1])})`);
  if (model.bodyMode === 'graphql') kwargs.push(`    json=${python(model.body)}`);
  else if (model.bodyMode === 'raw' && model.body !== null) kwargs.push(`    data=${python(model.body)}`);
  else if (model.bodyMode === 'urlencoded' && model.form.length) kwargs.push(`    data=${python(model.form)}`);
  else if (model.bodyMode === 'formdata') {
    if (model.form.length) kwargs.push(`    data=${python(model.form)}`);
    if (model.files.length) {
      const tuples = model.files.map(({ key, filename }) => `(${python(key)}, open(${python(filename)}, 'rb'))`).join(', ');
      kwargs.push(`    files=[${tuples}]`);
      model.warnings.push('Multipart file paths are placeholders; choose files available on the machine that runs this snippet.');
      model.warnings.push('Close each opened multipart file after sending the request.');
    }
  } else if (model.bodyMode === 'binary' && model.files.length) {
    kwargs.push(`    data=open(${python(model.files[0].filename)}, 'rb')`);
    model.warnings.push('Binary file path is a placeholder and the file handle should be closed after the request.');
  }
  lines.push('', `response = requests.request(${python(model.method)}, url,` , ...kwargs.map((line, index) => `${line}${index < kwargs.length - 1 ? ',' : ''}`), ')', 'print(response.status_code)', 'print(response.text)');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePythonHttpClient(request) {
  const model = normalize(request);
  if (model.digest) model.warnings.push('Python http.client has no built-in Digest handler; use Python Requests for Digest challenge-response.');
  const url = queryUrl(model);
  const protocol = url.protocol === 'https:' ? 'HTTPSConnection' : 'HTTPConnection';
  const port = url.port ? `, ${Number(url.port)}` : '';
  const target = `${url.pathname || '/'}${url.search}`;
  const headers = { ...model.headers };
  if (model.basic) {
    const name = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization');
    if (name) delete headers[name];
  }
  if (model.bodyMode === 'urlencoded') setDefault(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  const lines = ['import base64', 'import http.client', 'from urllib.parse import urlencode', '',
    `connection = http.client.${protocol}(${python(url.hostname)}${port})`, `path = ${python(target)}`, `headers = ${python(headers)}`];
  let bodyExpression = 'None';
  if (model.basic) lines.push(`headers['Authorization'] = 'Basic ' + base64.b64encode(${python(`${model.basic[0]}:${model.basic[1]}`)}.encode()).decode()`);
  if (model.bodyMode === 'graphql') bodyExpression = python(JSON.stringify(model.body));
  else if (model.bodyMode === 'raw' && model.body !== null) bodyExpression = python(model.body);
  else if (model.bodyMode === 'urlencoded' && model.form.length) {
    lines.push(`form = ${python(model.form)}`, 'body = urlencode(form)'); bodyExpression = 'body';
  } else if (model.bodyMode === 'formdata' && model.files.length) model.warnings.push('http.client snippet omits multipart file fields; use Python Requests for multipart files.');
  else if (model.bodyMode === 'formdata' && model.form.length) model.warnings.push('http.client snippet omits multipart encoding; use Python Requests for multipart bodies.');
  else if (model.bodyMode === 'binary' && model.files.length) {
    lines.push(`with open(${python(model.files[0].filename)}, 'rb') as body_file:`, '    body = body_file.read()'); bodyExpression = 'body';
    model.warnings.push('Binary file path is a placeholder and must exist on the machine that runs this snippet.');
  }
  lines.push('', `connection.request(${python(model.method)}, path, body=${bodyExpression}, headers=headers)`, 'response = connection.getresponse()', 'response_body = response.read()', 'print(response.status)', "print(response_body.decode('utf-8', errors='replace'))", 'connection.close()');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function goTarget(model, request) {
  const url = new URL(model.url);
  for (const [key, value] of model.query) url.searchParams.append(key, value);
  const type = String(request.auth?.type || '').toLowerCase();
  const api = Object.fromEntries((request.auth?.values || []).map((item) => [String(item.key), String(item.value ?? '')]));
  if (type === 'apikey' && api.key && String(api.addTo || 'header').toLowerCase() === 'query') url.searchParams.set(api.key, api.value || '');
  return { url, type, api };
}

function goRequestBody(model, lines, imports) {
  let bodyVar = 'nil';
  if (model.bodyMode === 'graphql' || (model.bodyMode === 'raw' && model.body !== null)) {
    lines.push(`\tbody := strings.NewReader(${goString(model.bodyMode === 'graphql' ? JSON.stringify(model.body) : model.body)})`); bodyVar = 'body';
  } else if (model.bodyMode === 'urlencoded' && model.form.length) {
    lines.push('\tform := url.Values{}');
    for (const [key, value] of model.form) lines.push(`\tform.Add(${goString(key)}, ${goString(value)})`);
    lines.push('\tbody := strings.NewReader(form.Encode())'); bodyVar = 'body';
  } else if (model.bodyMode === 'formdata') {
    if (model.form.length || model.files.length) {
      imports.add('bytes'); imports.add('mime/multipart');
      if (model.files.length) imports.add('os');
      lines.push('\tvar payload bytes.Buffer', '\twriter := multipart.NewWriter(&payload)');
      for (const [key, value] of model.form) lines.push(`\tif err := writer.WriteField(${goString(key)}, ${goString(value)}); err != nil { panic(err) }`);
      for (const file of model.files) {
        lines.push(`\tfile_${model.files.indexOf(file)} , err := os.Open(${goString(file.filename)})`, '\tif err != nil { panic(err) }', `\tpart_${model.files.indexOf(file)}, err := writer.CreateFormFile(${goString(file.key)}, ${goString(file.filename.split(/[\\/]/).pop())})`, '\tif err != nil { file_' + model.files.indexOf(file) + '.Close(); panic(err) }', `\tif _, err := io.Copy(part_${model.files.indexOf(file)}, file_${model.files.indexOf(file)}); err != nil { file_${model.files.indexOf(file)}.Close(); panic(err) }`, `\tif err := file_${model.files.indexOf(file)}.Close(); err != nil { panic(err) }`);
      }
      lines.push('\tif err := writer.Close(); err != nil { panic(err) }', '\tbody := &payload'); bodyVar = 'body';
      model.headers['Content-Type'] = 'multipart/form-data; boundary=generated-at-runtime';
      lines.push('\tcontentType := writer.FormDataContentType()');
    }
  } else if (model.bodyMode === 'binary' && model.files.length) {
    imports.add('bytes'); imports.add('os');
    lines.push(`\tfileBody, err := os.ReadFile(${goString(model.files[0].filename)})`, '\tif err != nil { panic(err) }', '\tbody := bytes.NewReader(fileBody)'); bodyVar = 'body';
    model.warnings.push('Binary file path is a placeholder and must exist on the machine that runs this snippet.');
  }
  return bodyVar;
}

function prepareGoHeaders(type, api, model) {
  if (type === 'apikey' && api.key && String(api.addTo || 'header').toLowerCase() !== 'query') model.headers[api.key] = api.value || '';
  if (type === 'bearer' && api.token) model.headers.Authorization = `Bearer ${api.token}`;
  if (model.bodyMode === 'graphql' && !Object.keys(model.headers).some((key) => key.toLowerCase() === 'content-type')) model.headers['Content-Type'] = 'application/json';
  if (model.bodyMode === 'urlencoded' && !Object.keys(model.headers).some((key) => key.toLowerCase() === 'content-type')) model.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (model.bodyMode === 'formdata' && model.form.length + model.files.length && !Object.keys(model.headers).some((key) => key.toLowerCase() === 'content-type')) model.headers['Content-Type'] = 'multipart/form-data; boundary=generated-at-runtime';
  if (model.bodyMode === 'formdata' && model.form.length + model.files.length) model.headers['Content-Type'] = 'multipart/form-data; boundary=generated-at-runtime';
}

function writeGoHeaders(model, lines) {
  for (const [name, value] of Object.entries(model.headers)) {
    if (name.toLowerCase() === 'content-type' && model.bodyMode === 'formdata' && model.form.length + model.files.length) continue;
    lines.push(`\treq.Header.Set(${goString(name)}, ${goString(value)})`);
  }
  if (model.bodyMode === 'formdata' && model.form.length + model.files.length) lines.push('\treq.Header.Set("Content-Type", contentType)');
  if (model.basic) lines.push(`\treq.SetBasicAuth(${goString(model.basic[0])}, ${goString(model.basic[1])})`);
}

function generateGoNative(request) {
  const model = normalize(request);
  if (model.digest) model.warnings.push('The Go net/http snippet does not include a Digest challenge-response handler.');
  const { url, type, api } = goTarget(model, request);
  const imports = new Set(['fmt', 'io', 'net/http', 'net/url']);
  if (model.bodyMode === 'graphql' || (model.bodyMode === 'raw' && model.body !== null) || (model.bodyMode === 'urlencoded' && model.form.length)) imports.add('strings');
  const lines = ['package main', '', 'import ('];
  for (const value of [...imports].sort()) lines.push(`\t${JSON.stringify(value)}`);
  lines.push(')', '', 'func main() {', `\tendpoint, err := url.Parse(${goString(url.toString())})`, '\tif err != nil { panic(err) }');
  const bodyVar = goRequestBody(model, lines, imports);
  prepareGoHeaders(type, api, model);
  lines.push(`\treq, err := http.NewRequest(${goString(model.method)}, endpoint.String(), ${bodyVar})`, '\tif err != nil { panic(err) }');
  writeGoHeaders(model, lines);
  lines.push('\tclient := &http.Client{}', '\tresponse, err := client.Do(req)', '\tif err != nil { panic(err) }', '\tdefer response.Body.Close()', '\tresponseBody, err := io.ReadAll(response.Body)', '\tif err != nil { panic(err) }', '\tfmt.Println(response.Status)', '\tfmt.Println(string(responseBody))', '}');
  const importEnd = lines.indexOf(')');
  lines.splice(importEnd, 0, ...[...imports].sort().filter((value) => !lines.slice(0, importEnd).includes(`\t${JSON.stringify(value)}`)).map((value) => `\t${JSON.stringify(value)}`));
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePythonGoSnippet(request, language, variant) {
  const name = String(language || '').toLowerCase();
  const normalizedVariant = String(variant || '').toLowerCase();
  if (name === 'python' && normalizedVariant === 'requests') return generatePythonRequests(request);
  if (name === 'python' && ['http.client', 'http_client'].includes(normalizedVariant)) return generatePythonHttpClient(request);
  if (name === 'go' && ['native', 'net/http'].includes(normalizedVariant)) return generateGoNative(request);
  throw new Error('Unsupported Python or Go snippet variant.');
}

module.exports = { generatePythonGoSnippet, normalizeCodegenRequest: normalize };
