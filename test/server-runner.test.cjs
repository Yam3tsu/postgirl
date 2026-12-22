const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { api, startHttpServer, waitFor, withBackend } = require('./helpers.cjs');

test('collection runner carries script-written Collection variables between requests and saves them', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-runner-collection-vars-');
  const received = [];
  const remote = await startHttpServer((req, res) => {
    received.push(req.url); res.writeHead(200); res.end('ok');
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Runner variable scope' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: {
    variables: [{ key: 'baseUrl', value: remote.origin }]
  } });
  const first = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'collection-var-write', name: 'Write scope', method: 'GET', url: '{{baseUrl}}/first',
    preRequest: "pm.collectionVariables.set('shared', 'runner-value')"
  } } });
  const second = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'collection-var-read', name: 'Read scope', method: 'GET', url: '{{baseUrl}}/{{shared}}'
  } } });
  const report = await api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: [first.id, second.id] } });
  assert.equal(report.status, 'completed');
  assert.deepEqual(received, ['/first', '/runner-value']);
  const state = await api(backend.origin, '/api/state');
  assert.equal(state.collections.find((item) => item.id === collection.id).variables.find((item) => item.key === 'shared').value, 'runner-value');
});

test('background collection runner pauses, resumes, reports progress, and aborts its active request on stop', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-runner-control-');
  let received = 0;
  let aborted = 0;
  const remote = await startHttpServer((req, res) => {
    received++;
    const timer = setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`request-${received}`); }, 1500);
    res.on('close', () => { if (!res.writableEnded) { aborted++; clearTimeout(timer); } });
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Controlled runner' } });
  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'controlled-runner-request', name: 'Slow', method: 'GET', url: remote.origin, timeout: 2000
  } } });
  const started = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, requestIds: [request.id], iterations: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }], delayMs: 250, background: true
  } });
  assert.equal(started.status, 'running');
  await waitFor(() => received === 1, { label: 'first background request' });
  await waitFor(async () => (await api(backend.origin, `/api/run/${started.runId}`)).completedRequests === 1, { label: 'first runner result' });
  const paused = await api(backend.origin, `/api/run/${started.runId}/pause`, { body: {} });
  assert.equal(paused.status, 'paused');
  const extraSegment = await fetch(new URL(`/api/run/${started.runId}/stop/extra`, backend.origin), { method: 'POST' });
  assert.equal(extraSegment.status, 404);
  assert.equal((await api(backend.origin, `/api/run/${started.runId}`)).status, 'paused');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(received, 1);
  assert.equal((await api(backend.origin, `/api/run/${started.runId}`)).completedRequests, 1);
  assert.equal((await api(backend.origin, `/api/run/${started.runId}/resume`, { body: {} })).status, 'running');
  await waitFor(() => received === 2, { label: 'second background request' });
  assert.equal((await api(backend.origin, `/api/run/${started.runId}/stop`, { body: {} })).status, 'stopping');
  await waitFor(async () => ['stopped', 'completed', 'failed'].includes((await api(backend.origin, `/api/run/${started.runId}`)).status), { label: 'runner stop completion' });
  const stopped = await api(backend.origin, `/api/run/${started.runId}`);
  assert.equal(aborted, 1);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.completedRequests, 2);
  assert.match(stopped.results[1].error, /Runner stopped/);
  assert.equal(stopped.totalRequests, 4);
  assert.deepEqual(stopped.selectedRequestIds, [request.id]);
  await assert.rejects(api(backend.origin, `/api/run/${started.runId}/resume`, { body: {} }), (error) => error.status === 409);
});

