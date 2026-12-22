const vm = require('node:vm');

const SKIP = Symbol('skipRequest');

function scriptChain(input, state) {
  const collection = input.collectionId && state.collections?.find((item) => item.id === input.collectionId
    && (!input.workspaceId || item.workspaceId === input.workspaceId));
  if (!collection) return [input];
  const findParents = (items) => {
    for (const item of items || []) {
      if (!Array.isArray(item.item)) {
        if (!input.folderId && item.id === input.id) return [];
        continue;
      }
      if (item.id === input.folderId) return [item];
      const parents = findParents(item.item);
      if (parents) return [item, ...parents];
    }
  };
  const parents = (input.folderId || (!Object.hasOwn(input, 'folderId') && input.id)) ? findParents(collection.items) : [];
  return [collection, ...(parents || []), input];
}

function executionContext({ input = {}, owner = input, chain = [input], execution = {}, iteration = 0, iterationCount = 1 }, eventName) {
  const location = chain.map((item) => item.name || '');
  location.current = owner.name;
  return {
    info: Object.freeze({ eventName, iteration, iterationCount, requestName: input.name, requestId: input.id }),
    execution: {
      location: Object.freeze(location),
      setNextRequest(target) {
        if (target !== null && typeof target !== 'string') throw new TypeError('Expected a request name, ID or null.');
        execution.nextRequest = target;
      },
      skipRequest() {
        if (eventName !== 'prerequest') throw new TypeError('pm.execution.skipRequest is only available in pre-request scripts.');
        execution.skipped = true;
        throw SKIP;
      }
    }
  };
}

function evaluateScript(script, pm, tracker) {
  const context = { pm, expect: pm.expect, console: Object.freeze({ log() {}, warn() {}, error() {} }) };
  let compiled;
  try { compiled = new vm.Script(script); }
  catch (error) {
    if (!(error instanceof SyntaxError) || !/\bawait\b/.test(script)) throw error;
    compiled = new vm.Script('(async () => {\n' + script + '\n})()');
  }
  try {
    const returned = compiled.runInNewContext(context, { timeout: 250 });
    if (returned && typeof returned.then === 'function') {
      tracker.track(Promise.resolve(returned).catch((error) => { if (error !== SKIP) throw error; }), { captureError: true, script: true });
    }
  } catch (error) { if (error !== SKIP) throw error; }
}

module.exports = { scriptChain, executionContext, evaluateScript };
