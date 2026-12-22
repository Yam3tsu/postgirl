// Lookup includes source IDs because imports assign fresh local identifiers.
// Only selected items participate, even when a script targets another item.
function requestLookup(requests) {
  const local = new Map(), source = new Map(), names = new Map();
  requests.forEach((request, index) => {
    local.set(request.id, index);
    if (request.importSource?.id) source.set(request.importSource.id, index);
    if (request.name) names.set(request.name, index);
  });
  return (key) => local.get(key) ?? source.get(key) ?? names.get(key);
}

function recordExecution({ row, result, execution, lookup, next, requests, index, jumps, stopReason }) {
  row.tests = result.tests;
  if (result.skipped) row.skipped = true;
  else { row.code = result.code; row.responseTime = result.responseTime; }
  if (Object.hasOwn(execution, 'nextRequest')) {
    const target = execution.nextRequest;
    const destination = target === null ? undefined : lookup(target);
    if (target !== null && destination === undefined) row.warning = 'Next request is outside the selection or missing. Ending this iteration.';
    next = destination ?? requests.length;
    row.nextRequestId = requests[next]?.id ?? null;
    if (next <= index && ++jumps > 100) {
      row.error = 'Runner stopped after 100 backward or repeated jumps.';
      stopReason = 'jump-limit';
    }
  }
  return { next, jumps, stopReason };
}

async function executeSequence({ requests, iterations, delayMs, stopOnFailure, control, send }) {
  const lookup = requestLookup(requests);
  const locals = {};
  let iterationsCompleted = 0;
  let stopReason;
  let jumps = 0;
  for (let iteration = 0; iteration < iterations.length; iteration++) {
    let index = 0;
    while (index < requests.length) {
      if (!await control.checkpoint()) break;
      if (control.completedRequests && delayMs && !await control.wait(delayMs)) break;
      const request = requests[index];
      const row = { id: request.id, name: request.name, iteration: iteration + 1, tests: [] };
      let next = index + 1;
      try {
        const { result, execution } = await send(request, { iteration, iterationCount: iterations.length, locals });
        ({ next, jumps, stopReason } = recordExecution({ row, result, execution, lookup, next, requests, index, jumps, stopReason }));
      } catch (error) {
        row.error = error?.message || String(error);
      }
      control.record(row);
      if (control.stopping) break;
      if (stopOnFailure && (row.error || row.tests.some((test) => !test.skipped && !test.passed))) stopReason ||= 'failure';
      if (stopReason) break;
      index = next;
    }
    if (control.stopping || stopReason) break;
    iterationsCompleted++;
  }
  return { iterationsCompleted, ...(stopReason ? { stopReason } : {}) };
}

function summarizeRun(job) {
  // Script messages and test names can contain arbitrary input. Only persist
  // counters and identifiers, never request bodies, assertion text or datasets.
  const tests = { passed: 0, failed: 0, skipped: 0 };
  const statuses = {};
  let skipped = 0, errors = 0, durationMs = 0;
  for (const row of job.results) {
    for (const test of row.tests) tests[test.skipped ? 'skipped' : test.passed ? 'passed' : 'failed']++;
    if (row.error) errors++;
    if (row.skipped) skipped++;
    if (row.code) statuses[row.code] = (statuses[row.code] || 0) + 1;
    durationMs += row.responseTime || 0;
  }
  return {
    id: job.runId, workspaceId: job.workspaceId, collectionId: job.collectionId,
    createdAt: new Date(job.createdAt).toISOString(), status: job.status,
    iterations: job.iterations, iterationsCompleted: job.report?.iterationsCompleted || 0,
    selectedRequests: job.selectedRequests, completedRequests: job.completedRequests,
    stopReason: job.report?.stopReason, tests, statuses, skipped, errors, durationMs
  };
}

function saveRunSummary(state, job) {
  if (!state.workspaces.some((workspace) => workspace.id === job.workspaceId)) return;
  let remaining = 49;
  state.runnerRuns = [summarizeRun(job), ...(state.runnerRuns || []).filter((run) => run.workspaceId !== job.workspaceId || remaining-- > 0)];
}

module.exports = { executeSequence, summarizeRun, saveRunSummary };
