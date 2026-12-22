const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseCliArguments, reportHasFailures, formatRunText, runCli, USAGE } = require('../backend/cli.cjs');
const { withBackend, api, startHttpServer } = require('./helpers.cjs');

function capture() {
  const chunks = [];
  return { chunks, stream: { write: (value) => chunks.push(String(value)), toString: () => chunks.join('') } };
}

test('CLI argument parser validates list/run commands and supported options', () => {
  assert.deepEqual(parseCliArguments([]), { command: 'help' });
  assert.deepEqual(parseCliArguments(['--help']), { command: 'help' });
  assert.deepEqual(parseCliArguments(['list', '--format=text']), { command: 'list', format: 'text' });
  assert.deepEqual(parseCliArguments(['run', 'collection', '--environment', 'env', '--iterations=data.json', '--delay', '250']), {
    command: 'run', format: 'json', collectionId: 'collection', environmentId: 'env', iterationsPath: 'data.json', delayMs: 250
  });
  assert.throws(() => parseCliArguments(['unknown']), /Unknown CLI command/);
  assert.throws(() => parseCliArguments(['list', 'extra']), /does not take positional/);
  assert.throws(() => parseCliArguments(['run']), /requires one collection ID/);
  assert.throws(() => parseCliArguments(['run', 'id', '--delay', 'NaN']), /delay must be an integer/);
  assert.throws(() => parseCliArguments(['run', 'id', '--delay=30001']), /delay must be an integer/);
  assert.throws(() => parseCliArguments(['run', 'id', '--format', 'xml']), /format must be json or text/);
  assert.throws(() => parseCliArguments(['run', 'id', '--format', '--delay']), /requires a value/);
  assert.throws(() => parseCliArguments(['run', 'id', 'extra']), /requires one collection ID/);
  assert.throws(() => parseCliArguments(['list', '--environment', 'x']), /only valid for run/);
  assert.throws(() => parseCliArguments(['run', 'id', '--unknown', 'x']), /Unknown CLI option/);
  assert.throws(() => parseCliArguments(['run', 'id', '--format']), /requires a value/);
  assert.throws(() => parseCliArguments(['run', 'id', '--format', 'json', '--format', 'text']), /more than once/);
  assert.throws(() => parseCliArguments(['run', 'id', '--format=']), /requires a value/);
  assert.throws(() => parseCliArguments([1]), /must be strings/);
});

test('CLI lists local collections and runs a saved collection through the local backend', async (t) => {
  const { backend, directory } = await withBackend(t, 'postgirl-cli-');
  const remote = await startHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'CLI collection' } });
  const savedRequest = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'cli-request', name: 'CLI request', method: 'GET', url: remote.origin,
    tests: "pm.test('status', () => pm.expect(pm.response.code).to.eql(200));"
  } } });

  const listed = capture();
  assert.equal(await runCli({ args: ['list', '--format', 'text'], origin: backend.origin, output: listed.stream, errorOutput: capture().stream }), 0);
  assert.match(listed.stream.toString(), /CLI collection/);
  assert.match(listed.stream.toString(), new RegExp(collection.id));

  const dataPath = path.join(directory, 'iterations.json');
  await fs.writeFile(dataPath, '[{"row":"one"},{"row":"two"}]');
  const output = capture(); const error = capture();
  const exitCode = await runCli({ args: ['run', collection.id, '--iterations', dataPath, '--delay', '0'], origin: backend.origin, output: output.stream, errorOutput: error.stream });
  assert.equal(exitCode, 0);
  const report = JSON.parse(output.stream.toString());
  assert.equal(report.collection, 'CLI collection');
  assert.equal(report.iterations, 2);
  assert.deepEqual(report.results.map((item) => item.tests[0].passed), [true, true]);
  assert.equal(error.stream.toString(), '');

  const textOutput = capture();
  assert.equal(await runCli({ args: ['run', collection.id, '--format', 'text'], origin: backend.origin, output: textOutput.stream, errorOutput: capture().stream }), 0);
  assert.match(textOutput.stream.toString(), /PASS status/);
  assert.equal(reportHasFailures({ results: [{ tests: [{ passed: false }] }] }), true);
  assert.equal(reportHasFailures({ results: [{ error: 'offline' }] }), true);
  assert.equal(reportHasFailures({ results: [{ tests: [{ passed: true }] }] }), false);
  assert.match(formatRunText({ collection: 'Empty', results: [{ error: 'offline', iteration: 1, name: 'offline' }], iterations: 1 }), /ERROR  iteration 1/);

  await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    ...savedRequest, tests: "pm.test('failure', () => pm.expect(pm.response.code).to.eql(500));"
  } } });
  const failed = capture();
  assert.equal(await runCli({ args: ['run', collection.id], origin: backend.origin, output: failed.stream, errorOutput: capture().stream }), 2);
  assert.equal(JSON.parse(failed.stream.toString()).results[0].tests[0].passed, false);
});

