const { applyCollectionVariableValues, applyGlobalVariableChanges, globalChangesForKeys, saveValue, sendLocalRequest, snapshotVariableValues, variableMatchesSnapshot } = require('../local-request.cjs');
const { buildLoadProfile, getTargetVUCount, selectPerformanceDataRow, validatePerformanceDataset } = require('../performance.cjs');
const { buildPerformanceComparison } = require('../performance-compare.cjs');
const { calculatePerformanceMetricSample, readPerformanceSnapshot, summarizePerformanceMetrics } = require('../system-metrics.cjs');
const { executeSequence, saveRunSummary } = require('../runner-sequence.cjs');
const { flattenItems } = require('../collection.cjs');
const { id, now } = require('../store.cjs');
const { performanceRequests, performanceStats, reportLabel } = require('../performance-requests.cjs');
const { readJson, sendJson } = require('../http.cjs');

async function handleRunnerHistory({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'GET' && route === '/runner/runs') {
    const runs = (state.runnerRuns || []).filter((run) => run.workspaceId === workspaceId);
    return sendJson(res, 200, { runs });
  }
  if (req.method === 'DELETE' && route.startsWith('/runner/runs/')) {
    const runId = route.slice('/runner/runs/'.length);
    const index = (state.runnerRuns || []).findIndex((run) => run.workspaceId === workspaceId && run.id === runId);
    if (index < 0) return sendJson(res, 404, { error: 'Run not found.' });
    state.runnerRuns.splice(index, 1);
    await store.save();
    return sendJson(res, 200, { ok: true });
  }
}

function controlRun(req, route, runnerJobs, workspaceId, res) {
  if (req.method === 'GET' && route.startsWith('/run/')) {
    const runId = route.split('/')[2];
    const job = runnerJobs.get(runId);
    return job?.workspaceId === workspaceId ? sendJson(res, 200, job) : sendJson(res, 404, { error: 'Runner job not found' });
  }
  const runnerControlParts = route.split('/');
  if (req.method === 'POST' && route.startsWith('/run/') && runnerControlParts.length === 4 && ['pause', 'resume', 'stop'].includes(runnerControlParts[3])) {
    const [, , runId, action] = runnerControlParts;
    if (runnerJobs.get(runId)?.workspaceId !== workspaceId) return sendJson(res, 404, { error: 'Runner job not found' });
    const job = runnerJobs[action](runId);
    return job ? sendJson(res, 200, job) : sendJson(res, 409, { error: `Runner job cannot ${action} in its current state.` });
  }
}

function runnerSelection(body, collection) {
  let iterations = body.iterations === undefined ? [{}] : body.iterations;
  if (!Array.isArray(iterations)) throw new Error('Iterations must be an array of data objects');
  if (iterations.length === 0) iterations = [{}];
  if (iterations.length > 100) throw new Error('A collection run is limited to 100 iterations');
  if (iterations.some((row) => !row || typeof row !== 'object' || Array.isArray(row)
    || Object.values(row).some((value) => value !== null && typeof value === 'object'))) {
    throw new Error('Each iteration must be a flat JSON object');
  }
  const availableRequests = flattenItems(collection.items).filter((item) => item.url && item.method);
  let requests = availableRequests;
  if (body.requestIds !== undefined) {
    if (!Array.isArray(body.requestIds) || body.requestIds.some((itemId) => typeof itemId !== 'string') || new Set(body.requestIds).size !== body.requestIds.length) {
      throw new Error('Selected request IDs must be a unique array of strings.');
    }
    if (body.requestIds.length === 0) throw new Error('Select at least one saved request to run.');
    const requestMap = new Map(availableRequests.map((request) => [request.id, request]));
    if (body.requestIds.some((itemId) => !requestMap.has(itemId))) throw new Error('One or more selected requests do not belong to this collection.');
    requests = body.requestIds.map((itemId) => requestMap.get(itemId));
  }
  requests = structuredClone(requests);
  iterations = structuredClone(iterations);
  const delayMs = body.delayMs === undefined ? 0 : Number(body.delayMs);
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) throw new Error('Runner delay must be an integer from 0 to 30000 milliseconds.');
  if (body.stopOnFailure !== undefined && typeof body.stopOnFailure !== 'boolean') throw new Error('stopOnFailure must be a boolean.');
  return { iterations, requests, delayMs };
}

