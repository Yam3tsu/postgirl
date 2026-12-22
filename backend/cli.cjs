const fs = require('node:fs/promises');

const { parseRunnerCsv } = require('../renderer/runner-data.js');
const { readInput, portableInput, resolveSelection, selectionIndex } = require('./cli-files.cjs');
const { flattenItems } = require('./collection.cjs');

const USAGE = `Postgirl CLI

Usage:
  postgirl --cli list [--format json|text]
  postgirl --cli requests <collection-id|file.json> [--format json|text]
  postgirl --cli history [--format json|text]
  postgirl --cli run <collection-id|file.json> [--request <id|name|path> ...] [--environment <id|file>]
    [--iterations <json-or-csv-file>] [--iteration-count <1-100>] [--delay <ms>] [--bail] [--format json|text|junit]

With a .json collection, the store is disposable. Only run trusted scripts.
  -e <file> and -g <file> load Environment and Globals JSON in that store.
  --env-var key=value and --global-var key=value override file values (repeatable).
  -i accepts a request or folder. Paths use forward slashes.

Run aliases: -n for --iteration-count, -d or --iteration-data for --iterations,
  -i for --request, --delay-request for --delay, -e for --environment, -g for --globals,
  -r or --reporters for a single format (cli, json or junit).
`;
const ALIASES = new Map([
  ['-n', '--iteration-count'], ['-i', '--request'], ['-d', '--iterations'], ['-e', '--environment'], ['-g', '--globals'],
  ['--iteration-data', '--iterations'], ['--delay-request', '--delay'], ['-r', '--format'], ['--reporters', '--format']
]);
const OPTIONS = new Set(['globals', 'env-var', 'global-var', 'environment', 'iterations', 'delay', 'format', 'request', 'iteration-count', 'bail']);

function validateCliOption(name, command, options) {
  if (!OPTIONS.has(name)) throw new Error(`Unknown CLI option --${name}.`);
  if (command !== 'run' && name !== 'format') throw new Error(`CLI option --${name} is only valid for run.`);
  if (!['request', 'env-var', 'global-var'].includes(name) && Object.hasOwn(options, name)) throw new Error(`CLI option --${name} was provided more than once.`);
}

function storeCliOption(name, options, value) {
  if (name === 'request') {
    options.request ||= [];
    if (options.request.includes(value)) throw new Error('Request IDs must be unique.');
    options.request.push(value);
  } else if (name === 'env-var' || name === 'global-var') {
    const separator = value.indexOf('=');
    const key = value.slice(0, separator).trim();
    if (separator <= 0 || !key || key.length > 200) throw new Error('Expected key=value with a variable name of 1 to 200 characters.');
    options[name] ||= new Map();
    options[name].set(key, { key, value: value.slice(separator + 1) });
  } else options[name] = value;
}

function readCommand(args) {
  if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) throw new Error('CLI arguments must be strings.');
  const [command = 'help', ...rest] = args[0] === 'collection' && args[1] === 'run' ? args.slice(1) : args;
  if (['help', '--help', '-h'].includes(command)) return { command: 'help' };
  if (!['list', 'requests', 'history', 'run'].includes(command)) throw new Error(`Unknown CLI command “${command}”. Use --cli help.`);
  return { rest, command };
}

function parseOptions(rest, command) {
  const positionals = [];
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index].split('=', 1)[0];
    const token = (ALIASES.get(flag) || flag) + rest[index].slice(flag.length);
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const equal = token.indexOf('=');
    const name = token.slice(2, equal < 0 ? undefined : equal);
    validateCliOption(name, command, options);
    if (name === 'bail') {
      if (equal >= 0) throw new Error('--bail does not take a value.');
      options.bail = true;
      continue;
    }
    const value = equal >= 0 ? token.slice(equal + 1) : rest[++index];
    if (value === undefined || value === '' || value.startsWith('--') || ALIASES.has(value)) throw new Error(`CLI option --${name} requires a value.`);
    storeCliOption(name, options, value);
  }
  return { options, positionals };
}

function validateRunOptions(target, options) {
  if (!target.file && (options.globals || options['env-var'] || options['global-var'])) {
    throw new Error('Globals and variable overrides require a .json collection file.');
  }
  const count = Number(options['iteration-count'] ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('Iteration count must be an integer from 1 to 100.');
  const delayMs = options.delay === undefined ? 0 : Number(options.delay);
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) throw new Error('CLI delay must be an integer from 0 to 30000 milliseconds.');
  return { count, delayMs };
}

function buildRunCommand({ command, format, target, options, count, delayMs }) {
  return {
    command, format, ...target,
    ...(options.globals ? { globalsPath: options.globals } : {}),
    ...(options['env-var'] ? { envVars: [...options['env-var'].values()] } : {}),
    ...(options['global-var'] ? { globalVars: [...options['global-var'].values()] } : {}),
    ...(options.request ? { requestIds: options.request } : {}),
    ...(options.bail ? { stopOnFailure: true } : {}),
    ...(options['iteration-count'] ? { iterationCount: count } : {}),
    ...(options.environment ? { environmentId: options.environment } : {}),
    ...(options.iterations ? { iterationsPath: options.iterations } : {}),
    delayMs
  };
}

