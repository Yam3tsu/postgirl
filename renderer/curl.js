// Shared by the URL field and the explicit Collection importer. Treat the
// input strictly as text. No process, environment or filesystem access.
(function (root) {
'use strict';

const COMMAND = /^\s*(?:(?:\$|&)\s+)?(['"]?)(?:\/(?:usr\/)?(?:local\/)?bin\/)?curl(?:\.exe)?\1(?=\s|$)/i;
function isCurlCommand(value) {
  return typeof value === 'string' && COMMAND.test(value);
}

const VALUE_OPTIONS = new Set([
  '--json', '--url-query', '-m', '-X', '--request', '-H', '--header', '-u', '--user', '-d', '--data', '--data-raw', '--data-ascii', '--data-binary', '--data-urlencode',
  '-F', '--form', '--form-string', '--url', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-x', '--proxy',
  '-o', '--output', '--connect-timeout', '--max-time', '--retry', '--retry-delay', '--interface', '--cacert', '--cert', '--key',
  '--proxy-user', '--resolve', '--request-target', '--unix-socket', '--limit-rate', '--max-redirs', '--proto', '--proto-redir', '--oauth2-bearer'
]);
const FLAG_OPTIONS = new Set([
  '-g', '-f', '-4', '-6', '--http1.0', '--basic', '--digest', '-G', '--get', '-I', '--head', '-L', '--location', '--compressed', '-i', '--include', '-s', '--silent', '-S', '--show-error',
  '-k', '--insecure', '--http1.1', '--http2', '--http2-prior-knowledge', '--http3', '--globoff', '--path-as-is', '--fail',
  '--fail-with-body', '-v', '--verbose', '--no-buffer', '--raw', '--location-trusted', '--disable', '--progress-bar', '-N', '--no-keepalive'
]);

function commandText(source) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('Paste a curl command first.');
  if (source.length > 1024 * 1024 || new Blob([source]).size > 1024 * 1024) throw new Error('curl commands are limited to 1 MiB.');
  let text = source.replace(COMMAND, '');
  // Chrome's "Copy as cURL (cmd)" uses caret-escaped delimiters.
  if (/\^"/.test(text) && !text.includes("'")) text = text.replace(/\^(.)/g, '$1');
  const powershell = /^\s*&\s+curl/i.test(source) || /`\r?\n/.test(text);
  text = text.replace(/(?:\\|\^|`)\r?\n/g, '');
  return { text, powershell };
}

function readAnsiCharacter(text, index) {
  const char = text[index];
  if (char === "'") return { value: '', index, quote: '' };
  if (char !== '\\') return { value: char, index, quote: 'ansi' };
  const escape = text[++index];
  const control = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', a: '\x07', e: '\x1b', "'": "'", '"': '"', '\\': '\\' };
  const hex = escape === 'x' ? text.slice(index + 1, index + 3).match(/^[a-f0-9]{1,2}/i)?.[0] : '';
  if (hex) return { value: String.fromCharCode(parseInt(hex, 16)), index: index + hex.length, quote: 'ansi' };
  return { value: control[escape] ?? '\\' + escape, index, quote: 'ansi' };
}

function preserveBackslash(quote, next) {
  if (quote === '"') return !['"', '\\', '$', '`'].includes(next);
  return !quote && /[A-Za-z0-9]/.test(next);
}

function isDoubledQuote(text, index, powershell) {
  return powershell && text[index] === "'" && text[index + 1] === "'";
}

function tokenizeCurl(source) {
  const { text, powershell } = commandText(source);
  const tokens = [];
  let token = ''; let quote = ''; let started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (!quote && char === '$' && text[index + 1] === "'") {
      quote = 'ansi'; index++; started = true; continue;
    }
    if (quote === 'ansi') {
      const part = readAnsiCharacter(text, index);
      token += part.value;
      quote = part.quote;
      index = part.index;
      continue;
    }
    if (quote === "'") {
      if (isDoubledQuote(text, index, powershell)) { token += "'"; index++; }
      else if (char === "'") quote = '';
      else token += char;
      continue;
    }
    if (char === '\\') {
      if (index + 1 < text.length) {
        const next = text[index + 1];
        if (preserveBackslash(quote, next)) { token += char; started = true; continue; }
        token += text[++index]; started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = '';
      else token += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (/\s/.test(char)) {
      if (started) { tokens.push(token); token = ''; started = false; }
      continue;
    }
    token += char; started = true;
  }
  if (quote) throw new Error('curl command contains an unterminated quote.');
  if (started) tokens.push(token);
  return tokens;
}

function encodeParameter(value) {
  const equals = value.indexOf('=');
  return equals < 0 ? encodeURIComponent(value)
    : value.slice(0, equals + 1) + encodeURIComponent(value.slice(equals + 1));
}

function parseHeader(value, addHeader) {
  const colon = value.indexOf(':');
  if (colon < 1) throw new Error('Invalid curl header. Use Name: value.');
  const name = value.slice(0, colon).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value)) throw new Error('Invalid curl header name or value.');
  addHeader(name, value.slice(colon + 1).trim());
}

function formParameter(value, bodyData, warnings, asString = false) {
  const equals = value.indexOf('=');
  if (equals < 1) throw new Error('Invalid curl form field. Use key=value.');
  const key = value.slice(0, equals);
  let field = value.slice(equals + 1);
  const fileField = !asString && /^[@<]/.test(field);
  if (!asString && !fileField) field = field.replace(/^"(.*)"$/, '$1');
  let filename = ''; let contentType = '';
  if (fileField) {
    const options = field.slice(1).split(';');
    filename = options.shift().replace(/^"(.*)"$/, '$1');
    contentType = options.find((part) => part.startsWith('type='))?.slice(5) || '';
    filename = options.find((part) => part.startsWith('filename='))?.slice(9) || filename;
    field = '';
    warnings.push(`Form file “${filename}” was imported by name only; select it again in the request editor.`);
  }
  bodyData.push({ key, value: field, type: fileField ? 'file' : 'text', filename, contentType, fileBase64: '', enabled: true });
}

function splitOption(token, setFlag) {
  // Combined short flags may end in an option with an attached argument.
  if (!token.startsWith('--')) {
    let position = 1;
    while (position < token.length - 1 && FLAG_OPTIONS.has('-' + token[position])) setFlag('-' + token[position++]);
    if (position > 1) token = '-' + token.slice(position);
  }
  const equals = token.startsWith('--') ? token.indexOf('=') : -1;
  const attached = token.length > 2 && VALUE_OPTIONS.has(token.slice(0, 2));
  const option = equals > 0 ? token.slice(0, equals) : attached ? token.slice(0, 2) : token;
  const value = equals > 0 ? token.slice(equals + 1) : attached ? token.slice(2) : undefined;
  return { option, value };
}

function parseOptions(tokens, args) {
  let positionalOnly = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!positionalOnly && token === '--') { positionalOnly = true; continue; }
    if (positionalOnly || !token.startsWith('-') || token === '-') {
      args.setUrl(token);
      continue;
    }
    const { option, value } = splitOption(token, args.setFlag);
    if (VALUE_OPTIONS.has(option)) {
      const argument = value === undefined ? tokens[++index] : value;
      if (argument === undefined) throw new Error(`Missing value for curl option ${option}.`);
      args.setValue(option, argument);
    } else if (FLAG_OPTIONS.has(option)) args.setFlag(option);
    else throw new Error(`Unsupported curl option: ${option.split('=')[0].slice(0, 64)}`);
  }
}

