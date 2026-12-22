const { FormData } = require('undici');

function interpolate(value, values) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, key) => {
    const entry = values && Object.hasOwn(values, key) ? values[key] : undefined;
    return entry == null ? whole : String(entry);
  });
}

function interpolateDeep(value, values) {
  if (typeof value === 'string') return interpolate(value, values);
  if (Array.isArray(value)) return value.map((item) => interpolateDeep(item, values));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateDeep(item, values)]));
  return value;
}

function setDefaultHeader(headers, name, value) {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === String(name).toLowerCase())) headers[name] = value;
}

function urlEncodedBody(input, values, headers) {
  const parameters = new URLSearchParams();
  for (const field of input.bodyData || []) {
    if (field.enabled === false || !field.key) continue;
    if (field.type === 'file') throw new Error('Files are not supported in x-www-form-urlencoded bodies.');
    parameters.append(interpolate(String(field.key), values), interpolate(String(field.value ?? ''), values));
  }
  setDefaultHeader(headers, 'content-type', 'application/x-www-form-urlencoded');
  return parameters.toString();
}

function multipartBody(input, values, headers) {
  const form = new FormData();
  for (const field of input.bodyData || []) {
    if (field.enabled === false || !field.key) continue;
    const key = interpolate(String(field.key), values);
    if (field.type === 'file') {
      if (!field.fileBase64) throw new Error(`Select the file for form field “${field.key}” before sending.`);
      const filename = String(field.filename || 'upload.bin').replace(/[\\/\0]/g, '_');
      const file = new Blob([Buffer.from(field.fileBase64, 'base64')], { type: field.contentType || 'application/octet-stream' });
      form.append(key, file, filename);
    } else form.append(key, interpolate(String(field.value ?? ''), values));
  }
  for (const header of Object.keys(headers)) if (header.toLowerCase() === 'content-type') delete headers[header];
  return form;
}

function binaryBody(input, headers) {
  const encoded = input.binaryBase64 || '';
  if (!encoded) throw new Error('Select a binary file before sending.');
  if (encoded.length > Math.ceil((10 * 1024 * 1024) / 3) * 4) throw new Error('Binary file data is invalid or exceeds 10 MiB.');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength > 10 * 1024 * 1024 || bytes.toString('base64') !== encoded) throw new Error('Binary file data is invalid or exceeds 10 MiB.');
  setDefaultHeader(headers, 'content-type', input.binaryContentType || 'application/octet-stream');
  return bytes;
}

function prepareBody(input, values, headers) {
  let body = input.body == null ? undefined : interpolate(String(input.body), values);
  if (input.bodyMode === 'urlencoded') body = urlEncodedBody(input, values, headers);
  else if (input.bodyMode === 'formdata') body = multipartBody(input, values, headers);
  else if (input.bodyMode === 'binary') body = binaryBody(input, headers);
  if (input.graphql) {
    setDefaultHeader(headers, 'content-type', 'application/json');
    body = JSON.stringify({
      query: interpolate(input.graphql.query || '', values),
      variables: interpolateDeep(input.graphql.variables || {}, values)
    });
  }
  return body;
}

function prepareRequestInput(input, values) {
  const method = input.graphql ? 'POST' : String(input.method || 'GET').toUpperCase();
  const url = interpolate(input.url || '', values);
  if (!/^https?:\/\//i.test(url)) throw new Error('Inserisci un URL http:// o https:// valido.');
  const requestUrl = new URL(url);
  for (const parameter of input.query || []) {
    if (parameter.enabled === false || !parameter.key) continue;
    requestUrl.searchParams.append(interpolate(String(parameter.key), values), interpolate(String(parameter.value ?? ''), values));
  }
  const headers = {};
  for (const [key, value] of Object.entries(input.headers || {})) {
    if (key && value != null && String(value) !== '') headers[String(key)] = interpolate(String(value), values);
  }
  const body = prepareBody(input, values, headers);
  return { method, requestUrl, headers, body };
}

module.exports = { prepareRequestInput, interpolate, interpolateDeep, setDefaultHeader };
