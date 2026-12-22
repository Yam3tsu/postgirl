const { variableScope } = require('../renderer/exchange.js');
const fs = require('node:fs/promises');
const { flattenItems } = require('./collection.cjs');
const { importGlobals, mergeGlobalValues } = require('./globals.cjs');

async function readInput(file, label, maximumMiB, readFile) {
  const maxBytes = maximumMiB * 1024 * 1024;
  const limit = new Error(label + ' files are limited to ' + maximumMiB + ' MiB.');
  let source;
  try {
    if (readFile === fs.readFile) {
      const stat = await fs.stat(file);
      if (!stat.isFile()) throw new Error('Expected a regular file.');
      if (stat.size > maxBytes) throw limit;
    }
    source = await readFile(file, 'utf8');
  } catch (error) {
    if (error === limit) throw error;
    throw new Error('Could not read ' + label.toLowerCase() + ' file: ' + error.message, { cause: error });
  }
  if (Buffer.byteLength(source) > maxBytes) throw limit;
  return source.replace(/^\uFEFF/, '');
}

async function portableInput(command, readFile) {
  async function json(file, label, size) {
    const source = await readInput(file, label, size, readFile);
    try { return JSON.parse(source); }
    catch { throw new Error(label + ' file must contain valid JSON.'); }
  }
  const collection = await json(command.collectionId, 'Collection', 20);
  let environment = command.environmentId ? await json(command.environmentId, 'Environment', 2) : undefined;
  if (command.environmentId && (!Array.isArray(environment?.values) || !environment.name || variableScope(environment) === 'globals')) {
    throw new Error('Expected an environment file in JSON format.');
  }
  if (command.envVars) {
    environment ||= { name: 'CLI', values: [] };
    environment.values = mergeGlobalValues(command.envVars, environment.values);
  }
  const globals = command.globalsPath ? importGlobals(await json(command.globalsPath, 'Globals', 2)) : [];
  return {
    version: 1, collections: [collection], environments: environment ? [environment] : [],
    globals: mergeGlobalValues(command.globalVars || [], globals)
  };
}

function selectionIndex(items) {
  const all = [];
  function visit(nodes, parents) {
    for (const item of nodes) {
      const path = [...parents, item.name];
      all.push({ item, path: path.join('/') });
      if (Array.isArray(item.item)) visit(item.item, path);
    }
  }
  visit(items, []);
  return all;
}

function resolveSelection(items, selectors) {
  const all = selectionIndex(items);
  const selected = new Set();
  for (const selector of selectors) {
    let matches = all.filter(({ item }) => item.id === selector);
    if (!matches.length) matches = all.filter(({ item }) => item.importSource?.id === selector);
    if (!matches.length && selector.includes('/')) matches = all.filter(({ path }) => path === selector.replace(/^\//, ''));
    if (!matches.length) matches = all.filter(({ item }) => item.name === selector);
    if (matches.length > 1) throw new Error('Ambiguous selection. Use the full folder path or item ID.');
    if (!matches.length) throw new Error('Selected request or folder was not found in the collection.');
    const { item } = matches[0];
    const requests = item.item ? flattenItems(item.item) : [item];
    if (!requests.length) throw new Error('Selected folder is empty.');
    for (const request of requests) selected.add(request.id);
  }
  return [...selected];
}

module.exports = { readInput, portableInput, resolveSelection, selectionIndex };