test('background runner merges Global, environment and Collection writes without overwriting concurrent edits', async (t) => {
  const { backend } = await withBackend(t, 'postgirl-runner-env-merge-');
  let received = 0;
  const remote = await startHttpServer((_req, res) => {
    received++;
    setTimeout(() => { res.writeHead(200); res.end('ok'); }, 150);
  });
  t.after(() => remote.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Runner environment merge' } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: {
    variables: [{ key: 'existing', value: 'initial' }]
  } });
  await api(backend.origin, '/api/globals', { method: 'PUT', body: { values: [{ key: 'existing', value: 'initial' }] } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Runner environment' } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: {
    name: environment.name, values: [{ key: 'existing', value: 'initial' }]
  } });
  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'runner-env-merge-request', name: 'Write environment', method: 'GET', url: remote.origin,
    preRequest: "pm.globals.set('fromRun', 'runner-value'); pm.globals.set('existing', 'runner-value'); pm.environment.set('fromRun', 'runner-value'); pm.environment.set('existing', 'runner-value'); pm.collectionVariables.set('fromRun', 'runner-value'); pm.collectionVariables.set('existing', 'runner-value')"
  } } });
  const started = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, requestIds: [request.id], environmentId: environment.id, background: true
  } });
  await waitFor(() => received === 1, { label: 'environment merge request in progress' });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: {
    name: environment.name,
    values: [{ key: 'existing', value: 'concurrent-value' }, { key: 'concurrent', value: 'kept' }]
  } });
  await api(backend.origin, `/api/collections/${collection.id}`, { method: 'PATCH', body: {
    variables: [{ key: 'existing', value: 'concurrent-value' }, { key: 'concurrent', value: 'kept' }]
  } });
  await api(backend.origin, '/api/globals', { method: 'PUT', body: { values: [
    { key: 'existing', value: 'concurrent-value' }, { key: 'concurrent', value: 'kept' }
  ] } });
  await waitFor(async () => ['completed', 'stopped', 'failed'].includes((await api(backend.origin, `/api/run/${started.runId}`)).status), { label: 'environment merge runner completion' });
  const state = await api(backend.origin, '/api/state');
  const values = Object.fromEntries(state.environments.find((item) => item.id === environment.id).values.map((item) => [item.key, item.value]));
  assert.equal(values.existing, 'concurrent-value');
  assert.equal(values.concurrent, 'kept');
  assert.equal(values.fromRun, 'runner-value');
  const collectionVariables = Object.fromEntries(state.collections.find((item) => item.id === collection.id).variables.map((item) => [item.key, item.value]));
  assert.equal(collectionVariables.existing, 'concurrent-value');
  assert.equal(collectionVariables.concurrent, 'kept');
  assert.equal(collectionVariables.fromRun, 'runner-value');
  const globalVariables = Object.fromEntries(state.globals.find((item) => item.workspaceId === state.activeWorkspaceId).values.map((item) => [item.key, item.value]));
  assert.equal(globalVariables.existing, 'concurrent-value');
  assert.equal(globalVariables.concurrent, 'kept');
  assert.equal(globalVariables.fromRun, 'runner-value');
});

test('Collection Runner repeats requests with per-iteration variables without persisting dataset values', async (t) => {
  const { backend } = await withBackend(t);
  const urls = [];
  const echo = await startHttpServer((req, res) => { urls.push(req.url); res.writeHead(200); res.end('ok'); });
  t.after(() => echo.close());
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Data runner' } });
  const environment = await api(backend.origin, '/api/environments', { body: { name: 'Runner env' } });
  await api(backend.origin, `/api/environments/${environment.id}`, { method: 'PUT', body: { name: environment.name, values: [{ key: 'token', value: 'environment-token', enabled: true }] } });
  await api(backend.origin, '/api/environment/active', { body: { environmentId: environment.id } });
  await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'runner-data-request', name: 'Data request', method: 'GET', url: `${echo.origin}/items?id={{id}}&token={{token}}`,
    tests: "pm.test('iteration data is available', () => pm.expect(pm.iterationData.get('id')).to.be.ok);"
  } } });

  const report = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, environmentId: environment.id,
    iterations: [{ id: 'first', token: 'dataset-token' }, { id: 'second' }]
  } });
  assert.equal(report.iterations, 2);
  assert.deepEqual(report.results.map((item) => item.iteration), [1, 2]);
  assert.deepEqual(report.results.map((item) => item.code), [200, 200]);
  assert.deepEqual(report.results.map((item) => item.tests[0].passed), [true, true]);
  assert.match(urls[0], /id=first&token=dataset-token/);
  assert.match(urls[1], /id=second&token=environment-token/);
  const state = await api(backend.origin, '/api/state');
  assert.deepEqual(state.environments.find((item) => item.id === environment.id).values, [{ key: 'token', value: 'environment-token', enabled: true }]);

  const extra = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: {
    id: 'runner-unselected-request', name: 'Unselected request', method: 'GET', url: `${echo.origin}/unselected`
  } } });
  const selected = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, requestIds: ['runner-data-request'], iterations: [{ id: 'selected' }], delayMs: 0
  } });
  assert.equal(selected.selectedRequests, 1);
  assert.equal(selected.results.length, 1);
  assert.equal(selected.results[0].id, 'runner-data-request');
  assert.doesNotMatch(urls.at(-1), /unselected/);
  const reordered = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, requestIds: [extra.id, 'runner-data-request'], iterations: [{}], delayMs: 0
  } });
  assert.deepEqual(reordered.results.map((item) => item.id), [extra.id, 'runner-data-request']);
  const delayedStart = Date.now();
  const delayed = await api(backend.origin, '/api/run', { body: {
    collectionId: collection.id, requestIds: [extra.id], iterations: [{}, {}], delayMs: 60
  } });
  assert.equal(delayed.results.length, 2);
  assert.equal(delayed.delayMs, 60);
  assert.ok(Date.now() - delayedStart >= 45);

  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, iterations: [{ nested: { invalid: true } }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, iterations: Array.from({ length: 101 }, () => ({})) } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: ['missing'] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: [] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, requestIds: ['runner-data-request', 'runner-data-request'] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: collection.id, delayMs: 30001 } }), (error) => error.status === 400);
});