async function handleRun({ req, res, route, store, state, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache, runnerJobs }) {
  if (req.method !== 'POST' || route !== '/run') return controlRun(req, route, runnerJobs, workspaceId, res);
  const body = await readJson(req);
  const collection = store.collection(body.collectionId, workspaceId);
  if (!collection) return sendJson(res, 404, { error: 'Collection not found' });
  const environmentId = body.environmentId || state.activeEnvironmentId;
  if (environmentId && !state.environments.some((item) => item.id === environmentId && !item.builtIn && item.workspaceId === workspaceId)) return sendJson(res, 404, { error: 'Environment not found' });
  let selection;
  try { selection = runnerSelection(body, collection); }
  catch (error) { return sendJson(res, 400, { error: error.message }); }
  const { iterations, requests, delayMs } = selection;
  const metadata = { workspaceId, collectionId: collection.id, collection: collection.name, iterations: iterations.length, selectedRequests: requests.length, selectedRequestIds: requests.map((request) => request.id), delayMs };
  const started = runnerJobs.start({
    totalRequests: iterations.length * requests.length, metadata,
    execute: async (control) => {
      const runState = structuredClone(state);
      const persistedEnvironmentKeys = new Set();
      const persistedCollectionKeys = new Set();
      const persistedGlobalKeys = new Set();
      const initialEnvironment = runState.environments.find((item) => item.id === environmentId);
      const initialCollection = runState.collections.find((item) => item.id === collection.id);
      const initialGlobals = runState.globals.find((item) => item.workspaceId === workspaceId);
      const environmentBaseline = snapshotVariableValues(initialEnvironment?.values);
      const collectionBaseline = snapshotVariableValues(initialCollection?.variables);
      const globalBaseline = snapshotVariableValues(initialGlobals?.values);
      const report = await executeSequence({
        requests, iterations, control, delayMs, stopOnFailure: body.stopOnFailure,
        send: async (request, run) => {
          const beforeEnvironment = runState.environments.find((item) => item.id === environmentId);
          const previousValues = new Map((beforeEnvironment?.values || []).filter((item) => item.enabled !== false).map((item) => [item.key, item.value]));
          const { result, execution, environmentValues, collectionValues, globalChanges } = await sendLocalRequest({ ...request, collectionId: collection.id, environmentId, iterationData: iterations[run.iteration] }, runState, { store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache, signal: control.signal, run });
          for (const key of applyCollectionVariableValues(runState.collections.find((item) => item.id === collection.id), collectionValues)) persistedCollectionKeys.add(key);
          for (const key of applyGlobalVariableChanges(runState, workspaceId, globalChanges)) persistedGlobalKeys.add(key);
          for (const [key, value] of Object.entries(environmentValues)) {
            if (!Object.hasOwn(iterations[run.iteration], key) && (!previousValues.has(key) || String(previousValues.get(key)) !== String(value))) {
              saveValue(runState, environmentId, key, value);
              persistedEnvironmentKeys.add(key);
            }
          }
          return { result, execution };
        }
      });
      if (environmentId) {
        const runEnvironment = runState.environments.find((item) => item.id === environmentId);
        const liveEnvironment = state.environments.find((item) => item.id === environmentId);
        if (runEnvironment && liveEnvironment) {
          const runValues = new Map(runEnvironment.values.map((entry) => [entry.key, entry.value]));
          for (const key of persistedEnvironmentKeys) {
            if (runValues.has(key) && variableMatchesSnapshot(liveEnvironment.values, environmentBaseline, key)) saveValue(state, environmentId, key, runValues.get(key));
          }
        }
      }
      const runCollection = runState.collections.find((item) => item.id === collection.id);
      const liveCollection = store.collection(collection.id, workspaceId);
      if (runCollection && liveCollection) {
        const runVariables = new Map((runCollection.variables || []).map((entry) => [entry.key, entry.value]));
        const updates = Object.fromEntries([...persistedCollectionKeys]
          .filter((key) => runVariables.has(key) && variableMatchesSnapshot(liveCollection.variables, collectionBaseline, key))
          .map((key) => [key, runVariables.get(key)]));
        applyCollectionVariableValues(liveCollection, updates);
      }
      const runGlobals = runState.globals.find((item) => item.workspaceId === workspaceId);
      const liveGlobals = state.globals.find((item) => item.workspaceId === workspaceId);
      if (runGlobals && liveGlobals) {
        const updates = globalChangesForKeys(runGlobals, [...persistedGlobalKeys]
          .filter((key) => variableMatchesSnapshot(liveGlobals.values, globalBaseline, key)));
        applyGlobalVariableChanges(state, workspaceId, updates);
      }
      return report;
    },
    onFinish: (job) => store.mutate((data) => saveRunSummary(data, job))
  });
  if (body.background === true) return sendJson(res, 202, started);
  const completed = await runnerJobs.waitFor(started.runId);
  return sendJson(res, 200, { ...completed, ...completed.report, results: completed.results });
}

