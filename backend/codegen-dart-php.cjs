'use strict';

const { normalizeCodegenRequest } = require('./codegen-python-go.cjs');

function dartString(value) {
  return JSON.stringify(String(value)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function phpString(value) {
  return `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function finalUrl(model) {
  const url = new URL(model.url);
  for (const [key, value] of model.query) url.searchParams.append(key, value);
  return url;
}

function headersFor(model) {
  const headers = { ...model.headers };
  if (model.basic) {
    const prior = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
    if (prior) delete headers[prior];
    headers.Authorization = `Basic ${Buffer.from(`${model.basic[0]}:${model.basic[1]}`, 'utf8').toString('base64')}`;
  }
  return headers;
}

function bodyText(model) {
  if (model.bodyMode === 'graphql') return JSON.stringify(model.body);
  if (model.bodyMode === 'raw' && model.body !== null) return model.body;
  if (model.bodyMode === 'urlencoded') return new URLSearchParams(model.form).toString();
  return '';
}

function generateDartDio(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const headers = headersFor(model);
  const imports = new Set(["import 'package:dio/dio.dart';"]);
  const lines = [...imports, '', 'Future<void> main() async {', '  final dio = Dio();'];
  let data = null;
  if (model.bodyMode === 'graphql') data = dartString(JSON.stringify(model.body));
  else if (model.bodyMode === 'raw' && model.body !== null) data = dartString(model.body);
  else if (model.bodyMode === 'urlencoded' && model.form.length) data = dartString(bodyText(model));
  else if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) {
    lines.push('  final formData = FormData();');
    for (const [key, value] of model.form) lines.push(`  formData.fields.add(MapEntry(${dartString(key)}, ${dartString(value)}));`);
    for (const file of model.files) {
      if (!file.filename) continue;
      const filename = file.filename.split(/[\\/]/).pop();
      lines.push(`  formData.files.add(MapEntry(${dartString(file.key)}, await MultipartFile.fromFile(${dartString(file.filename)}, filename: ${dartString(filename)})));`);
    }
    data = 'formData';
    model.warnings.push('Multipart file paths are placeholders and must exist on the machine that runs this snippet.');
  } else if (model.bodyMode === 'binary' && model.files.length) {
    imports.add("import 'dart:io';");
    lines.splice(1, 0, "import 'dart:io';");
    lines.push(`  final body = await File(${dartString(model.files[0].filename)}).readAsBytes();`);
    data = 'body';
    model.warnings.push('Binary file path is a placeholder and must exist on the machine that runs this snippet.');
  }
  lines.push(`  final response = await dio.request(${dartString(url)},`);
  if (data !== null) lines.push(`    data: ${data},`);
  lines.push(`    options: Options(method: ${dartString(model.method)}, headers: {`);
  for (const [name, value] of Object.entries(headers)) lines.push(`      ${dartString(name)}: ${dartString(value)},`);
  lines.push('    }),', '  );', '  print(response.statusCode);', '  print(response.data);', '}');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateDartHttp(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const headers = headersFor(model);
  const isMultipart = model.bodyMode === 'formdata' && (model.form.length || model.files.length);
  const hasBinary = model.bodyMode === 'binary' && model.files.length;
  const lines = ["import 'package:http/http.dart' as http;"];
  if (hasBinary || (isMultipart && model.files.length)) lines.push("import 'dart:io';");
  lines.push('', 'Future<void> main() async {');
  let responseExpression;
  if (isMultipart) {
    const duplicateKeys = new Set();
    const seen = new Set();
    for (const [key] of model.form) { if (seen.has(key)) duplicateKeys.add(key); seen.add(key); }
    const multipartHeaders = { ...headers };
    for (const name of Object.keys(multipartHeaders)) if (name.toLowerCase() === 'content-type') delete multipartHeaders[name];
    lines.push(`  final request = http.MultipartRequest(${dartString(model.method)}, Uri.parse(${dartString(url)}));`);
    for (const [name, value] of Object.entries(multipartHeaders)) lines.push(`  request.headers[${dartString(name)}] = ${dartString(value)};`);
    for (const [key, value] of model.form) lines.push(`  request.fields[${dartString(key)}] = ${dartString(value)};`);
    for (const file of model.files) lines.push(`  request.files.add(await http.MultipartFile.fromPath(${dartString(file.key)}, ${dartString(file.filename)}));`);
    lines.push('  final streamed = await request.send();', '  final response = await http.Response.fromStream(streamed);');
    responseExpression = 'response';
    model.warnings.push('Multipart file paths are placeholders and must exist on the machine that runs this snippet.');
    if (duplicateKeys.size) model.warnings.push('The Dart http MultipartRequest stores fields in a map; duplicate multipart field names overwrite earlier values.');
  } else {
    lines.push(`  final request = http.Request(${dartString(model.method)}, Uri.parse(${dartString(url)}));`);
    for (const [name, value] of Object.entries(headers)) lines.push(`  request.headers[${dartString(name)}] = ${dartString(value)};`);
    const body = bodyText(model);
    if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(`  request.body = ${dartString(body)};`);
    if (hasBinary) {
      lines.push(`  request.bodyBytes = await File(${dartString(model.files[0].filename)}).readAsBytes();`);
      model.warnings.push('Binary file path is a placeholder and must exist on the machine that runs this snippet.');
    }
    lines.push('  final streamed = await request.send();', '  final response = await http.Response.fromStream(streamed);');
    responseExpression = 'response';
  }
  lines.push(`  print(${responseExpression}.statusCode);`, `  print(${responseExpression}.body);`, '}');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function phpHeaders(model) {
  return Object.entries(headersFor(model)).map(([name, value]) => `${phpString(name)} => ${phpString(value)}`);
}

function phpBody(model) {
  if (['graphql', 'raw'].includes(model.bodyMode)) return bodyText(model);
  if (model.bodyMode === 'urlencoded') return bodyText(model);
  return '';
}

function generatePhpCurl(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const headers = Object.entries(headersFor(model)).map(([name, value]) => phpString(`${name}: ${value}`));
  const lines = ['<?php', `$ch = curl_init(${phpString(url)});`, 'curl_setopt_array($ch, [', `    CURLOPT_CUSTOMREQUEST => ${phpString(model.method)},`, '    CURLOPT_RETURNTRANSFER => true,', '    CURLOPT_FOLLOWLOCATION => true,'];
  if (headers.length) lines.push(`    CURLOPT_HTTPHEADER => [${headers.join(', ')}],`);
  const multipart = model.bodyMode === 'formdata' && (model.form.length || model.files.length);
  if (multipart) {
    const fields = [];
    for (const [key, value] of model.form) fields.push(`${phpString(key)} => ${phpString(value)}`);
    for (const file of model.files) fields.push(`${phpString(file.key)} => new CURLFile(${phpString(file.filename)})`);
    if (fields.length) lines.push(`    CURLOPT_POSTFIELDS => [${fields.join(', ')}],`);
    const names = model.form.map(([key]) => key);
    if (new Set(names).size !== names.length) model.warnings.push('PHP cURL multipart arrays cannot preserve duplicate field names; later fields replace earlier values.');
    if (model.files.length) model.warnings.push('Multipart file paths are placeholders and must exist on the machine that runs this snippet.');
  } else if (model.bodyMode === 'binary' && model.files.length) {
    lines.push(`    CURLOPT_POSTFIELDS => file_get_contents(${phpString(model.files[0].filename)}),`);
    model.warnings.push('Binary file path is a placeholder and must exist on the machine that runs this snippet.');
  } else {
    const body = phpBody(model);
    if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(`    CURLOPT_POSTFIELDS => ${phpString(body)},`);
  }
  lines.push(']);', '$response = curl_exec($ch);', 'if ($response === false) {', '    throw new RuntimeException(curl_error($ch));', '}', 'echo $response;', 'curl_close($ch);', '');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePhpGuzzle(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const lines = ['<?php', 'require "vendor/autoload.php";', '$client = new \\GuzzleHttp\\Client();', '$options = ['];
  const headers = phpHeaders(model);
  if (headers.length) lines.push(`    'headers' => [${headers.join(', ')}],`);
  const multipart = model.bodyMode === 'formdata' && (model.form.length || model.files.length);
  if (multipart) {
    const parts = [];
    for (const [key, value] of model.form) parts.push(`['name' => ${phpString(key)}, 'contents' => ${phpString(value)}]`);
    for (const file of model.files) parts.push(`['name' => ${phpString(file.key)}, 'contents' => fopen(${phpString(file.filename)}, 'rb')]`);
    lines.push(`    'multipart' => [${parts.join(', ')}],`);
    if (model.files.length) model.warnings.push('Multipart file paths are placeholders; close file handles after the request.');
  } else if (model.bodyMode === 'binary' && model.files.length) {
    lines.push(`    'body' => fopen(${phpString(model.files[0].filename)}, 'rb'),`);
    model.warnings.push('Binary file path is a placeholder; close the file handle after the request.');
  } else {
    const body = phpBody(model);
    if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(`    'body' => ${phpString(body)},`);
  }
  lines.push('];', `$response = $client->request(${phpString(model.method)}, ${phpString(url)}, $options);`, 'echo (string) $response->getBody();', '');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePhpHttpRequest2(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const lines = ['<?php', 'require "vendor/autoload.php";', '$request = new HTTP_Request2();', `$request->setUrl(${phpString(url)});`, `$request->setMethod(${phpString(model.method)});`];
  for (const [name, value] of Object.entries(headersFor(model))) lines.push(`$request->setHeader(${phpString(name)}, ${phpString(value)});`);
  const body = phpBody(model);
  if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(`$request->setBody(${phpString(body)});`);
  if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) model.warnings.push('HTTP_Request2 multipart fields and file paths are omitted by this generator.');
  if (model.bodyMode === 'binary' && model.files.length) model.warnings.push('Binary file contents are not loaded by this generator.');
  lines.push('$response = $request->send();', 'echo $response->getBody();', '');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generatePhpPeclHttp(request) {
  const model = normalizeCodegenRequest(request);
  const url = finalUrl(model).toString();
  const headers = phpHeaders(model);
  const body = phpBody(model);
  const lines = ['<?php', '$client = new http\\Client();', `$request = new http\\Client\\Request(${phpString(model.method)}, ${phpString(url)});`];
  if (headers.length) lines.push(`$request->setHeaders([${headers.join(', ')}]);`);
  if (body && !['GET', 'HEAD'].includes(model.method)) lines.push(`$request->setBody(${phpString(body)});`);
  if (model.bodyMode === 'formdata' && (model.form.length || model.files.length)) model.warnings.push('pecl_http multipart fields and file paths are omitted by this generator.');
  if (model.bodyMode === 'binary' && model.files.length) model.warnings.push('Binary file contents are not loaded by this generator.');
  lines.push('$client->enqueue($request);', '$response = $client->send();', 'echo $response->getBody();', '');
  return { snippet: lines.join('\n'), warnings: [...new Set(model.warnings)] };
}

function generateDartPhpSnippet(request, language, variant) {
  const name = String(language || '').toLowerCase();
  const target = String(variant || '').toLowerCase();
  if (name === 'dart' && target === 'dio') return generateDartDio(request);
  if (name === 'dart' && target === 'http') return generateDartHttp(request);
  if (name === 'php' && target === 'curl') return generatePhpCurl(request);
  if (name === 'php' && target === 'guzzle') return generatePhpGuzzle(request);
  if (name === 'php' && ['http_request2', 'http-request2'].includes(target)) return generatePhpHttpRequest2(request);
  if (name === 'php' && ['pecl_http', 'pecl http'].includes(target)) return generatePhpPeclHttp(request);
  throw new Error('Unsupported Dart or PHP snippet variant.');
}

module.exports = { generateDartPhpSnippet };
