'use strict';

const { importCollectionV21 } = require('./collection.cjs');

const MAX_HAR_BYTES = 25 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_HEADERS_PER_ENTRY = 200;
const MAX_QUERY_PER_ENTRY = 1000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BINARY_BYTES = 32 * 1024 * 1024;
const MAX_WARNINGS = 100;
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function parseHarDocument(input) {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > MAX_HAR_BYTES) throw new Error('HAR file exceeds the 25 MiB import limit.');
    try { return JSON.parse(input); }
    catch { throw new Error('HAR file is not valid JSON.'); }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('HAR document must be a JSON object.');
  try {
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_HAR_BYTES) throw new Error('HAR file exceeds the 25 MiB import limit.');
  } catch (error) {
    if (error.message.includes('25 MiB')) throw error;
    throw new Error('HAR document must be valid JSON data.', { cause: error });
  }
  return input;
}

function collectionName(value, har) {
  const candidate = String(value || har.log.title || har.log.creator?.name || 'HAR import').split(/[\\/]/).pop();
  const name = candidate.replace(/\.har$/i, '').trim().slice(0, 160);
  return name || 'HAR import';
}

function warn(warnings, message) {
  if (warnings.length < MAX_WARNINGS) warnings.push(message.slice(0, 300));
}

function decodeBase64(value, index) {
  const compact = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new Error('Entry ' + index + ' has an invalid base64 request body.');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) {
    throw new Error('Entry ' + index + ' has an invalid base64 request body.');
  }
  if (bytes.length > MAX_BODY_BYTES) throw new Error('Entry ' + index + ' request body exceeds 10 MiB.');
  return bytes;
}

function normalizeQuery(request, url) {
  const supplied = Array.isArray(request.queryString) ? request.queryString : null;
  const entries = supplied || [...url.searchParams].map(([name, value]) => ({ name, value }));
  if (entries.length > MAX_QUERY_PER_ENTRY) throw new Error('query parameter count exceeds 1,000');
  return entries.map((entry) => ({
    key: String(entry?.name ?? ''),
    value: String(entry?.value ?? ''),
    disabled: false
  }));
}

function normalizeHeaders(request, index, warnings) {
  const source = Array.isArray(request.headers) ? request.headers : [];
  if (source.length > MAX_HEADERS_PER_ENTRY) throw new Error('header count exceeds 200');
  const headers = [];
  for (const header of source) {
    const key = String(header?.name ?? '');
    const value = String(header?.value ?? '');
    if (key.startsWith(':')) {
      warn(warnings, 'Entry ' + index + ': skipped HTTP/2 pseudo-header ' + key + '.');
      continue;
    }
    if (!HEADER_TOKEN.test(key) || /[\r\n]/.test(value)) {
      warn(warnings, 'Entry ' + index + ': skipped an invalid HTTP header.');
      continue;
    }
    headers.push({ key, value });
  }
  if (!headers.some((header) => header.key.toLowerCase() === 'cookie') && Array.isArray(request.cookies)) {
    const cookies = request.cookies.filter((cookie) => cookie && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(String(cookie.name || '')) && !/[;\r\n]/.test(String(cookie.value ?? '')));
    if (cookies.length) headers.push({ key: 'Cookie', value: cookies.map((cookie) => String(cookie.name) + '=' + String(cookie.value ?? '')).join('; ') });
  }
  return headers;
}

