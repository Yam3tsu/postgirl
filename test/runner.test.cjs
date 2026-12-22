const test = require('node:test');
const assert = require('node:assert/strict');
const { RunnerJobManager } = require('../backend/runner.cjs');

const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test('runner jobs report progress, clone snapshots, complete, and reject controls after completion', async () => {
  const manager = new RunnerJobManager();
  assert.equal(manager.hasActiveJobs(), false);
  let controlRef;
  const started = manager.start({
    totalRequests: 1, metadata: { collection: 'Local', selectedRequestIds: ['request-1'] },
    execute: async (control) => {
      controlRef = control;
      assert.equal(await control.checkpoint(), true);
      control.record({ id: 'request-1', code: 200 });
      return { iterationsCompleted: 1 };
    }
  });
  assert.equal(started.status, 'running');
  assert.equal(manager.hasActiveJobs(), true);
  assert.equal(started.totalRequests, 1);
  assert.equal(manager.get('missing'), null);
  assert.equal(await manager.waitFor('missing'), null);
  const completed = await manager.waitFor(started.runId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.completedRequests, 1);
  assert.deepEqual(completed.report, { iterationsCompleted: 1 });
  completed.results[0].code = 500;
  assert.equal(manager.get(started.runId).results[0].code, 200);
  assert.equal(controlRef.record({ id: 'late' }), false);
  assert.equal(manager.pause(started.runId), null);
  assert.equal(manager.resume(started.runId), null);
  assert.equal(manager.stop(started.runId), null);
  assert.equal(manager.hasActiveJobs(), false);
  await manager.close();
});

test('runner stop aborts the active request signal with an AbortError reason', async () => {
  const manager = new RunnerJobManager();
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let signal;
  const started = manager.start({ totalRequests: 1, execute: async (control) => {
    signal = control.signal;
    entered();
    await new Promise((resolve) => control.signal.addEventListener('abort', resolve, { once: true }));
  } });
  await enteredPromise;
  assert.equal(signal.aborted, false);
  assert.equal(manager.stop(started.runId).status, 'stopping');
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.name, 'AbortError');
  assert.equal(signal.reason.message, 'Runner stopped');
  assert.equal((await manager.waitFor(started.runId)).status, 'stopped');
  await manager.close();
});

test('runner pause waits at a checkpoint, resume continues, and stop releases a paused job', async () => {
  const manager = new RunnerJobManager();
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let firstResult;
  const firstResultPromise = new Promise((resolve) => { firstResult = resolve; });
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const started = manager.start({ totalRequests: 2, execute: async (control) => {
    entered();
    if (!await control.checkpoint()) return;
    control.record({ id: 'first' });
    firstResult();
    await secondGate;
    if (!await control.checkpoint()) return;
    control.record({ id: 'second' });
  } });
  await enteredPromise;
  await firstResultPromise;
  assert.equal(manager.pause(started.runId).status, 'paused');
  releaseSecond();
  await pause();
  assert.equal(manager.get(started.runId).completedRequests, 1);
  assert.equal(manager.resume(started.runId).status, 'running');
  const complete = await manager.waitFor(started.runId);
  assert.equal(complete.status, 'completed');
  assert.equal(complete.completedRequests, 2);

  let waiting;
  const waitingPromise = new Promise((resolve) => { waiting = resolve; });
  const held = manager.start({ totalRequests: 1, execute: async (control) => {
    manager.pause(held.runId);
    waiting();
    await control.checkpoint();
  } });
  await waitingPromise;
  await pause();
  assert.equal(manager.get(held.runId).status, 'paused');
  assert.equal(manager.stop(held.runId).status, 'stopping');
  assert.equal((await manager.waitFor(held.runId)).status, 'stopped');
  await manager.close();
});

test('runner wait observes pause and stop while delaying between requests', async () => {
  const manager = new RunnerJobManager();
  let waiting;
  const waitingPromise = new Promise((resolve) => { waiting = resolve; });
  let signalWait;
  const waitPromise = new Promise((resolve) => { signalWait = resolve; });
  const started = manager.start({ totalRequests: 2, execute: async (control) => {
    waiting();
    signalWait(await control.wait(5000));
    if (await control.checkpoint()) control.record({ id: 'next' });
  } });
  await waitingPromise;
  manager.pause(started.runId);
  await pause(40);
  assert.equal(manager.get(started.runId).status, 'paused');
  manager.resume(started.runId);
  await pause(40);
  manager.stop(started.runId);
  assert.equal(await waitPromise, false);
  assert.equal((await manager.waitFor(started.runId)).status, 'stopped');

  let waitingStop;
  const waitingStopPromise = new Promise((resolve) => { waitingStop = resolve; });
  let stoppedWait;
  const stoppedWaitPromise = new Promise((resolve) => { stoppedWait = resolve; });
  const stopJob = manager.start({ totalRequests: 1, execute: async (control) => {
    waitingStop();
    stoppedWait(await control.wait(5000));
  } });
  await waitingStopPromise;
  await pause();
  manager.stop(stopJob.runId);
  assert.equal(await stoppedWaitPromise, false);
  assert.equal((await manager.waitFor(stopJob.runId)).status, 'stopped');
  await manager.close();
});

test('runner manager validates input, records failures, prunes expired jobs, and stops on shutdown', async () => {
  let clock = 0;
  const manager = new RunnerJobManager({ retentionMs: 10, clock: () => clock });
  assert.throws(() => manager.start({ totalRequests: -1, execute() {} }), /non-negative integer/);
  assert.throws(() => manager.start({ totalRequests: 0 }), /execution function/);
  const failed = manager.start({ totalRequests: 0, execute: async () => { throw new Error('runner failed'); } });
  assert.equal((await manager.waitFor(failed.runId)).error, 'runner failed');
  clock = 11;
  const next = manager.start({ totalRequests: 0, execute: async () => 'done' });
  assert.equal(manager.get(failed.runId), null);
  assert.equal((await manager.waitFor(next.runId)).status, 'completed');
  clock = 22;
  assert.equal(manager.get(next.runId), null);

  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const ongoing = manager.start({ totalRequests: 1, execute: async (control) => {
    entered();
    await control.wait(5000);
  } });
  await enteredPromise;
  const closing = manager.close();
  assert.equal((await manager.waitFor(ongoing.runId)).status, 'stopped');
  await closing;
  assert.throws(() => manager.start({ totalRequests: 0, execute() {} }), /shutting down/);
});