async function runPerformanceProfile(t, backend) {
  const performanceDataValues = [];
  const echo = await startHttpServer((req, res) => {
    performanceDataValues.push(new URL(req.url, 'http://127.0.0.1').searchParams.get('sample'));
    res.writeHead(200); res.end('ok');
  });
  t.after(() => echo.close());
  const performanceCollection = await api(backend.origin, '/api/collections', { body: { name: 'Performance variables' } });
  await api(backend.origin, `/api/collections/${performanceCollection.id}`, { method: 'PATCH', body: { variables: [{ key: 'performanceUrl', value: echo.origin }] } });
  const report = await api(backend.origin, '/api/performance', { body: {
    request: { collectionId: performanceCollection.id, url: '{{performanceUrl}}/load?sample={{sample}}', method: 'GET' }, durationMs: 1000, concurrency: 2, profileType: 'ramp-up',
    iterations: [{ sample: 'first-row' }, { sample: 'second-row' }], datasetDistribution: 'round-robin',
    controlPoints: [
      { id: 'initial', timeMs: 0, virtualUsers: 0 }, { id: 'rampLeadStart', timeMs: 200, virtualUsers: 1 },
      { id: 'rampLeadEnd', timeMs: 700, virtualUsers: 2 }, { id: 'final', timeMs: 1000, virtualUsers: 2 }
    ]
  } });
  assert.equal(report.durationMs, 1000);
  assert.equal(report.concurrency, 2);
  assert.equal(report.profileType, 'ramp-up');
  assert.equal(report.maxVirtualUsers, 2);
  assert.equal(report.datasetRows, 2);
  assert.equal(report.datasetDistribution, 'round-robin');
  assert.ok(performanceDataValues.includes('first-row'));
  assert.ok(performanceDataValues.includes('second-row'));
  assert.deepEqual(report.controlPoints.map((point) => point.timeMs), [0, 200, 700, 1000]);
  assert.ok(report.virtualUserTimeline.some((point) => point.targetVirtualUsers > 0));
  assert.ok(report.actualDurationMs >= report.durationMs);
  assert.ok(report.completed > 0);
  assert.equal(report.statuses[200], report.completed);
  assert.ok(report.systemMetrics.length >= 2);
  assert.equal(report.systemMetricsSummary.sampleCount, report.systemMetrics.length);
  assert.ok(report.systemMetrics.every((sample) => Number.isFinite(sample.systemCpuPercent) && Number.isFinite(sample.processRssBytes)));
  assert.ok(Number.isFinite(report.systemMetricsSummary.peakSystemMemoryUsedPercent));
  for (const metric of ['minMs', 'maxMs', 'averageMs', 'p50Ms', 'p90Ms', 'p95Ms', 'p99Ms', 'actualRequestsPerSecond']) assert.ok(Number.isFinite(report[metric]));
  return { echo, report };
}

async function checkClosedEndpoint(backend) {
  const closedEndpoint = await startHttpServer((_req, res) => { res.end('unexpected'); });
  const closedUrl = closedEndpoint.origin;
  await closedEndpoint.close();
  const failureReport = await api(backend.origin, '/api/performance', { body: { request: { url: closedUrl, method: 'GET' }, durationMs: 1000, concurrency: 1 } });
  assert.equal(failureReport.completed, 0);
  assert.ok(failureReport.failed > 0);
  assert.equal(Object.values(failureReport.errors).reduce((sum, count) => sum + count, 0), failureReport.failed);
  return failureReport;
}

