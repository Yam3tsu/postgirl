'use strict';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;
const OMIT_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
const TARGETS = Object.freeze({
  'csharp.HttpClient': ['csharp', 'HttpClient'],
  'csharp.RestSharp': ['csharp', 'RestSharp'],
  'java.OkHttp': ['java', 'OkHttp'],
  'java.Unirest': ['java', 'Unirest'],
  'kotlin.Okhttp': ['kotlin', 'Okhttp'],
  'objective-c.NSURLSession': ['objective-c', 'NSURLSession'],
  'swift.URLSession': ['swift', 'URLSession']
});

function text(value, label, maxBytes = 64 * 1024) {
  if (value === undefined || value === null) return '';
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${label} must be text or a scalar value.`);
  const result = String(value);
  if (result.includes('\0')) throw new Error(`${label} contains a NUL byte.`);
  if (Buffer.byteLength(result, 'utf8') > maxBytes) throw new Error(`${label} is too large.`);
  return result;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringLiteral(value) {
  const encoded = JSON.stringify(String(value));
  return encoded.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function readValues(auth) {
  if (auth === undefined || auth === null) return {};
  if (!isObject(auth)) throw new Error('Request authorization must be an object.');
  if (auth.values === undefined) return {};
  if (!Array.isArray(auth.values) || auth.values.length > 64) throw new Error('Request authorization values must be an array with at most 64 entries.');
  const values = Object.create(null);
  for (const item of auth.values) {
    if (!isObject(item)) throw new Error('Request authorization contains an invalid value.');
    const key = text(item.key, 'Authorization key', 200);
    if (key) values[key] = text(item.value, `Authorization ${key}`, 1024 * 1024);
  }
  return values;
}

function requestTarget(request) {
  const method = request.graphql
    ? 'POST'
    : text(request.method || 'GET', 'HTTP method', 32).trim().toUpperCase();
  if (!METHOD.test(method) || ['WEBSOCKET', 'GRPC', 'MQTT'].includes(method)) throw new Error('Code snippets require a valid HTTP method.');

  const inputUrl = text(request.url, 'Request URL', 8192).trim();
  let url;
  try { url = new URL(inputUrl); } catch { throw new Error('Request URL must be an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Request URL must use HTTP or HTTPS and must not contain credentials.');
  url.hash = '';
  return { url, method };
}

function appendQuery(request, url) {
  if (request.query !== undefined && (!Array.isArray(request.query) || request.query.length > 1000)) throw new Error('Request query must be an array with at most 1000 entries.');
  for (const row of request.query || []) {
    if (!isObject(row)) throw new Error('Request query contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = text(row.key, 'Query key', 4096);
    if (key) url.searchParams.append(key, text(row.value, `Query value for “${key}”`, 16 * 1024));
  }
}

function requestHeaders(request) {
  const headers = Object.create(null);
  const source = request.headers === undefined || request.headers === null ? {} : request.headers;
  if (!isObject(source) && !Array.isArray(source)) throw new Error('Request headers must be an object or key/value array.');
  if (Object.keys(source).length > 200) throw new Error('Request has too many headers.');
  const entries = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!isObject(item)) throw new Error('Request headers contain an invalid entry.');
      if (item.disabled !== true) entries.push([item.key, item.value]);
    }
  } else entries.push(...Object.entries(source));
  for (const [rawName, rawValue] of entries) {
    const name = text(rawName, 'Header name', 200).trim();
    if (!name && rawValue == null) continue;
    const value = text(rawValue, `Header “${name}”`, 16 * 1024);
    if (!name || !HEADER_NAME.test(name)) throw new Error(`Invalid request header name: ${name || '(empty)'}.`);
    if (/[\r\n]/.test(value)) throw new Error(`Request header “${name}” contains a line break.`);
    if (OMIT_HEADERS.has(name.toLowerCase())) continue;
    const prior = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
    if (prior) delete headers[prior];
    headers[name] = value;
  }
  return headers;
}

function applyApiKey(authValues, url, headers) {
  const name = authValues.key || '';
  if (name && (authValues.addTo || 'header').toLowerCase() === 'query') url.searchParams.append(name, authValues.value || '');
  else if (name) {
    if (!HEADER_NAME.test(name)) throw new Error(`Invalid API key header name: ${name}.`);
    const prior = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
    if (prior) delete headers[prior];
    headers[name] = authValues.value || '';
  }
}

function applyAuthorization(request, headers, warnings, url) {
  const auth = request.auth || { type: 'none' };
  const authType = text(auth.type || 'none', 'Authorization type', 64).toLowerCase();
  const authValues = readValues(auth);
  const existingAuthorization = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization');
  if (!['none', ''].includes(authType) && existingAuthorization) delete headers[existingAuthorization];
  if (authType === 'basic') {
    if (Object.hasOwn(authValues, 'username')) {
      const token = Buffer.from(`${authValues.username}:${authValues.password || ''}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
  } else if (authType === 'bearer') {
    if (authValues.token) headers.Authorization = `Bearer ${authValues.token}`;
  } else if (authType === 'oauth2code') {
    if (authValues.accessToken) headers.Authorization = `${authValues.tokenType || 'Bearer'} ${authValues.accessToken}`;
    else warnings.add('No current OAuth access token is available; authorize separately before running the snippet.');
    warnings.add('The snippet contains only the current OAuth access token; authorization and refresh are not generated.');
  } else if (authType === 'apikey') {
    applyApiKey(authValues, url, headers);
  } else if (!['none', ''].includes(authType)) warnings.add(`Authorization mode “${authType}” is not implemented by this generator.`);
}