function parseCliArguments(args) {
  const { rest, command } = readCommand(args);
  if (command === 'help') return { command };
  const { options, positionals } = parseOptions(rest, command);
  const format = options.format === 'cli' ? 'text' : options.format || 'json';
  if (!['json', 'text'].includes(format) && !(command === 'run' && format === 'junit')) throw new Error('CLI format must be json or text. Runs also support junit.');
  if (command === 'list' || command === 'history') {
    if (positionals.length) throw new Error(`The ${command} command does not take positional arguments.`);
    return { command, format };
  }
  if (positionals.length !== 1 || !positionals[0]) throw new Error(`The ${command} command requires one collection ID.`);
  const target = { collectionId: positionals[0], ...(/\.json$/i.test(positionals[0]) ? { file: true } : {}) };
  if (command === 'requests') return { command, format, ...target };
  const { count, delayMs } = validateRunOptions(target, options);
  return buildRunCommand({ command, format, target, options, count, delayMs });
}

function write(stream, value) {
  stream.write(`${value}\n`);
}

async function requestJson(fetcher, origin, route, body) {
  const response = await fetcher(new URL(route, origin), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`Local backend returned an invalid response (${response.status}).`); }
  if (!response.ok) throw new Error(result.error || `Local backend returned HTTP ${response.status}.`);
  return result;
}

function reportHasFailures(report) {
  return report.status === 'failed' || (report.results || []).some((result) => result.error || (result.tests || []).some((item) => !item.skipped && !item.passed));
}

function formatRunText(report) {
  const lines = [`Run ${report.collection} · ${report.results.length} request(s) · ${report.iterations} iteration(s)`];
  for (const result of report.results || []) {
    lines.push(`${result.error ? 'ERROR' : result.skipped ? 'SKIP' : result.code}  iteration ${result.iteration} · ${result.name}${result.responseTime ? ` · ${result.responseTime} ms` : ''}${result.error ? ` · ${result.error}` : ''}`);
    if (result.warning) lines.push('  ' + result.warning);
    for (const item of result.tests || []) lines.push(`  ${item.skipped ? 'SKIP' : item.passed ? 'PASS' : 'FAIL'} ${item.name}${item.error ? `: ${item.error}` : ''}`);
  }
  if (report.stopReason || report.error) lines.push(report.error || 'Stopped · ' + report.stopReason);
  return lines.join('\n');
}

function xml(value) {
  return String(value).toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
}

function formatJUnit(report) {
  const cases = [];
  let failures = 0, errors = 0, skipped = 0, timeMs = 0;
  for (const row of report.results || []) {
    const assertions = [...row.tests || []];
    if (row.error || row.skipped || !assertions.length) assertions.unshift({ name: 'Request', passed: true, skipped: row.skipped, transportError: row.error });
    timeMs += row.responseTime || 0;
    assertions.forEach((item, index) => {
      let detail = '';
      if (item.transportError) { errors++; detail = `<error message="${xml(item.transportError)}"/>`; }
      else if (item.skipped) { skipped++; detail = '<skipped/>'; }
      else if (!item.passed) { failures++; detail = `<failure message="${xml(item.error || 'Failed assertion')}"/>`; }
      cases.push(`  <testcase classname="${xml(row.name)}" name="${row.iteration} · ${xml(item.name)}" time="${index ? 0 : (row.responseTime || 0) / 1000}">${detail}</testcase>`);
    });
  }
  if (report.error) {
    errors++;
    cases.push(`  <testcase name="Runner"><error message="${xml(report.error)}"/></testcase>`);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xml(report.collection)}" tests="${cases.length}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${timeMs / 1000}">`,
    ...cases, '</testsuite>'
  ].join('\n');
}

async function printHistory(fetcher, origin, output, command) {
  const { runs } = await requestJson(fetcher, origin, '/api/runner/runs');
  write(output, command.format === 'json' ? JSON.stringify(runs, null, 2)
    : runs.map((run) => `${run.createdAt}  ${run.collectionId} · ${run.status} · ${run.completedRequests} steps · ${run.tests.failed} failed tests`).join('\n'));
  return 0;
}

async function printCollections(fetcher, origin, output, command) {
  const state = await requestJson(fetcher, origin, '/api/state');
  const payload = {
    workspace: state.workspaces.find((item) => item.id === state.activeWorkspaceId)?.name || null,
    collections: state.collections.map(({ id, name }) => ({ id, name }))
  };
  write(output, command.format === 'json'
    ? JSON.stringify(payload, null, 2)
    : [`Collections · ${payload.workspace || 'active workspace'}`, ...payload.collections.map((item) => `${item.id}\t${item.name}`)].join('\n'));
  return 0;
}