async function compareReports(req, state, workspaceId, res) {
  const body = await readJson(req);
  try {
    const runIds = body.runIds;
    if (!Array.isArray(runIds)) throw new Error('Performance run IDs must be an array.');
    if (runIds.length < 2 || runIds.length > 5) throw new Error('Choose between two and five performance runs to compare.');
    if (runIds.some((runId) => typeof runId !== 'string' || !runId) || new Set(runIds).size !== runIds.length) {
      throw new Error('Performance run IDs must be unique.');
    }
    const scopedRuns = state.performanceRuns || [];
    const selectedRuns = runIds.map((runId) => scopedRuns.find((item) => item.id === runId && item.workspaceId === workspaceId));
    if (selectedRuns.some((run) => !run)) return sendJson(res, 404, { error: 'Performance run not found.' });
    return sendJson(res, 200, buildPerformanceComparison(selectedRuns));
  } catch (error) { return sendJson(res, 400, { error: error.message }); }
}

function performancePlan(body, input, collection) {
  const requests = performanceRequests(input, body.requestIds, collection);
  const stats = performanceStats(requests);
  const durationMs = Math.min(Math.max(Number(body.durationMs) || 10000, 1000), 30000);
  const concurrency = Math.min(Math.max(Number(body.concurrency) || 1, 1), 100);
  const dataFile = validatePerformanceDataset(body.iterations, body.datasetDistribution);
  const { rows: dataset, distributionType: datasetDistribution } = dataFile;
  const profile = buildLoadProfile(body.profileType || 'fixed', durationMs, concurrency, body.controlPoints);
  return { requests, stats, durationMs, concurrency, dataset, datasetDistribution, profile };
}

async function measurePerformance(context, plan) {
  const { state, store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache } = context;
  const { durationMs, dataset, datasetDistribution, requests, stats, profile } = plan;
  const startedAt = Date.now();
  const stopAt = startedAt + durationMs;
  const workers = new Set();
  const virtualUserTimeline = [];
  const systemMetrics = [];
  let previousSystemSnapshot = readPerformanceSnapshot();
  let previousSystemMetricAt = 0;
  let nextSystemMetricAt = 250;
  let nextTimelineSample = 0;
  let nextDataFileExecution = 0;
  const startWorker = (slot) => {
    const iterationData = selectPerformanceDataRow({ contents: dataset, distributionType: datasetDistribution }, slot, nextDataFileExecution++) || {};
    const worker = { retire: false, promise: null, slot };
    workers.add(worker);
    worker.promise = (async () => {
      const run = { locals: {} };
      while (!worker.retire && Date.now() < stopAt) {
        let skipped = 0;
        for (const [index, request] of requests.entries()) {
          if (worker.retire || Date.now() >= stopAt) break;
          try {
            const timeout = Math.min(Number(request.timeout) || 30000, Math.max(1000, durationMs + 1000));
            const { result } = await sendLocalRequest({ ...request, iterationData, timeout }, state,
              { store, workspaceId, oauthManager, oauthRefreshes, oauthClientCredentialsCache, run });
            stats.add(index, result);
            if (result.skipped) skipped++;
          } catch (error) {
            stats.add(index, null, error);
            // Immediate validation errors must not starve the load scheduler.
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        if (skipped === requests.length) break;
      }
    })().finally(() => workers.delete(worker));
  };
  const setTargetUsers = (target) => {
    const active = [...workers].filter((worker) => !worker.retire);
    if (active.length > target) {
      for (const worker of active.slice(target)) worker.retire = true;
    } else {
      const occupiedSlots = new Set([...workers].map((worker) => worker.slot));
      for (let i = active.length; i < target; i++) {
        let slot = 0;
        while (occupiedSlots.has(slot)) slot++;
        occupiedSlots.add(slot);
        startWorker(slot);
      }
    }
  };
  while (Date.now() < stopAt) {
    const nowMs = Date.now();
    const elapsedMs = nowMs - startedAt;
    const targetUsers = getTargetVUCount(elapsedMs, durationMs, profile.transitions);
    setTargetUsers(targetUsers);
    if (elapsedMs >= nextTimelineSample) {
      virtualUserTimeline.push({ elapsedMs: Math.min(elapsedMs, durationMs), targetVirtualUsers: targetUsers, activeVirtualUsers: workers.size });
      nextTimelineSample = (Math.floor(elapsedMs / 250) + 1) * 250;
    }
    if (elapsedMs >= nextSystemMetricAt) {
      const currentSystemSnapshot = readPerformanceSnapshot();
      systemMetrics.push(calculatePerformanceMetricSample(previousSystemSnapshot, currentSystemSnapshot, elapsedMs - previousSystemMetricAt));
      previousSystemSnapshot = currentSystemSnapshot;
      previousSystemMetricAt = elapsedMs;
      nextSystemMetricAt = (Math.floor(elapsedMs / 250) + 1) * 250;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, stopAt - Date.now()))));
  }
  setTargetUsers(0);
  await Promise.all([...workers].map((worker) => worker.promise));
  const actualDurationMs = Date.now() - startedAt;
  const finalSystemSnapshot = readPerformanceSnapshot();
  systemMetrics.push(calculatePerformanceMetricSample(previousSystemSnapshot, finalSystemSnapshot, actualDurationMs - previousSystemMetricAt));
  return { virtualUserTimeline, actualDurationMs, systemMetrics };
}