test('CLI prints help and returns readable errors without contacting any external service', async () => {
  const help = capture();
  assert.equal(await runCli({ args: ['help'], output: help.stream, errorOutput: capture().stream }), 0);
  assert.equal(help.stream.toString(), `${USAGE.trimEnd()}\n`);

  const output = capture(); const error = capture();
  assert.equal(await runCli({ args: ['list'], origin: 'http://127.0.0.1:1', output: output.stream, errorOutput: error.stream }), 1);
  assert.match(error.stream.toString(), /Error:/);

  const malformed = capture(); const malformedError = capture();
  assert.equal(await runCli({ args: ['list'], fetcher: async () => new Response('invalid'), origin: 'http://127.0.0.1', output: malformed.stream, errorOutput: malformedError.stream }), 1);
  assert.match(malformedError.stream.toString(), /invalid response/);

  const noOrigin = capture();
  assert.equal(await runCli({ args: ['list'], output: capture().stream, errorOutput: noOrigin.stream }), 1);
  assert.match(noOrigin.stream.toString(), /backend is not available/);
});

test('CLI rejects missing, malformed, oversized and invalid local runner inputs', async () => {
  const stateFetcher = async () => new Response(JSON.stringify({ activeWorkspaceId: 'workspace', workspaces: [{ id: 'workspace', name: 'Workspace' }], collections: [{ id: 'collection', name: 'Collection' }] }));
  const missing = capture();
  assert.equal(await runCli({ args: ['run', 'collection', '--iterations', 'missing.json'], origin: 'http://127.0.0.1', fetcher: stateFetcher, readFile: async () => { throw new Error('file not found'); }, output: capture().stream, errorOutput: missing.stream }), 1);
  assert.match(missing.stream.toString(), /Could not read runner data file: file not found/);

  const malformed = capture();
  assert.equal(await runCli({ args: ['run', 'collection', '--iterations', 'bad.json'], origin: 'http://127.0.0.1', fetcher: stateFetcher, readFile: async () => '{', output: capture().stream, errorOutput: malformed.stream }), 1);
  assert.match(malformed.stream.toString(), /must contain a JSON array/);

  const oversized = capture();
  assert.equal(await runCli({ args: ['run', 'collection', '--iterations', 'large.json'], origin: 'http://127.0.0.1', fetcher: stateFetcher, readFile: async () => ' '.repeat(10 * 1024 * 1024 + 1), output: capture().stream, errorOutput: oversized.stream }), 1);
  assert.match(oversized.stream.toString(), /limited to 10 MiB/);

  const notFound = capture();
  assert.equal(await runCli({ args: ['run', 'missing'], origin: 'http://127.0.0.1', fetcher: stateFetcher, output: capture().stream, errorOutput: notFound.stream }), 1);
  assert.match(notFound.stream.toString(), /Collection ID was not found/);

  const backendError = capture();
  const errorFetcher = async (url) => String(url).endsWith('/api/state')
    ? stateFetcher()
    : new Response(JSON.stringify({ error: 'Environment not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  assert.equal(await runCli({ args: ['run', 'collection', '--environment', 'missing'], origin: 'http://127.0.0.1', fetcher: errorFetcher, output: capture().stream, errorOutput: backendError.stream }), 1);
  assert.match(backendError.stream.toString(), /Environment not found/);
});

test('CLI request selection, CSV data, iteration count, history and JUnit use the shared local runner', async (t) => {
  const { backend } = await withBackend(t);
  const hits = [];
  const local = await startHttpServer((req, res) => { hits.push(req.url); res.end('ok'); });
  t.after(() => local.close());
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const collectionId = (await post('collections', { name: 'CLI & Tests' })).id;
  for (const id of ['one', 'two']) await post('requests', { collectionId, request: {
    id, name: id, url: local.origin + '/' + id + '/{{value}}', method: 'GET',
    tests: "pm.test.skip('future'); pm.test('fails <here>', () => expect(true).to.be.false)"
  } });
  async function cli(args, code = 0) {
    const output = capture();
    const errors = capture();
    assert.equal(await runCli({ args, origin: backend.origin, output: output.stream, errorOutput: errors.stream, readFile: async () => 'value\nx\ny' }), code, errors.stream.toString());
    return output.stream.toString();
  }
  assert.deepEqual(JSON.parse(await cli(['requests', collectionId])).map((item) => item.id), ['one', 'two']);
  assert.match(await cli(['requests', collectionId, '--format=text']), /two\tGET\ttwo/);
  const junit = await cli(['run', collectionId, '-d', 'rows.csv', '-n', '3', '-i', 'two', '--delay-request=0', '-r', 'junit'], 2);
  assert.match(junit, /name="CLI &amp; Tests" tests="6" failures="3" errors="0" skipped="3"/);
  assert.match(junit, /fails &lt;here&gt;/);
  assert.deepEqual(hits, ['/two/x', '/two/y', '/two/y']);
  const text = await cli(['run', collectionId, '--iteration-data=rows.csv', '--request', 'two', '-i', 'one', '--bail', '--reporters', 'cli'], 2);
  assert.match(text, /SKIP future/);
  assert.match(text, /Stopped · failure/);
  assert.equal(hits.length, 4);
  assert.equal(JSON.parse(await cli(['history'])).length, 2);
  assert.match(await cli(['history', '--format', 'text']), /3 failed tests/);
  assert.throws(() => parseCliArguments(['run', 'c', '--request', 'a', '-i', 'a']), /unique/);
  assert.throws(() => parseCliArguments(['run', 'c', '--iteration-count=101']), /Iteration count/);
  assert.throws(() => parseCliArguments(['run', 'c', '--bail=yes']), /does not take/);
  assert.throws(() => parseCliArguments(['history', '--bail']), /only valid/);
  const { formatJUnit } = require('../backend/cli.cjs');
  const xml = formatJUnit({ collection: '"<&', error: 'failed', results: [
    { name: 'A', iteration: 1, skipped: true }, { name: 'B', iteration: 2, error: 'oops\x00' }
  ] });
  assert.match(xml, /errors="2" skipped="1"/);
  assert.doesNotMatch(xml, /\x00/);
});

test('Portable collection run isolates the desktop store and supports file scopes, selectors and overrides', async (t) => {
  const { backend, directory } = await withBackend(t);
  const hits = [];
  const local = await startHttpServer((req, res) => {
    hits.push([req.url, req.headers['x-mode'], req.headers.cookie]);
    res.setHeader('Set-Cookie', 'fixture=one; Path=/');
    res.end('ok');
  });
  t.after(() => local.close());
  const source = { info: { name: 'Portable' }, item: [
    { name: 'Folder', id: 'group', item: [
      { name: 'First', request: { url: { raw: '{{base}}/first?q={{q}}', query: [{ key: 'q', value: '{{q}}' }] },
        header: [{ key: 'X-Mode', value: '{{mode}}' }] },
        event: [{ listen: 'test', script: { exec: ["pm.test('status', () => pm.response.to.have.status(200))"] } }] },
      { name: 'Second', id: 'second', request: '{{base}}/second' }
    ] },
    { name: 'First', request: '{{base}}/other' }
  ] };
  const file = path.join(directory, 'sample.postgirl_collection.json');
  const env = path.join(directory, 'environment.json'), globals = path.join(directory, 'globals.json');
  await fs.writeFile(file, '\uFEFF' + JSON.stringify(source));
  await fs.writeFile(env, JSON.stringify({ name: 'test', values: [{ key: 'base', value: local.origin }, { key: 'mode', value: 'old' }] }));
  await fs.writeFile(globals, JSON.stringify([{ key: 'q', value: 'abc' }]));
  const store = path.join(directory, 'local-store.json');
  const before = await fs.readFile(store, 'utf8');
  async function cli(args, code = 0) {
    const output = capture(), error = capture();
    let opened = false;
    const result = await runCli({ args, output: output.stream, errorOutput: error.stream, openLocalBackend: () => { opened = true; return backend.origin; } });
    assert.equal(result, code, error.stream.toString());
    assert.equal(opened, false);
    return (code ? error : output).stream.toString();
  }
  assert.deepEqual(JSON.parse(await cli(['requests', file])).map((item) => item.id), ['/Folder/First', 'second', '/First']);
  assert.match(await cli(['run', file, '-i', 'First'], 1), /Ambiguous/);
  assert.match(await cli(['run', file, '-i', 'not found'], 1), /not found/);
  assert.equal(hits.length, 0);
  const report = await cli(['collection', 'run', file, '-i', 'group', '-i', 'second', '-e', env, '-g', globals, '--env-var', 'mode=old', '--env-var=mode=local=test', '-r', 'junit']);
  assert.match(report, /tests="2" failures="0" errors="0"/);
  assert.deepEqual(hits, [['/first?q=abc', 'local=test', undefined], ['/second', undefined, 'fixture=one']]);
  const start = require('node:util').promisify(require('node:child_process').execFile);
  const { stdout } = await start(process.execPath, [path.join(__dirname, '../backend/cli.cjs'), 'run', file, '-i', 'Folder/First',
    '--env-var', 'base=' + local.origin, '--env-var', 'mode=node', '--global-var', 'q=next', '--format', 'text']);
  assert.match(stdout, /PASS status/);
  assert.deepEqual(hits.at(-1), ['/first?q=next', 'node', undefined]);
  assert.equal(await fs.readFile(store, 'utf8'), before);
  assert.deepEqual(await api(backend.origin, '/api/runner/runs'), { runs: [] });
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFF' + JSON.stringify(source));
});

test('Portable CLI validates JSON, environment, bounds, file access and empty selections', async () => {
  const { portableInput, resolveSelection, readInput } = require('../backend/cli-files.cjs');
  assert.throws(() => parseCliArguments(['run', 'file.json', '--env-var', 'missing']), /key=value/);
  assert.throws(() => parseCliArguments(['run', 'stored', '-g', 'globals.json']), /collection file/);
  assert.throws(() => parseCliArguments(['run', 'file.json', '-e', '-g', 'globals.json']), /requires a value/);
  assert.deepEqual(resolveSelection([{ id: 'root', name: 'First' }, { name: 'Folder', item: [{ name: 'First', id: 'nested' }] }], ['/First']), ['root']);
  assert.throws(() => resolveSelection([{ id: 'empty', name: 'Empty', item: [] }], ['Empty']), /empty/);
  await assert.rejects(readInput(__dirname, 'Collection', 20, fs.readFile), /regular file/);
  await assert.rejects(readInput(__filename, 'Collection', 0, fs.readFile), /limited/);
  await assert.rejects(portableInput({ collectionId: 'bad.json' }, async () => 'no'), /valid JSON/);
  await assert.rejects(portableInput({ collectionId: 'c', environmentId: 'e' }, async () => '{}'), /environment file/);
  const error = capture();
  assert.equal(await runCli({ args: ['run', 'empty.json'], readFile: async () => '{"info":{"name":"Empty"},"item":[]}', errorOutput: error.stream }), 1);
  assert.match(error.stream.toString(), /no runnable/);
});

test('CLI file run sends imported placement and nested structured URL with only the enabled parameters', async (t) => {
  const hits = [];
  const server = await startHttpServer((req, res) => {
    hits.push([req.url, req.headers['x-fixture']]);
    res.end('ok');
  });
  t.after(() => server.close());
  const file = {
    info: { name: 'HTTP fixture' },
    variable: [{ key: 'base', value: server.origin }, { key: 'value', value: 'test' }],
    auth: { type: 'apikey', apikey: [{ key: 'key', value: 'fixture' }, { key: 'value', value: '{{value}}' }, { key: 'in', value: 'query' }] },
    item: [
      { name: 'First', request: { url: { host: ['{{base}}'], path: 'one' } }, event: [{
        listen: 'prerequest', script: { exec: [
          "await pm.sendRequest({url:{raw:'{{base}}/nested?skip=1', query:[{key:'skip',value:'1',disabled:true}]}, auth:pm.request.auth})"
        ] }
      }] },
      { name: 'Second', request: { url: '{{base}}/two', auth: {
        type: 'apikey', apikey: [{ key: 'key', value: 'X-Fixture' }, { key: 'value', value: '{{value}}' }]
      } } }
    ]
  };
  const error = capture();
  assert.equal(await runCli({ args: ['run', 'file.json'], readFile: async () => JSON.stringify(file),
    output: capture().stream, errorOutput: error.stream }), 0, error.stream.toString());
  assert.deepEqual(hits, [['/nested?fixture=test', undefined], ['/one?fixture=test', undefined], ['/two', 'test']]);
});