function harBodyFields(postData) {
  const mimeType = String(postData.mimeType || '').trim();
  const params = Array.isArray(postData.params) ? postData.params : [];
  const text = typeof postData.text === 'string' ? postData.text : '';
  if (postData.encoding !== 'base64' && Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Error('request body exceeds 10 MiB');
  if (Buffer.byteLength(JSON.stringify(params), 'utf8') > MAX_BODY_BYTES) throw new Error('request form data exceeds 10 MiB');
  const isMultipart = /^multipart\/form-data\b/i.test(mimeType);
  const isUrlEncoded = /^application\/x-www-form-urlencoded\b/i.test(mimeType);
  return { isMultipart, params, isUrlEncoded, text, mimeType };
}

function normalizePostData(postData, index, headers, archive) {
  const { warnings, binaryPayloads } = archive;
  if (!postData || typeof postData !== 'object') return undefined;
  const { isMultipart, params, isUrlEncoded, text, mimeType } = harBodyFields(postData);
  if (isMultipart && params.length) {
    const formdata = params.map((param) => {
      const filename = String(param?.fileName || '');
      if (filename) warn(warnings, 'Entry ' + index + ': multipart file ' + filename + ' is a path placeholder; select the file again before sending.');
      return filename
        ? { key: String(param?.name ?? ''), type: 'file', src: filename }
        : { key: String(param?.name ?? ''), type: 'text', value: String(param?.value ?? '') };
    });
    return { mode: 'formdata', formdata };
  }
  if (isUrlEncoded && (params.length || text)) {
    const fields = params.length
      ? params.map((param) => ({ key: String(param?.name ?? ''), value: String(param?.value ?? '') }))
      : [...new URLSearchParams(text)].map(([key, value]) => ({ key, value }));
    return { mode: 'urlencoded', urlencoded: fields };
  }
  if (postData.encoding === 'base64') {
    const bytes = decodeBase64(text, index);
    archive.totalBinary += bytes.length;
    if (archive.totalBinary > MAX_TOTAL_BINARY_BYTES) throw new Error('HAR decoded request bodies exceed the 32 MiB total limit.');
    const filename = 'har-request-' + index + '.bin';
    binaryPayloads.push({ itemIndex: archive.sourceItems.length, bytes: bytes.toString('base64'), filename, contentType: mimeType || 'application/octet-stream' });
    return { mode: 'file', file: { src: filename } };
  }
  if (text || params.length) {
    if (params.length) warn(warnings, 'Entry ' + index + ': form parameters for this mime type were not mapped to structured fields.');
    if (params.some((param) => param?.fileName)) {
      warn(warnings, 'Entry ' + index + ': file upload parts without a multipart mime type were imported as text.');
    }
    if (mimeType && !headers.some((header) => header.key.toLowerCase() === 'content-type')) {
      headers.push({ key: 'Content-Type', value: mimeType });
    }
    return { mode: 'raw', raw: text };
  }
  return undefined;
}

function validatedArchive(input) {
  const har = parseHarDocument(input);
  if (!har.log || typeof har.log !== 'object' || !Array.isArray(har.log.entries)) throw new Error('JSON non riconosciuto come archivio HAR.');
  if (har.log.version && !/^1\./.test(String(har.log.version))) throw new Error('Only HAR 1.x documents are supported.');
  if (har.log.entries.length > MAX_ENTRIES) throw new Error('HAR contains more than 5,000 entries.');
  return har;
}

function appendHarEntry(archive, index, { request, parsedUrl, rawUrl, method }) {
  const { warnings, sourceItems } = archive;
  try {
    const headers = normalizeHeaders(request, index + 1, warnings);
    const query = normalizeQuery(request, parsedUrl);
    const body = normalizePostData(request.postData, index + 1, headers, archive);
    const collectionUrl = { raw: rawUrl, query };
    const item = {
      name: String(request.comment || method + ' ' + rawUrl).slice(0, 240),
      request: { method, url: collectionUrl, header: headers, ...(body ? { body } : {}) }
    };
    sourceItems.push(item);
  } catch (error) {
    warn(warnings, 'Entry ' + (index + 1) + ': ' + error.message + '; skipped.');
  }
}

function fromHar(input, options = {}) {
  const har = validatedArchive(input);

  const archive = { warnings: [], binaryPayloads: [], totalBinary: 0, sourceItems: [] };
  const { warnings, binaryPayloads, sourceItems } = archive;
  for (let index = 0; index < har.log.entries.length; index++) {
    const entry = har.log.entries[index];
    const request = entry?.request;
    if (!request || typeof request !== 'object') {
      warn(warnings, 'Entry ' + (index + 1) + ': missing request object; skipped.');
      continue;
    }
    const method = String(request.method || 'GET').toUpperCase();
    if (!/^[!#$%&'*+.^_`|~0-9A-Z-]+$/.test(method)) {
      warn(warnings, 'Entry ' + (index + 1) + ': invalid HTTP method; skipped.');
      continue;
    }
    let parsedUrl;
    const rawUrl = String(request.url || '');
    try { parsedUrl = new URL(rawUrl); }
    catch {
      warn(warnings, 'Entry ' + (index + 1) + ': invalid URL; skipped.');
      continue;
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
      warn(warnings, 'Entry ' + (index + 1) + ': only HTTP(S) URLs without embedded credentials are supported; skipped.');
      continue;
    }

    appendHarEntry(archive, index, { request, parsedUrl, rawUrl, method });
  }
  if (!sourceItems.length) throw new Error(warnings[0] || 'HAR contains no supported HTTP requests.');

  const collection = importCollectionV21({ info: { name: collectionName(options.name, har) }, item: sourceItems });
  for (const payload of binaryPayloads) {
    const item = collection.items[payload.itemIndex];
    if (!item) continue;
    item.bodyMode = 'binary';
    item.body = '';
    item.binaryBase64 = payload.bytes;
    item.binaryFilename = payload.filename;
    item.binaryContentType = payload.contentType;
  }
  if (warnings.length === MAX_WARNINGS) warnings.push('Additional import warnings were omitted.');
  return { collection, warnings };
}

module.exports = { fromHar, MAX_HAR_BYTES, MAX_ENTRIES, MAX_BODY_BYTES, MAX_TOTAL_BINARY_BYTES };