function graphqlBody(request, headers) {
  let body;
  if (!isObject(request.graphql)) throw new Error('GraphQL request data must be an object.');
  const query = text(request.graphql.query, 'GraphQL query', 1024 * 1024);
  try { body = JSON.stringify({ query, variables: request.graphql.variables === undefined ? {} : request.graphql.variables }); }
  catch { throw new Error('GraphQL variables must be JSON-serializable.'); }
  if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw new Error('GraphQL body exceeds the 4 MiB snippet limit.');
  setDefaultHeader(headers, 'Content-Type', 'application/json');
  return body;
}

function encodedBody(request, headers) {
  if (!Array.isArray(request.bodyData) || request.bodyData.length > 1000) throw new Error('URL-encoded body must contain at most 1000 entries.');
  const form = new URLSearchParams();
  for (const row of request.bodyData) {
    if (!isObject(row)) throw new Error('URL-encoded body contains an invalid entry.');
    if (row.enabled === false) continue;
    const key = text(row.key, 'Form key', 4096);
    if (key) form.append(key, text(row.value, `Form value for “${key}”`, 64 * 1024));
  }
  const body = form.size ? form.toString() : null;
  if (Buffer.byteLength(body || '') > 4 * 1024 * 1024) throw new Error('URL-encoded body exceeds the 4 MiB snippet limit.');
  setDefaultHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  return body;
}

function normalize(request) {
  if (!isObject(request)) throw new Error('A request object is required.');
  const warnings = new Set();
  const { url, method } = requestTarget(request);

  appendQuery(request, url);

  const headers = requestHeaders(request);

  applyAuthorization(request, headers, warnings, url);

  let body = null;
  let bodyMode = text(request.bodyMode || 'none', 'Body mode', 32).toLowerCase();
  if (request.graphql !== undefined && request.graphql !== null) {
    body = graphqlBody(request, headers);
    bodyMode = 'graphql';
  } else if (bodyMode === 'raw') {
    body = text(request.body, 'Request body', 4 * 1024 * 1024);
    if (!body) body = null;
    if (body !== null) setDefaultHeader(headers, 'Content-Type', 'text/plain;charset=UTF-8');
  } else if (bodyMode === 'urlencoded') {
    body = encodedBody(request, headers);
  } else if (bodyMode === 'formdata') {
    warnings.add('Multipart body is omitted by this generator; add the multipart fields with the target client library.');
    const contentType = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
    if (contentType) delete headers[contentType];
  } else if (bodyMode === 'binary') {
    const filename = text(request.binaryFilename, 'Binary filename', 4096);
    warnings.add(filename
      ? `Binary file “${filename}” is omitted; load it with the target client library before sending.`
      : 'Binary request body has no source filename and was omitted.');
    setDefaultHeader(headers, 'Content-Type', text(request.binaryContentType || 'application/octet-stream', 'Binary content type', 512));
  } else if (!['none', ''].includes(bodyMode)) {
    warnings.add(`Body mode “${bodyMode}” is not represented in the snippet.`);
    bodyMode = 'unsupported';
  }

  if (['GET', 'HEAD'].includes(method) && body !== null) {
    warnings.add(`The local requester omits the body for ${method} requests; body fields are not generated.`);
    body = null;
  }
  if (/\{\{[^{}]+\}\}/.test(JSON.stringify({ url: url.toString(), headers, body }))) warnings.add('Unresolved {{variables}} remain literal; replace them with resolved values before running the snippet.');
  if (request.disableCookies !== true) warnings.add('The local Cookie Jar state is not included in the snippet.');

  return { method, url: url.toString(), headers, body, bodyMode, warnings: [...warnings] };
}