function createArguments() {
  const headers = {};
  const warnings = [];
  const data = [];
  const forms = [];
  const query = [];
  const names = new Map();
  function addHeader(name, value) {
    if (/[\r\n\0]/.test(value)) throw new Error('Invalid curl header value.');
    const key = name.toLowerCase();
    const existing = names.get(key);
    if (existing) headers[existing] += (key === 'cookie' ? '; ' : ', ') + value;
    else {
      names.set(key, name);
      Object.defineProperty(headers, name, { value, enumerable: true, writable: true });
    }
  }
  const args = { headers, warnings, data, forms, query, names, addHeader, setFlag, setValue, setUrl, url: '', binaryFilePath: '' };

  function setUrl(value) {
    if (args.url) throw new Error('Only one URL can be imported at a time.');
    args.url = value;
  }

  function setFlag(option) {
    if (option === '-G' || option === '--get') args.useGet = true;
    if (option === '-I' || option === '--head') args.head = true;
    if (option === '-L' || option === '--location') args.followRedirects = true;
    if (option === '--digest' || option === '--basic') args.digest = option === '--digest';
  }

  const addData = (value, kind) => {
    const reference = kind !== '--data-raw' && (value.startsWith('@') || (kind === '--data-urlencode' && /^[^=]*@[^=]*$/.test(value)));
    if (reference) {
      args.binaryFilePath = value.slice(value.indexOf('@') + 1);
      warnings.push('Request body file was not read. Select the file in the request editor.');
      data.push('');
      return;
    }
    data.push(kind === '--data-urlencode' ? encodeParameter(value) : value);
  };

  function setValue(option, value) {
    if (option.startsWith('--data') || option === '-d' || option === '--json') {
      if (option === '--json') args.json = true;
      return addData(value, option);
    }
    const key = aliases.get(option) || option;
    if (Object.hasOwn(handlers, key)) handlers[key](value);
  }

  const handlers = {
    '--max-time'(value) {
      const ms = Number(value) * 1000;
      if (!Number.isFinite(ms) || ms < 0) throw new Error('Invalid curl timeout.');
      if (ms > 0) args.timeout = Math.min(120000, Math.max(1000, Math.round(ms)));
    },
    '--request'(value) {
      if (!value) throw new Error('curl request method is invalid.');
      args.explicitMethod = value.toUpperCase();
    },
    '--header'(value) {
      if (value.startsWith('@')) warnings.push('Header files must be added manually.');
      else parseHeader(value, addHeader);
    },
    '--user'(value) {
      const colon = value.indexOf(':');
      args.basicAuth = { type: 'basic', values: [{ key: 'username', value: colon < 0 ? value : value.slice(0, colon) }, { key: 'password', value: colon < 0 ? '' : value.slice(colon + 1) }] };
    },
    '--url-query'(value) {
      if (/^[^=+]*@[^=]*$/.test(value)) warnings.push('Query files must be added manually.');
      else query.push(value.startsWith('+') ? value.slice(1) : encodeParameter(value));
    },
    '--form': value => formParameter(value, forms, warnings),
    '--form-string': value => formParameter(value, forms, warnings, true),
    '--url': setUrl,
    '--user-agent': value => addHeader('User-Agent', value),
    '--referer': value => addHeader('Referer', value),
    '--cookie'(value) {
      if (value.includes('=')) addHeader('Cookie', value);
      else if (value) warnings.push('Cookie files must be added manually.');
    },
    '--oauth2-bearer': value => addHeader('Authorization', 'Bearer ' + value)
  };
  return args;
}

