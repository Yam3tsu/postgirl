const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { withBackend, api, startHttpServer } = require('./helpers.cjs');
const { executeSequence, saveRunSummary } = require('../backend/runner-sequence.cjs');
const { Store } = require('../backend/store.cjs');
const { RunnerJobManager } = require('../backend/runner.cjs');

const event = (listen, exec) => ({ listen, script: { exec: [exec] } });

test('Runner executes inherited scripts in order, follows source IDs and names, scopes locals, persists compact results', async (t) => {
  const { backend, directory } = await withBackend(t);
  const hits = [];
  const local = await startHttpServer((req, res) => { hits.push([req.url, req.headers['x-sequence']]); res.end('ok'); });
  t.after(() => local.close());
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const request = (name, id, ...events) => ({ name, id, request: { url: local.origin + '/' + name, method: 'GET' }, event: events });
  const collection = await post('import/collection', {
    info: { name: 'Example' },
    event: [event('prerequest', `
      pm.variables.set('order', pm.execution.location.current);
      pm.variables.set('v', 'local');
      pm.environment.set('v','env');
      pm.expect(pm.variables.get('v')).to.equal('local');
      pm.variables.unset('v');
      pm.expect(pm.variables.get('v')).to.equal('data');
      pm.expect(pm.iterationData.has('v')).to.be.true;
      pm.expect(pm.info.iterationCount).to.equal(2);
    `), event('test', "pm.test('collection', () => pm.response.to.be.ok)")],
    item: [{ name: 'Folder', event: [
      event('prerequest', `
        pm.expect(pm.execution.location.join('/')).to.eql('Example/Folder/' + pm.info.requestName);
        pm.request.addHeader({key:'X-Sequence',value:pm.variables.get('order')+'-'+pm.execution.location.current+'-'+pm.info.iteration});
      `), event('test', "pm.test('folder', () => pm.response.to.be.success)")],
    item: [
      request('start', 's', event('prerequest', "pm.execution.setNextRequest(null)"),
        event('test', "pm.variables.set('counter', (pm.variables.get('counter') || 0) + 1); pm.execution.setNextRequest('go')")),
      request('omitted', 'o'),
      request('middle', 'go', event('prerequest', "pm.execution.setNextRequest('end'); pm.execution.skipRequest(); throw Error('after skip')")),
      request('end', 'e', event('test', `
        pm.test('request', () => { pm.expect(pm.variables.get('counter')).to.equal(pm.info.iteration + 1); pm.expect(pm.info.requestId).to.be.a('string'); });
        pm.test.skip('sensitive-message');
        pm.execution.setNextRequest(null);
      `)),
      request('never', 'n')
    ] }]
  });
  const collectionId = collection.id;
  const report = await post('run', { collectionId, iterations: [{ v: 'data' }, { v: 'data', secret: 'private-row' }] });
  assert.equal(report.status, 'completed');
  assert.equal(report.iterationsCompleted, 2);
  assert.deepEqual(report.results.map((row) => row.name), ['start', 'middle', 'end', 'start', 'middle', 'end']);
  assert.equal(report.results[1].skipped, true);
  assert.deepEqual(report.results[2].tests.map((item) => item.name), ['collection', 'folder', 'request', 'sensitive-message']);
  assert.deepEqual(hits, [['/start','Example-Folder-0'], ['/end','Example-Folder-0'], ['/start','Example-Folder-1'], ['/end','Example-Folder-1']]);
  const reloaded = await new Store(path.join(directory, 'local-store.json')).load();
  const [summary] = reloaded.runnerRuns;
  assert.equal(summary.id, report.runId);
  assert.deepEqual(summary.tests, { passed: 10, failed: 0, skipped: 2 });
  assert.equal(summary.skipped, 2);
  assert.deepEqual(summary.statuses, { 200: 4 });
  assert.doesNotMatch(JSON.stringify(summary), /sensitive-message|private-row|127\.0\.0\.1|counter/);
  assert.equal('runnerRuns' in await api(backend.origin, '/api/state'), false);
  assert.equal(reloaded.collections[0].variables.length, 0);
  const only = collection.items[0].item[0].id;
  const subset = await post('run', { collectionId, requestIds: [only], iterations: [{ v: 'data' }, { v: 'data' }] });
  assert.equal(subset.results.length, 2);
  assert.match(subset.results[0].warning, /outside the selection/);
  await post('workspaces', { name: 'Separate' });
  assert.deepEqual((await api(backend.origin, '/api/runner/runs')).runs, []);
  await assert.rejects(api(backend.origin, '/api/run/' + report.runId), { status: 404 });
  await assert.rejects(post('run/' + report.runId + '/stop', {}), { status: 404 });
  await assert.rejects(api(backend.origin, '/api/runner/runs/' + report.runId, { method: 'DELETE' }), { status: 404 });
  await post('workspace/active', { workspaceId: collection.workspaceId });
  await api(backend.origin, '/api/runner/runs/' + report.runId, { method: 'DELETE' });
  assert.equal((await api(backend.origin, '/api/runner/runs')).runs.length, 1);
});

