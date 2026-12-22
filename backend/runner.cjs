const { randomUUID } = require('node:crypto');

const TERMINAL = new Set(['completed', 'stopped', 'failed']);

class RunnerJobManager {
  constructor({ retentionMs = 10 * 60 * 1000, clock = Date.now } = {}) {
    this.retentionMs = retentionMs;
    this.clock = clock;
    this.jobs = new Map();
    this.closed = false;
  }

  start({ totalRequests, metadata = {}, execute, onFinish }) {
    if (this.closed) throw new Error('Runner is shutting down.');
    if (!Number.isInteger(totalRequests) || totalRequests < 0) throw new Error('Runner request count must be a non-negative integer.');
    if (typeof execute !== 'function') throw new Error('Runner job requires an execution function.');
    this.prune();
    const job = {
      id: randomUUID(), status: 'running', createdAt: this.clock(), updatedAt: this.clock(),
      totalRequests, completedRequests: 0, results: [], metadata: structuredClone(metadata),
      stopRequested: false, abortController: new AbortController(), waiters: new Set(), promise: null, report: null, error: null
    };
    this.jobs.set(job.id, job);
    const control = {
      checkpoint: () => this.checkpoint(job),
      wait: (milliseconds) => this.wait(job, milliseconds),
      record: (result) => this.record(job, result),
      signal: job.abortController.signal,
      get completedRequests() { return job.completedRequests; },
      get stopping() { return job.stopRequested; }
    };
    job.promise = Promise.resolve().then(async () => {
      let status;
      try {
        job.report = await execute(control) || null;
        status = job.stopRequested || job.report?.stopReason ? 'stopped' : 'completed';
      } catch (error) {
        job.error = error?.message || String(error);
        status = 'failed';
      }
      if (onFinish) {
        job.status = 'saving';
        await onFinish({ ...this.snapshot(job), status });
      }
      job.status = status;
    }).catch((error) => {
      job.error = error?.message || String(error);
      job.status = 'failed';
    }).finally(() => {
      job.updatedAt = this.clock();
      this.wake(job);
    });
    return this.snapshot(job);
  }

  get(runId) {
    this.prune();
    const job = this.jobs.get(runId);
    return job ? this.snapshot(job) : null;
  }

  hasActiveJobs() {
    this.prune();
    return [...this.jobs.values()].some((job) => !TERMINAL.has(job.status));
  }

  async waitFor(runId) {
    this.prune();
    const job = this.jobs.get(runId);
    if (!job) return null;
    await job.promise;
    return this.snapshot(job);
  }

  pause(runId) {
    const job = this.jobs.get(runId);
    if (!job || job.status !== 'running') return null;
    job.status = 'paused'; job.updatedAt = this.clock();
    return this.snapshot(job);
  }

  resume(runId) {
    const job = this.jobs.get(runId);
    if (!job || job.status !== 'paused') return null;
    job.status = 'running'; job.updatedAt = this.clock(); this.wake(job);
    return this.snapshot(job);
  }

  stop(runId) {
    const job = this.jobs.get(runId);
    if (!job || TERMINAL.has(job.status) || ['stopping', 'saving'].includes(job.status)) return null;
    job.stopRequested = true; job.status = 'stopping'; job.updatedAt = this.clock();
    job.abortController.abort(new DOMException('Runner stopped', 'AbortError'));
    this.wake(job);
    return this.snapshot(job);
  }

  snapshot(job) {
    return {
      runId: job.id, status: job.status, createdAt: job.createdAt, updatedAt: job.updatedAt,
      totalRequests: job.totalRequests, completedRequests: job.completedRequests,
      results: structuredClone(job.results), ...structuredClone(job.metadata),
      ...(job.report ? { report: structuredClone(job.report) } : {}),
      ...(job.error ? { error: job.error } : {})
    };
  }

  record(job, result) {
    if (TERMINAL.has(job.status)) return false;
    job.results.push(structuredClone(result));
    job.completedRequests = job.results.length;
    job.updatedAt = this.clock();
    return true;
  }

  async checkpoint(job) {
    while (job.status === 'paused' && !job.stopRequested) {
      await new Promise((resolve) => job.waiters.add(resolve));
    }
    return !job.stopRequested && !TERMINAL.has(job.status);
  }

  async wait(job, milliseconds) {
    const duration = Number(milliseconds);
    if (!Number.isFinite(duration) || duration <= 0) return this.checkpoint(job);
    const until = this.clock() + duration;
    while (this.clock() < until) {
      if (!await this.checkpoint(job)) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(25, until - this.clock()))));
    }
    return this.checkpoint(job);
  }

  wake(job) {
    for (const resolve of job.waiters) resolve();
    job.waiters.clear();
  }

  prune() {
    const cutoff = this.clock() - this.retentionMs;
    for (const [id, job] of this.jobs) {
      if (TERMINAL.has(job.status) && job.updatedAt < cutoff) this.jobs.delete(id);
    }
  }

  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) this.stop(job.id);
    await Promise.allSettled([...this.jobs.values()].map((job) => job.promise));
  }
}

module.exports = { RunnerJobManager };