function performanceReport(plan, measurementsByUser, body, collection, input) {
  const { stats, durationMs, concurrency, profile, dataset, datasetDistribution } = plan;
  const { virtualUserTimeline, actualDurationMs, systemMetrics } = measurementsByUser;
  const measurements = stats.report();
  const { total } = measurements;
  virtualUserTimeline.push({ elapsedMs: durationMs, targetVirtualUsers: 0, activeVirtualUsers: 0 });
  const report = {
    id: id(), createdAt: now(), requestName: body.requestIds ? reportLabel(collection.name, 'Collection') : reportLabel(input.name, 'Request'),
    method: body.requestIds ? 'Collection' : String(input.method || 'GET').slice(0, 20),
    durationMs, actualDurationMs, concurrency, maxVirtualUsers: profile.maxUsers, profileType: profile.type,
    datasetRows: dataset.length, datasetDistribution,
    controlPoints: profile.controlPoints.map((point) => ({ id: point.id, timeMs: point.time.millis, virtualUsers: point.load.count })),
    virtualUserTimeline, ...measurements,
    requestsPerSecond: Number((total / (durationMs / 1000)).toFixed(2)),
    actualRequestsPerSecond: Number((total / Math.max(1, actualDurationMs / 1000)).toFixed(2)),
    systemMetrics,
    systemMetricsSummary: summarizePerformanceMetrics(systemMetrics)
  };
  return report;
}

async function handlePerformanceHistory({ req, route, state, workspaceId, res, store }) {
  if (req.method === 'POST' && route === '/performance/runs/compare') {
    return await compareReports(req, state, workspaceId, res);
  }
  if (req.method === 'GET' && route === '/performance/runs') {
    const runs = (state.performanceRuns || []).filter((item) => item.workspaceId === workspaceId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return sendJson(res, 200, { runs });
  }
  if (req.method === 'DELETE' && route.startsWith('/performance/runs/')) {
    const runId = route.slice('/performance/runs/'.length);
    const index = (state.performanceRuns || []).findIndex((item) => item.id === runId && item.workspaceId === workspaceId);
    if (index < 0) return sendJson(res, 404, { error: 'Performance run not found.' });
    state.performanceRuns.splice(index, 1);
    await store.save();
    return sendJson(res, 200, { ok: true });
  }
}

async function handlePerformance(context) {
  const { req, res, route, store, state, workspaceId } = context;
  if (req.method !== 'POST' || route !== '/performance') return handlePerformanceHistory(context);
  const body = await readJson(req);
  const input = body.request || {};
  if (input.environmentId && !state.environments.some((item) => item.id === input.environmentId && !item.builtIn && item.workspaceId === workspaceId)) {
    return sendJson(res, 404, { error: 'Environment not found' });
  }
  const collection = input.collectionId && store.collection(input.collectionId, workspaceId);
  if (input.collectionId && !collection) return sendJson(res, 404, { error: 'Collection not found' });
  let plan;
  try { plan = performancePlan(body, input, collection); }
  catch (error) { return sendJson(res, 400, { error: error.message }); }
  const metrics = await measurePerformance(context, plan);
  const report = performanceReport(plan, metrics, body, collection, input);
  await store.mutate((data) => appendPerformanceRun(data, {
    id: report.id, workspaceId, createdAt: report.createdAt,
    requestName: report.requestName, method: report.method, report: structuredClone(report)
  }));
  return sendJson(res, 200, report);
}

function appendPerformanceRun(state, run, maxPerWorkspace = 50) {
  state.performanceRuns ||= [];
  state.performanceRuns.push(run);
  const ordered = state.performanceRuns.filter((item) => item.workspaceId === run.workspaceId)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const expiredIds = new Set(ordered.slice(0, Math.max(0, ordered.length - maxPerWorkspace)).map((item) => item.id));
  if (expiredIds.size) state.performanceRuns = state.performanceRuns.filter((item) => !expiredIds.has(item.id));
}

module.exports = { appendPerformanceRun, handlePerformance, handleRun, handleRunnerHistory };