function setDefaultHeader(headers, name, value) {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) headers[name] = value;
}

function contentType(model) {
  return Object.entries(model.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || 'application/octet-stream';
}

function headersExceptContentType(model) {
  return Object.entries(model.headers).filter(([key]) => key.toLowerCase() !== 'content-type');
}

function requiresRequestBody(method) {
  return ['POST', 'PUT', 'PATCH', 'PROPPATCH', 'REPORT'].includes(method);
}

function csharpMethod(method) {
  return `new HttpMethod(${stringLiteral(method)})`;
}

function generateCSharpHttpClient(model) {
  const lines = ['using System;', 'using System.Net.Http;', 'using System.Text;', '', 'using var client = new HttpClient();', `using var request = new HttpRequestMessage(${csharpMethod(model.method)}, ${stringLiteral(model.url)});`];
  if (model.body !== null) lines.push(`request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(${stringLiteral(model.body)}));`);
  else if (Object.keys(model.headers).some((key) => key.toLowerCase() === 'content-type')) model.warnings.push('Content-Type is omitted because this request has no body.');
  for (const [key, value] of headersExceptContentType(model)) lines.push(`request.Headers.TryAddWithoutValidation(${stringLiteral(key)}, ${stringLiteral(value)});`);
  if (model.body !== null) lines.push(`request.Content.Headers.TryAddWithoutValidation("Content-Type", ${stringLiteral(contentType(model))});`);
  lines.push('', 'using var response = await client.SendAsync(request);', 'var responseBody = await response.Content.ReadAsStringAsync();', 'Console.WriteLine((int)response.StatusCode);', 'Console.WriteLine(responseBody);');
  return lines.join('\n');
}

function restSharpMethod(method) {
  const aliases = { GET: 'Get', POST: 'Post', PUT: 'Put', DELETE: 'Delete', PATCH: 'Patch', HEAD: 'Head', OPTIONS: 'Options' };
  if (aliases[method]) return `Method.${aliases[method]}`;
  return null;
}

function generateCSharpRestSharp(model) {
  const lines = ['using RestSharp;', '', `var client = new RestClient(${stringLiteral(model.url)});`];
  const verb = restSharpMethod(model.method);
  if (!verb) model.warnings.push(`RestSharp target maps method “${model.method}” to GET; change the Method value for this verb.`);
  lines.push(`var request = new RestRequest(${verb || 'Method.Get'});`);
  for (const [key, value] of headersExceptContentType(model)) lines.push(`request.AddHeader(${stringLiteral(key)}, ${stringLiteral(value)});`);
  if (model.body !== null) lines.push(`request.AddStringBody(${stringLiteral(model.body)}, ${stringLiteral(contentType(model))});`);
  else if (Object.keys(model.headers).some((key) => key.toLowerCase() === 'content-type')) model.warnings.push('Content-Type is omitted because this request has no body.');
  lines.push('', 'var response = await client.ExecuteAsync(request);', 'Console.WriteLine((int)response.StatusCode);', 'Console.WriteLine(response.Content);');
  return lines.join('\n');
}

function generateJavaOkHttp(model) {
  const lines = ['import java.io.IOException;', 'import java.nio.charset.StandardCharsets;', 'import java.util.Base64;', 'import okhttp3.MediaType;', 'import okhttp3.OkHttpClient;', 'import okhttp3.Request;', 'import okhttp3.RequestBody;', 'import okhttp3.Response;', '', 'OkHttpClient client = new OkHttpClient();'];
  const body = model.body === null
    ? (requiresRequestBody(model.method) ? 'RequestBody.create(MediaType.parse("application/octet-stream"), "")' : 'null')
    : `RequestBody.create(MediaType.parse(${stringLiteral(contentType(model))}), ${stringLiteral(model.body)})`;
  lines.push(`Request request = new Request.Builder().url(${stringLiteral(model.url)})`);
  for (const [key, value] of Object.entries(model.headers)) lines.push(`    .addHeader(${stringLiteral(key)}, ${stringLiteral(value)})`);
  lines.push(`    .method(${stringLiteral(model.method)}, ${body})`, '    .build();', 'try (Response response = client.newCall(request).execute()) {', '    System.out.println(response.code());', '    System.out.println(response.body() == null ? "" : response.body().string());', '}');
  return lines.join('\n');
}

function generateJavaUnirest(model) {
  const lines = ['import kong.unirest.HttpResponse;', 'import kong.unirest.Unirest;', '', `var request = Unirest.request(${stringLiteral(model.method)}, ${stringLiteral(model.url)});`];
  for (const [key, value] of Object.entries(model.headers)) lines.push(`request.header(${stringLiteral(key)}, ${stringLiteral(value)});`);
  if (model.body !== null) lines.push(`request.body(${stringLiteral(model.body)});`);
  lines.push('HttpResponse<String> response = request.asString();', 'System.out.println(response.getStatus());', 'System.out.println(response.getBody());');
  return lines.join('\n');
}

function generateKotlinOkHttp(model) {
  const lines = ['import java.nio.charset.StandardCharsets', 'import java.util.Base64', 'import okhttp3.MediaType.Companion.toMediaType', 'import okhttp3.Request', 'import okhttp3.RequestBody.Companion.toRequestBody', 'import okhttp3.OkHttpClient', '', 'val client = OkHttpClient()'];
  const body = model.body === null
    ? (requiresRequestBody(model.method) ? 'ByteArray(0).toRequestBody("application/octet-stream".toMediaType())' : 'null')
    : `${stringLiteral(model.body)}.toRequestBody(${stringLiteral(contentType(model))}.toMediaType())`;
  lines.push(`val request = Request.Builder().url(${stringLiteral(model.url)})`);
  for (const [key, value] of Object.entries(model.headers)) lines.push(`    .addHeader(${stringLiteral(key)}, ${stringLiteral(value)})`);
  lines.push(`    .method(${stringLiteral(model.method)}, ${body})`, '    .build()', 'client.newCall(request).execute().use { response ->', '    println(response.code)', '    println(response.body?.string().orEmpty())', '}');
  return lines.join('\n');
}

function generateObjectiveC(model) {
  const objc = (value) => `@${stringLiteral(value)}`;
  const lines = ['#import <Foundation/Foundation.h>', '', `NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:${objc(model.url)}]];`, `request.HTTPMethod = ${objc(model.method)};`];
  for (const [key, value] of Object.entries(model.headers)) lines.push(`[request setValue:${objc(value)} forHTTPHeaderField:${objc(key)}];`);
  if (model.body !== null) lines.push(`request.HTTPBody = [${objc(model.body)} dataUsingEncoding:NSUTF8StringEncoding];`);
  lines.push('', 'NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {', '    if (error) { NSLog(@"%@", error); return; }', '    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;', '    NSLog(@"%ld", (long)http.statusCode);', '    NSLog(@"%@", [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);', '}];', '[task resume];');
  return lines.join('\n');
}

function generateSwift(model) {
  const lines = ['import Foundation', '', `var request = URLRequest(url: URL(string: ${stringLiteral(model.url)})!)`, `request.httpMethod = ${stringLiteral(model.method)}`];
  for (const [key, value] of Object.entries(model.headers)) lines.push(`request.setValue(${stringLiteral(value)}, forHTTPHeaderField: ${stringLiteral(key)})`);
  if (model.body !== null) lines.push(`request.httpBody = ${stringLiteral(model.body)}.data(using: .utf8)`);
  lines.push('', 'let task = URLSession.shared.dataTask(with: request) { data, response, error in', '    if let error = error { print(error); return }', '    if let response = response as? HTTPURLResponse { print(response.statusCode) }', '    if let data = data { print(String(decoding: data, as: UTF8.self)) }', '}', 'task.resume()');
  return lines.join('\n');
}

function generateCompiledLanguageSnippet(request, { language, variant } = {}) {
  const key = `${String(language || '').toLowerCase()}.${String(variant || '')}`;
  const target = TARGETS[key];
  if (!target) throw new Error(`Unsupported compiled-language code snippet target: ${language || ''} ${variant || ''}.`);
  const model = normalize(request);
  let snippet;
  if (key === 'csharp.HttpClient') snippet = generateCSharpHttpClient(model);
  else if (key === 'csharp.RestSharp') snippet = generateCSharpRestSharp(model);
  else if (key === 'java.OkHttp') snippet = generateJavaOkHttp(model);
  else if (key === 'java.Unirest') snippet = generateJavaUnirest(model);
  else if (key === 'kotlin.Okhttp') snippet = generateKotlinOkHttp(model);
  else if (key === 'objective-c.NSURLSession') snippet = generateObjectiveC(model);
  else snippet = generateSwift(model);
  if (request.tests || request.preRequest) model.warnings.push('Pre-request and test scripts are not represented in the snippet.');
  return { snippet, warnings: [...new Set(model.warnings)] };
}

module.exports = { generateCompiledLanguageSnippet, COMPILED_CODEGEN_TARGETS: Object.freeze(Object.keys(TARGETS)) };