test('execution order prioritizes IDs, uses the last matching name and caps backward jumps', async () => {
  const requests = [{ id: 'a', name: 'first' }, { id: 'b', name: 'duplicate' }, { id: 'c', name: 'b' }, { id: 'd', name: 'duplicate' }];
  const rows = [];
  const control = { checkpoint: async () => true, record: (row) => rows.push(row) };
  const send = async (item) => ({ result: { tests: [] }, execution: { nextRequest: item.id === 'a' ? 'b' : 'duplicate' } });
  const report = await executeSequence({ requests, iterations: [{}], control, send });
  assert.equal(report.stopReason, 'jump-limit');
  assert.equal(rows.length, 103);
  assert.deepEqual(rows.slice(0, 3).map((row) => row.id), ['a','b','d']);
  assert.match(rows.at(-1).error, /100 backward/);
});

test('runner history is bounded per workspace, empty after deletion, and saving is part of the job', async () => {
  const state = { workspaces: [{ id: 'w' }], runnerRuns: [{ workspaceId: 'other' }] };
  for (let i = 0; i < 53; i++) saveRunSummary(state, { runId: i, workspaceId: 'w', createdAt: i, results: [{ error: 'network', tests: [] }] });
  assert.equal(state.runnerRuns.length, 51);
  assert.equal(state.runnerRuns[0].id, 52);
  assert.equal(state.runnerRuns.at(-1).workspaceId, 'other');
  state.workspaces = [];
  saveRunSummary(state, { workspaceId: 'w' });
  assert.equal(state.runnerRuns.length, 51);
  const manager = new RunnerJobManager();
  const job = manager.start({ totalRequests: 1, execute: async () => ({}), onFinish: async ({ runId }) => {
    assert.equal(manager.hasActiveJobs(), true);
    assert.equal(manager.stop(runId), null);
    throw new Error('Save failed');
  } });
  const failed = await manager.waitFor(job.runId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Save failed');
});

test('bail is opt-in and stops on a failed assertion or a transport error', async (t) => {
  const { backend } = await withBackend(t);
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const collectionId = (await post('collections', { name: 'Fail' })).id;
  const a = await post('requests', { collectionId, request: { method: 'GET', url: 'missing', preRequest: "pm.test('before', () => expect(1).to.eql(2)); pm.execution.skipRequest()" } });
  const b = await post('requests', { collectionId, request: { method: 'GET', url: 'missing' } });
  const failed = await post('run', { collectionId, stopOnFailure: true });
  assert.equal(failed.status, 'stopped');
  assert.equal(failed.stopReason, 'failure');
  assert.equal(failed.results.length, 1);
  assert.equal((await post('run', { collectionId })).results.length, 2);
  const error = await post('run', { collectionId, stopOnFailure: true, requestIds: [b.id, a.id] });
  assert.equal(error.results.length, 1);
  assert.match(error.results[0].error, /URL/);
  await assert.rejects(post('run', { collectionId, stopOnFailure: 'true' }), { status: 400 });
});