const aliases = new Map([
  ['-m', '--max-time'], ['-X', '--request'], ['-H', '--header'], ['-u', '--user'],
  ['-F', '--form'], ['-A', '--user-agent'], ['-e', '--referer'], ['-b', '--cookie']
]);

function curlUrl(url, basicAuth) {
  if (!url) throw new Error('No curl URL was found.');
  if (/^(?:localhost|(?:[\w-]+\.)+[\w-]+|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]|$)/i.test(url)) url = 'http://' + url;
  let parsed;
  const variable = url.match(/^\{\{[^{}]+\}\}(?=\/|[?#]|$)/)?.[0];
  // The URL constructor would percent-encode path variables and lowercase
  // variable names in the host. Mask them only during URL validation.
  const substitutions = [];
  const lowerUrl = url.toLowerCase();
  let prefix = 'local-curl-variable-';
  while (lowerUrl.includes(prefix)) prefix += prefix;
  const masked = (variable ? 'http://placeholder.invalid' + url.slice(variable.length) : url)
    .replace(/\{\{[^{}]+\}\}/g, (value) => prefix + (substitutions.push(value) - 1) + '-');
  const restore = (value) => !substitutions.length ? value : value.replace(new RegExp(prefix + '(\\d+)-', 'g'), (token, n) => substitutions[n] ?? token);
  try { parsed = new URL(masked); } catch { throw new Error('curl URL must be absolute.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('curl URL must use HTTP or HTTPS.');
  if (parsed.username || parsed.password) {
    if (!basicAuth) {
      let username; let password;
      try { username = restore(decodeURIComponent(parsed.username)); password = restore(decodeURIComponent(parsed.password)); }
      catch { throw new Error('curl URL contains invalid encoded credentials.'); }
      basicAuth = { type: 'basic', values: [{ key: 'username', value: username }, { key: 'password', value: password }] };
    }
    parsed.username = ''; parsed.password = '';
  }
  return { parsed, restore, variable, basicAuth };
}

function curlBody({ data, forms, json, binaryFilePath, useGet, query, names, addHeader }, parsed) {
  let bodyMode = 'raw';
  let body = data.join(json ? '' : '&');
  let bodyData = [];
  if (forms.length) { bodyMode = 'formdata'; body = ''; bodyData = forms; }
  else if (binaryFilePath && !useGet) { bodyMode = 'binary'; body = ''; }
  else if (useGet && data.length) { query.push(...data); body = ''; }
  if (query.length) parsed.search = [parsed.search.slice(1), ...query].filter(Boolean).join('&');
  if (data.length && !useGet && !names.has('content-type')) addHeader('Content-Type', json ? 'application/json' : 'application/x-www-form-urlencoded');
  if (json && !names.has('accept')) addHeader('Accept', 'application/json');
  return { bodyMode, body, bodyData };
}

function curlMethod(explicitMethod, head, useGet, data, forms) {
  const method = explicitMethod || (head ? 'HEAD' : useGet ? 'GET' : data.length || forms.length ? 'POST' : 'GET');
  if (!/^[A-Z!#$%&'*+.^_`|~0-9-]+$/.test(method)) throw new Error('curl request method is invalid.');
  return method;
}

function parseCurlRequest(source) {
  const tokens = tokenizeCurl(source);
  if (!tokens.length) throw new Error('No curl URL was found.');
  const args = createArguments();
  parseOptions(tokens, args);
  const { data, forms, url, explicitMethod, head, useGet, headers, names, digest, timeout, followRedirects, binaryFilePath, warnings } = args;
  if (data.length && forms.length) throw new Error('Cannot combine curl data and form fields.');
  const target = curlUrl(url, args.basicAuth);
  const { parsed, restore, variable } = target;
  let { basicAuth } = target;
  const method = curlMethod(explicitMethod, head, useGet, data, forms);
  const { bodyMode, body, bodyData } = curlBody(args, parsed);
  if (names.has('authorization')) basicAuth = null;
  if (['WEBSOCKET', 'GRPC', 'MQTT'].includes(method)) throw new Error('Expected an HTTP method.');
  if (basicAuth && digest) basicAuth.type = 'digest';
  const requestUrl = restore(variable ? variable + parsed.toString().slice(parsed.origin.length) : parsed.toString());
  if (parsed.searchParams.size + forms.length > 2048) throw new Error('Too many curl parameters.');
  const name = `${method} ${restore(parsed.pathname) || '/'}`;
  const request = {
    name, method, url: requestUrl, query: [], urlQueryLinked: true, headers,
    ...(timeout ? { timeout } : {}), ...(followRedirects ? { followRedirects } : {}),
    bodyMode, body, bodyData, ...(binaryFilePath ? { binaryFilename: binaryFilePath } : {}), auth: basicAuth || { type: 'none', values: [] }, tests: '', preRequest: '',
    mock: { status: 200, headers: { 'content-type': 'application/json' }, body: '' }
  };
  return { request, warnings };
}

const api = { parseCurlRequest, tokenizeCurl, isCurlCommand };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.PostgirlCurl = api;
})(globalThis);
