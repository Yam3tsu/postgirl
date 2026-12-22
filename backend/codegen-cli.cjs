'use strict';

const { normalizeCodegenRequest } = require('./codegen-python-go.cjs');

function quotePosix(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function finalUrl(model) {
  const url = new URL(model.url);
  for (const [key, value] of model.query) url.searchParams.append(key, value);
  return url;
}

function requestBody(model) {
  if (model.bodyMode === 'graphql') return JSON.stringify(model.body);
  if (model.bodyMode === 'raw' && model.body !== null) return model.body;
  if (model.bodyMode === 'urlencoded') return new URLSearchParams(model.form).toString();
  return '';
}

function headersFor(model, { basicAsHeader = false } = {}) {
  const headers = { ...model.headers };
  if (model.basic && basicAsHeader) {
    const prior = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
    if (prior) delete headers[prior];
    headers.Authorization = `Basic ${Buffer.from(`${model.basic[0]}:${model.basic[1]}`).toString('base64')}`;
  }
  return headers;
}

function appendHttpieBody(model, args) {
  if (model.bodyMode === 'urlencoded' && model.form.length) {
    args.push('--form');
    for (const [key, value] of model.form) args.push(`${key}=${value}`);
  } else if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) {
    args.push('--multipart');
    for (const [key, value] of model.form) args.push(`${key}=${value}`);
    for (const { key, filename } of model.files) args.push(`${key}@${filename}`);
    model.warnings.push('Multipart file paths are placeholders and must exist on the machine that runs this command.');
  } else {
    const body = requestBody(model);
    if (body) args.push('--raw', body);
    if (model.bodyMode === 'binary' && model.files.length) model.warnings.push('The binary file body is not embedded in the HTTPie command.');
    if (model.bodyMode === 'formdata' && !model.files.length) model.warnings.push('Multipart fields are not represented in the HTTPie command.');
  }
}

function generateHttpie(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model);
  const args = ['http', '--follow', model.method, url.toString()];
  if (model.basic) args.push('--auth', `${model.basic[0]}:${model.basic[1]}`);
  const headers = headersFor(model);
  for (const [name, value] of Object.entries(headers)) args.push(`${name}:${value}`);
  appendHttpieBody(model, args);
  if (['GET', 'HEAD'].includes(model.method) && (model.body || model.form.length || model.files.length)) model.warnings.push(`The local requester omits the body for ${model.method} requests; body fields are not generated.`);
  if (model.basic) model.warnings.push('Basic credentials appear in the command line; review them before copying or sharing.');
  return { snippet: args.map(quotePosix).join(' \\\n  '), warnings: [...new Set(model.warnings)] };
}

function generateWget(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model);
  const args = ['wget', '--output-document=-', `--method=${model.method}`];
  const headers = headersFor(model, { basicAsHeader: true });
  for (const [name, value] of Object.entries(headers)) args.push(`--header=${name}: ${value}`);
  const body = requestBody(model);
  if (body && !['GET', 'HEAD'].includes(model.method)) args.push(`--body-data=${body}`);
  if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) model.warnings.push('wget snippet omits multipart encoding; use HTTPie for multipart requests.');
  if (model.bodyMode === 'binary' && model.files.length) model.warnings.push('Binary file contents are not embedded in the wget command.');
  if (['GET', 'HEAD'].includes(model.method) && (body || model.form.length || model.files.length)) model.warnings.push(`The local requester omits the body for ${model.method} requests; body fields are not generated.`);
  return { snippet: [...args, url.toString()].map(quotePosix).join(' \\\n  '), warnings: [...new Set(model.warnings)] };
}

function generateHttpMessage(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model);
  const target = `${url.pathname || '/'}${url.search}`;
  const headers = headersFor(model, { basicAsHeader: true });
  if (!Object.keys(headers).some((name) => name.toLowerCase() === 'host')) headers.Host = url.host;
  const lines = [`${model.method} ${target} HTTP/1.1`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), ''];
  const body = requestBody(model);
  if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(body);
  if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) model.warnings.push('Multipart body fields and file contents are not serialized into the HTTP message.');
  else if (model.files.length) model.warnings.push('File contents are not embedded in the HTTP message.');
  if (['GET', 'HEAD'].includes(model.method) && (body || model.form.length || model.files.length)) model.warnings.push(`The local requester omits the body for ${model.method} requests; body fields are not generated.`);
  return { snippet: lines.join('\r\n'), warnings: [...new Set(model.warnings)] };
}

function generateCliLanguageSnippet(request, language, variant) {
  const name = String(language || '').toLowerCase();
  const normalizedVariant = String(variant || '').toLowerCase();
  if (name === 'shell' && normalizedVariant === 'httpie') return generateHttpie(request);
  if (name === 'shell' && normalizedVariant === 'wget') return generateWget(request);
  if (name === 'http' && normalizedVariant === 'http') return generateHttpMessage(request);
  throw new Error('Unsupported HTTP or shell snippet variant.');
}

module.exports = { generateCliLanguageSnippet };
