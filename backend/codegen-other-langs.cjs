'use strict';

const { COLLECTION_SCHEMA } = require('./collection.cjs');
const { normalizeCodegenRequest } = require('./codegen-python-go.cjs');

const SUPPORTED = new Set([
  'ocaml:cohttp', 'r:httr', 'r:rcurl', 'ruby:net::http', 'rust:reqwest',
  'powershell:restmethod', 'postgirl cli:collection', 'external cli:collection v2.1', 'c:libcurl'
]);

function normalizeRequest(request) {
  const model = normalizeCodegenRequest(request);
  const rawUrl = typeof request?.url === 'string' ? request.url : '';
  if (/\{\{[^{}]+\}\}/.test(rawUrl) && !model.warnings.some((warning) => /variables/.test(warning))) {
    model.warnings.push('Unresolved {{variables}} remain literal; replace them with resolved values before running the snippet.');
  }
  return model;
}

function jsonString(value) {
  const output = JSON.stringify(String(value));
  if (typeof output !== 'string') throw new Error('Snippet input cannot be represented as text.');
  return output.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function ocamlString(value) {
  let result = '"';
  for (const character of String(value)) {
    const code = character.codePointAt(0);
    if (character === '"') result += '\\"';
    else if (character === '\\') result += '\\\\';
    else if (code === 10) result += '\\n';
    else if (code === 13) result += '\\r';
    else if (code === 9) result += '\\t';
    else if (code === 8) result += '\\b';
    else if (code === 12) result += '\\x0c';
    else if (code < 32 || code === 127) result += `\\${String(code).padStart(3, '0')}`;
    else result += character;
  }
  return `${result}"`;
}

function rubyString(value) {
  return jsonString(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function rustString(value) {
  return jsonString(value).replace(/\\u([0-9a-fA-F]{4})/g, (_all, hex) => `\\u{${Number.parseInt(hex, 16).toString(16)}}`);
}

function rString(value) {
  // R accepts JSON's backslash escapes for quotes, slashes, and common controls.
  return jsonString(value);
}

function powershellString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function base64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64');
}

function cString(value) {
  let result = '"';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    if (byte === 34) result += '\\"';
    else if (byte === 92) result += '\\\\';
    else if (byte >= 32 && byte <= 126) result += String.fromCharCode(byte);
    else result += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `${result}"`;
}

function requestUrl(model) {
  const url = new URL(model.url);
  for (const [key, value] of model.query) url.searchParams.append(key, value);
  return url;
}

function bodyText(model) {
  if (model.bodyMode === 'graphql') return JSON.stringify(model.body);
  if (model.bodyMode === 'raw' && model.body !== null) return model.body;
  if (model.bodyMode === 'urlencoded') return new URLSearchParams(model.form).toString();
  return null;
}

function headersWithBasic(model) {
  const headers = { ...model.headers };
  if (model.basic) headers.Authorization = `Basic ${base64(`${model.basic[0]}:${model.basic[1]}`)}`;
  return headers;
}

function warnUnsupportedBody(model, target) {
  if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) {
    model.warnings.push(`${target} generator does not encode multipart bodies; those fields and files were omitted.`);
  }
  if (model.bodyMode === 'binary' && model.files.length) {
    model.warnings.push(`${target} generator does not embed the binary file body; it was omitted.`);
  }
}

function generateOcaml(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'OCaml Cohttp');
  const headers = headersWithBasic(model);
  const lines = [
    'open Lwt.Infix', '',
    `let uri = Uri.of_string ${ocamlString(url.toString())}`,
    `let headers = Cohttp.Header.of_list [${Object.entries(headers).map(([name, value]) => `(${ocamlString(name)}, ${ocamlString(value)})`).join('; ')}]`,
    'let main () ='
  ];
  const body = bodyText(model);
  const bodyArg = body === null ? '' : ` ~body:(Cohttp_lwt.Body.of_string ${ocamlString(body)})`;
  if (body !== null && model.bodyMode === 'urlencoded') lines.push(`  let body = ${ocamlString(body)} in`);
  const bodyArgExpr = body !== null && model.bodyMode === 'urlencoded' ? ' ~body:(Cohttp_lwt.Body.of_string body)' : bodyArg;
  lines.push(
    `  Cohttp_lwt_unix.Client.call ~headers${bodyArgExpr} (Cohttp.Code.meth_of_string ${ocamlString(model.method)}) uri >>= fun (response, body) ->`,
    '  Cohttp_lwt.Body.to_string body >|= fun body ->',
    '  Printf.printf "%d\\n%s\\n" (Cohttp.Response.status response |> Cohttp.Code.code_of_status) body',
    '', 'let () = Lwt_main.run (main ())'
  );
  if (model.bodyMode === 'formdata' || model.bodyMode === 'binary') warnUnsupportedBody(model, 'OCaml Cohttp');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function rNamedList(entries) {
  if (!entries.length) return 'list()';
  const values = entries.map(([, value]) => rString(value)).join(', ');
  const names = entries.map(([key]) => rString(key)).join(', ');
  return `stats::setNames(list(${values}), c(${names}))`;
}

function generateRhttr(request) {
  const model = normalizeRequest(request);
  const url = new URL(model.url);
  warnUnsupportedBody(model, 'R httr');
  const headers = { ...model.headers };
  const lines = ['library(httr)', '', `url <- ${rString(url.toString())}`, `query <- ${rNamedList([])}`, `headers <- c(${Object.entries(headers).map(([key, value]) => `${rString(key)} = ${rString(value)}`).join(', ')})`];
  if (model.query.length) lines[3] = `query <- ${rNamedList(model.query)}`;
  const args = [rString(model.method), 'url', 'httr::add_headers(.headers = headers)'];
  if (model.basic) args.push(`httr::authenticate(${rString(model.basic[0])}, ${rString(model.basic[1])}, type = "basic")`);
  if (model.query.length) args.push('query = query');
  const body = bodyText(model);
  if (body !== null) {
    if (model.bodyMode === 'urlencoded') {
      args.push(`body = ${rNamedList(model.form)}`, 'encode = "form"');
    } else args.push(`body = ${rString(body)}`, 'encode = "raw"');
  }
  lines.push('', `response <- httr::VERB(${args.join(', ')})`, 'print(httr::status_code(response))', 'cat(httr::content(response, as = "text", encoding = "UTF-8"))');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateRrcurl(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'R RCurl');
  const headers = headersWithBasic(model);
  const lines = [
    'library(RCurl)', '', `url <- ${rString(url.toString())}`,
    `headers <- c(${Object.entries(headers).map(([key, value]) => `${rString(key)} = ${rString(value)}`).join(', ')})`
  ];
  const args = ['url', `customrequest = ${rString(model.method)}`, 'httpheader = headers'];
  const body = bodyText(model);
  if (body !== null) args.push(`postfields = ${rString(body)}`);
  lines.push(`response <- RCurl::getURL(${args.join(', ')})`, 'cat(response)');
  if (model.bodyMode === 'urlencoded' && model.form.length) model.warnings.push('R RCurl receives the pre-encoded URL-form body as text.');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateRuby(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'Ruby Net::HTTP');
  const headers = { ...model.headers };
  const body = bodyText(model);
  const lines = [
    "require 'net/http'", "require 'uri'", '',
    `uri = URI(${rubyString(url.toString())})`,
    `headers = { ${Object.entries(headers).map(([key, value]) => `${rubyString(key)} => ${rubyString(value)}`).join(', ')} }`,
    `request = Net::HTTPGenericRequest.new(${rubyString(model.method)}, ${body === null ? 'false' : 'true'}, ${model.method !== 'HEAD' ? 'true' : 'false'}, uri.request_uri, headers)`
  ];
  if (body !== null) lines.push(`request.body = ${rubyString(body)}`);
  if (model.basic) lines.push(`request.basic_auth(${rubyString(model.basic[0])}, ${rubyString(model.basic[1])})`);
  lines.push(
    'response = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https") { |http| http.request(request) }',
    'puts response.code', 'puts response.body'
  );
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateRust(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'Rust reqwest');
  const lines = [
    'use reqwest::Client;', '',
    '#[tokio::main]',
    'async fn main() -> Result<(), Box<dyn std::error::Error>> {',
    '    let client = Client::new();',
    `    let mut request = client.request(reqwest::Method::from_bytes(b${rustString(model.method)})?, ${rustString(url.toString())});`
  ];
  for (const [name, value] of Object.entries(model.headers)) lines.push(`    request = request.header(${rustString(name)}, ${rustString(value)});`);
  if (model.basic) lines.push(`    request = request.basic_auth(${rustString(model.basic[0])}, Some(${rustString(model.basic[1])}));`);
  const body = bodyText(model);
  if (body !== null) lines.push(`    request = request.body(${rustString(body)});`);
  lines.push(
    '    let response = request.send().await?;',
    '    println!("{}", response.status());',
    '    println!("{}", response.text().await?);',
    '    Ok(())', '}'
  );
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePowerShell(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'PowerShell RestMethod');
  const headers = headersWithBasic(model);
  const contentTypeKey = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type');
  const contentType = contentTypeKey ? headers[contentTypeKey] : '';
  if (contentTypeKey) delete headers[contentTypeKey];
  const lines = [`$uri = ${powershellString(url.toString())}`, '$headers = @{}'];
  for (const [name, value] of Object.entries(headers)) lines.push(`$headers[${powershellString(name)}] = ${powershellString(value)}`);
  const args = [`-Uri $uri`, `-Method ${powershellString(model.method)}`, '-Headers $headers'];
  if (contentType) args.push(`-ContentType ${powershellString(contentType)}`);
  const body = bodyText(model);
  if (body !== null) args.push(`-Body ${powershellString(body)}`);
  lines.push('', `$response = Invoke-RestMethod ${args.join(' `\n    ')}`, '$response');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateCLibcurl(request) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  warnUnsupportedBody(model, 'C libcurl');
  const body = bodyText(model);
  const headers = Object.entries(model.headers);
  const lines = [
    '#include <curl/curl.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '',
    'static size_t write_response(char *data, size_t size, size_t count, void *context) {',
    '    return fwrite(data, size, count, (FILE *)context);',
    '}',
    '',
    'static int append_header(struct curl_slist **list, const char *value) {',
    '    struct curl_slist *next = curl_slist_append(*list, value);',
    '    if (next == NULL) return 0;',
    '    *list = next;',
    '    return 1;',
    '}',
    '',
    'int main(void) {',
    '    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return EXIT_FAILURE;',
    '    CURL *curl = curl_easy_init();',
    '    if (curl == NULL) { curl_global_cleanup(); return EXIT_FAILURE; }',
    '    struct curl_slist *headers = NULL;',
    `    curl_easy_setopt(curl, CURLOPT_URL, ${cString(url.toString())});`,
    `    curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, ${cString(model.method)});`,
    '    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);',
    '    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, write_response);',
    '    curl_easy_setopt(curl, CURLOPT_WRITEDATA, stdout);'
  ];
  for (const [name, value] of headers) {
    lines.push(`    if (!append_header(&headers, ${cString(`${name}: ${value}`)})) {`);
    lines.push('        curl_slist_free_all(headers); curl_easy_cleanup(curl); curl_global_cleanup(); return EXIT_FAILURE;');
    lines.push('    }');
  }
  if (headers.length) lines.push('    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);');
  if (model.basic) {
    lines.push(
      '    curl_easy_setopt(curl, CURLOPT_HTTPAUTH, (long)CURLAUTH_BASIC);',
      `    curl_easy_setopt(curl, CURLOPT_USERNAME, ${cString(model.basic[0])});`,
      `    curl_easy_setopt(curl, CURLOPT_PASSWORD, ${cString(model.basic[1])});`
    );
  }
  if (model.method === 'HEAD') lines.push('    curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);');
  if (model.method === 'POST' && body === null) lines.push('    curl_easy_setopt(curl, CURLOPT_POST, 1L);');
  if (body !== null) {
    lines.push(
      `    static const char request_body[] = ${cString(body)};`,
      '    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, request_body);',
      '    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)(sizeof(request_body) - 1U));'
    );
  }
  lines.push(
    '    CURLcode result = curl_easy_perform(curl);',
    '    if (result != CURLE_OK) fprintf(stderr, "libcurl: %s\\n", curl_easy_strerror(result));',
    '    long response_code = 0;',
    '    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response_code);',
    '    fprintf(stderr, "HTTP %ld\\n", response_code);',
    '    curl_slist_free_all(headers);',
    '    curl_easy_cleanup(curl);',
    '    curl_global_cleanup();',
    '    return result == CURLE_OK ? EXIT_SUCCESS : EXIT_FAILURE;',
    '}'
  );
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function snippetCollection(model, url) {
  const request = {
    method: model.method,
    header: Object.entries(headersWithBasic(model)).map(([key, value]) => ({ key, value })),
    url: { raw: url.toString() }
  };
  const body = bodyText(model);
  if (body !== null) {
    if (model.bodyMode === 'urlencoded') request.body = { mode: 'urlencoded', urlencoded: model.form.map(([key, value]) => ({ key, value, type: 'text' })) };
    else request.body = { mode: 'raw', raw: body };
  } else if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) {
    request.body = { mode: 'formdata', formdata: [
      ...model.form.map(([key, value]) => ({ key, value, type: 'text' })),
      ...model.files.map(({ key, filename }) => ({ key, src: filename, type: 'file' }))
    ] };
  } else if (model.bodyMode === 'binary' && model.files.length) {
    request.body = { mode: 'file', file: { src: model.files[0].filename } };
  }
  return {
    info: {
      name: 'Generated request',
      schema: COLLECTION_SCHEMA
    },
    item: [{ name: 'Request', request }]
  };
}

function generateCollectionCli(request, local) {
  const model = normalizeRequest(request);
  const url = requestUrl(model);
  const collection = JSON.stringify(snippetCollection(model, url));
  const lines = local ? [
    'collection_dir="$(mktemp -d)" || exit 1',
    'collection_file="$collection_dir/request.json"',
    'trap \'rm -f "$collection_file"; rmdir "$collection_dir"\' EXIT',
    'cat > "$collection_file" <<\'POSTGIRL_COLLECTION_JSON\'',
    collection,
    'POSTGIRL_COLLECTION_JSON',
    '', 'postgirl --cli collection run "$collection_file"'
  ] : [
    'collection_file="$(mktemp)" || exit 1',
    'trap \'rm -f "$collection_file"\' EXIT HUP INT TERM',
    'cat > "$collection_file" <<\'EXTERNAL_COLLECTION_JSON\'',
    collection,
    'EXTERNAL_COLLECTION_JSON',
    '', '"${COLLECTION_CLI:?Set COLLECTION_CLI to a compatible executable}" collection run "$collection_file"'
  ];
  if (model.files.length) model.warnings.push('File paths are placeholders and must exist where the CLI runs.');
  if (model.basic || Object.keys(model.headers).some((key) => key.toLowerCase() === 'authorization')) {
    model.warnings.push('The temporary collection contains authorization data in plaintext until the CLI exits and the file is removed.');
  }
  model.warnings.push(local
    ? 'Requires Postgirl installed and available as “postgirl” on PATH. The script uses POSIX shell syntax.'
    : 'Set COLLECTION_CLI to an installed executable that supports collection run. The script uses POSIX shell syntax.');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateOtherLanguageSnippet(request, { language, variant } = {}) {
  const normalizedLanguage = String(language || '').trim().toLowerCase();
  const normalizedVariant = String(variant || '').trim().toLowerCase();
  const key = `${normalizedLanguage}:${normalizedVariant}`;
  if (!SUPPORTED.has(key)) throw new Error('Unsupported code snippet language or variant.');
  if (key === 'ocaml:cohttp') return generateOcaml(request);
  if (key === 'r:httr') return generateRhttr(request);
  if (key === 'r:rcurl') return generateRrcurl(request);
  if (key === 'ruby:net::http') return generateRuby(request);
  if (key === 'rust:reqwest') return generateRust(request);
  if (key === 'powershell:restmethod') return generatePowerShell(request);
  if (key === 'c:libcurl') return generateCLibcurl(request);
  return generateCollectionCli(request, key === 'postgirl cli:collection');
}

module.exports = { generateOtherLanguageSnippet };