function printRequests(collection, command, output) {
  const requests = selectionIndex(collection.items).filter(({ item }) => !item.item).map(({ item, path }) => ({
    id: command.file ? item.importSource?.id || '/' + path : item.id,
    displayPath: path.split('/').join(' / '), method: item.method
  }));
  write(output, command.format === 'json' ? JSON.stringify(requests, null, 2)
    : requests.map((item) => `${item.id}\t${item.method}\t${item.displayPath}`).join('\n'));
  return 0;
}

async function readIterations(command, readFile) {
  let iterations;
  if (command.iterationsPath) {
    const source = await readInput(command.iterationsPath, 'Runner data', 10, readFile);
    if (/\.csv$/i.test(command.iterationsPath)) iterations = parseRunnerCsv(source);
    else {
      try { iterations = JSON.parse(source); }
      catch { throw new Error('Runner data file must contain a JSON array.'); }
      if (!Array.isArray(iterations)) throw new Error('Runner data file must contain a JSON array.');
    }
  }
  if (command.iterationCount) {
    if (iterations?.length > 100) throw new Error('A collection run is limited to 100 iterations.');
    const rows = iterations?.length ? iterations : [{}];
    const extraRows = Math.max(0, command.iterationCount - rows.length);
    if (Buffer.byteLength(JSON.stringify(rows)) + extraRows * (1 + Buffer.byteLength(JSON.stringify(rows.at(-1)))) > 10 * 1024 * 1024) {
      throw new Error('Expanded iteration data is limited to 10 MiB.');
    }
    iterations = Array.from({ length: command.iterationCount }, (_, index) => rows[Math.min(index, rows.length - 1)]);
  }
  return iterations;
}

async function submitRun(fetcher, origin, command, iterations, output) {
  const report = await requestJson(fetcher, origin, '/api/run', {
    collectionId: command.collectionId, ...(command.environmentId ? { environmentId: command.environmentId } : {}),
    ...(command.requestIds ? { requestIds: command.requestIds } : {}),
    ...(command.stopOnFailure ? { stopOnFailure: true } : {}),
    ...(iterations === undefined ? {} : { iterations }), delayMs: command.delayMs
  });
  write(output, command.format === 'json' ? JSON.stringify(report, null, 2) : command.format === 'junit' ? formatJUnit(report) : formatRunText(report));
  return report.status === 'failed' ? 1 : reportHasFailures(report) ? 2 : 0;
}

async function runCollectionCommand(fetcher, origin, command, output, readFile) {
  const state = await requestJson(fetcher, origin, '/api/state');
  const collection = state.collections.find((item) => item.id === command.collectionId);
  if (!collection) throw new Error('Collection ID was not found in the active workspace.');
  if (command.command === 'requests') {
    return printRequests(collection, command, output);
  }
  if (command.requestIds) command.requestIds = resolveSelection(collection.items, command.requestIds);
  if (command.file && !flattenItems(collection.items).some((item) => item.url && item.method
    && (!command.requestIds || command.requestIds.includes(item.id)))) {
    throw new Error('Collection contains no runnable HTTP requests.');
  }
  const iterations = await readIterations(command, readFile);
  return await submitRun(fetcher, origin, command, iterations, output);
}

async function runCli({ args = [], origin, openLocalBackend, output = process.stdout, errorOutput = process.stderr, fetcher = fetch, readFile = fs.readFile } = {}) {
  let disposable;
  try {
    const command = parseCliArguments(args);
    if (command.command === 'help') { write(output, USAGE.trimEnd()); return 0; }
    if (command.file) {
      const document = await portableInput(command, readFile);
      disposable = await require('./server.cjs').createBackend({ dataPath: null });
      origin = disposable.origin;
      const imported = await requestJson(fetch, origin, '/api/import/data-backup', document);
      command.collectionId = imported.collectionIds[0];
      command.environmentId = imported.environmentIds[0];
      if (document.environments.length && !command.environmentId) throw new Error('Expected an Environment, received a Globals document.');
      fetcher = fetch;
    } else if (!origin && openLocalBackend) origin = await openLocalBackend();
    if (!origin) throw new Error('The local backend is not available.');
    if (command.command === 'history') {
      return await printHistory(fetcher, origin, output, command);
    }
    if (command.command === 'list') {
      return await printCollections(fetcher, origin, output, command);
    }
    return await runCollectionCommand(fetcher, origin, command, output, readFile);
  } catch (error) {
    write(errorOutput, `Error: ${error?.message || String(error)}`);
    return 1;
  } finally {
    if (disposable) await disposable.close();
  }
}

if (require.main === module) {
  runCli({ args: process.argv.slice(2) }).then((code) => { process.exitCode = code; });
}

module.exports = { parseCliArguments, reportHasFailures, formatRunText, formatJUnit, runCli, USAGE };