test('backend reports runner, flow and performance failures with local results', async (t) => {
  const { backend, directory } = await withBackend(t);
  await assert.rejects(api(backend.origin, '/api/grpc', { body: {} }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/run', { body: { collectionId: 'missing' } }), (error) => error.status === 404);
  await assert.rejects(api(backend.origin, '/api/flows/missing/run', { body: {} }), (error) => error.status === 404);
  const collection = await api(backend.origin, '/api/collections', { body: { name: 'Invalid requests' } });
  const request = await api(backend.origin, '/api/requests', { body: { collectionId: collection.id, request: { name: 'bad', method: 'GET', url: 'file:///tmp/no' } } });
  const run = await api(backend.origin, '/api/run', { body: { collectionId: collection.id } });
  assert.match(run.results[0].error, /URL http/);
  const flow = await api(backend.origin, '/api/flows', { body: { name: 'Broken' } });
  await assert.rejects(api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { name: 'Must not be applied', steps: [{ collectionId: 'missing', requestId: 'missing' }] } }), (error) => error.status === 400);
  assert.equal((await api(backend.origin, '/api/state')).flows.find((item) => item.id === flow.id).name, 'Broken');
  await api(backend.origin, `/api/flows/${flow.id}`, { method: 'PUT', body: { steps: [{ collectionId: collection.id, requestId: request.id }] } });
  const flowRun = await api(backend.origin, `/api/flows/${flow.id}/run`, { body: {} });
  assert.equal(flowRun.results.length, 1);
  assert.match(flowRun.results[0].error, /URL http/);
  await assert.rejects(api(backend.origin, '/api/send', { body: { url: 'file:///tmp/no' } }), (error) => error.status === 400);

  const { echo, report } = await runPerformanceProfile(t, backend);
  await assert.rejects(api(backend.origin, '/api/performance', { body: { request: { url: echo.origin }, durationMs: 1000, profileType: 'unknown' } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/performance', { body: { request: { url: echo.origin }, iterations: [{ nested: { invalid: true } }] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/performance', { body: { request: { url: echo.origin }, datasetDistribution: 'unsupported' } }), (error) => error.status === 400);
  const failureReport = await checkClosedEndpoint(backend);
  const performanceRuns = await api(backend.origin, '/api/performance/runs');
  assert.equal(performanceRuns.runs.length, 2);
  assert.ok(performanceRuns.runs.some((entry) => entry.id === report.id && entry.report.completed === report.completed));
  assert.ok(performanceRuns.runs.some((entry) => entry.id === failureReport.id && entry.report.failed === failureReport.failed));
  assert.equal(performanceRuns.runs.some((entry) => JSON.stringify(entry).includes(echo.origin)), false);
  assert.equal(performanceRuns.runs.some((entry) => JSON.stringify(entry).includes('first-row')), false);
  const comparison = await api(backend.origin, '/api/performance/runs/compare', { body: { runIds: [report.id, failureReport.id] } });
  assert.deepEqual(comparison.runs.map((entry) => entry.id), [report.id, failureReport.id]);
  assert.equal(comparison.metricDefinitions.find((metric) => metric.key === 'p95Ms').label, 'p95 latency');
  assert.ok(comparison.runs[0].systemMetrics.length > 0);
  assert.equal(JSON.stringify(comparison).includes(echo.origin), false);
  assert.equal(JSON.stringify(comparison).includes('first-row'), false);
  await assert.rejects(api(backend.origin, '/api/performance/runs/compare', { body: { runIds: [report.id] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/performance/runs/compare', { body: { runIds: [report.id, failureReport.id, 'a', 'b', 'c', 'd'] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/performance/runs/compare', { body: { runIds: [report.id, report.id] } }), (error) => error.status === 400);
  await assert.rejects(api(backend.origin, '/api/performance/runs/compare', { body: { runIds: ['missing', report.id] } }), (error) => error.status === 404);
  const savedRunId = performanceRuns.runs.find((entry) => entry.id === report.id).id;
  const betaWorkspace = await api(backend.origin, '/api/workspaces', { body: { name: 'Performance beta' } });
  assert.deepEqual((await api(backend.origin, '/api/performance/runs')).runs, []);
  const betaReport = await api(backend.origin, '/api/performance', { body: { request: { url: echo.origin, method: 'GET', name: 'Beta performance' }, durationMs: 1000 } });
  assert.equal((await api(backend.origin, '/api/performance/runs')).runs[0].id, betaReport.id);
  await assert.rejects(api(backend.origin, '/api/performance/runs/compare', { body: { runIds: [savedRunId, betaReport.id] } }), (error) => error.status === 404);
  await api(backend.origin, '/api/workspace/active', { body: { workspaceId: (await api(backend.origin, '/api/state')).workspaces[0].id } });
  assert.equal((await api(backend.origin, '/api/performance/runs')).runs.length, 2);
  await api(backend.origin, `/api/performance/runs/${savedRunId}`, { method: 'DELETE' });
  assert.equal((await api(backend.origin, '/api/performance/runs')).runs.length, 1);
  await assert.rejects(api(backend.origin, `/api/performance/runs/${betaWorkspace.id}`, { method: 'DELETE' }), (error) => error.status === 404);
  await api(backend.origin, `/api/workspaces/${betaWorkspace.id}`, { method: 'DELETE' });
  const persistedRuns = JSON.parse(await fs.readFile(path.join(directory, 'local-store.json'), 'utf8')).performanceRuns;
  assert.equal(persistedRuns.some((entry) => entry.workspaceId === betaWorkspace.id), false);
  await assert.rejects(api(backend.origin, '/api/performance', { body: { request: { collectionId: 'missing', url: echo.origin } } }), (error) => error.status === 404);
});
