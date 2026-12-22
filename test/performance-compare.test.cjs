const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPerformanceComparison } = require('../backend/performance-compare.cjs');

function savedRun(id, report = {}) {
  return {
    id, workspaceId: 'workspace-local', createdAt: '2026-11-22T10:00:00.000Z',
    method: 'GET', requestName: `Run ${id}`, report: {
      durationMs: 1000, total: 12, completed: 11, failed: 1, requestsPerSecond: 12,
      actualRequestsPerSecond: 10, averageMs: 24, p50Ms: 19, p95Ms: 45, p99Ms: 49,
      profileType: 'ramp-up', systemMetricsSummary: {
        averageSystemCpuPercent: 10, peakSystemCpuPercent: 20,
        averageProcessCpuPercent: 3, peakProcessCpuPercent: 8,
        peakSystemMemoryUsedPercent: 62, peakProcessRssBytes: 5 * 1024 * 1024
      },
      virtualUserTimeline: [
        { elapsedMs: 0, targetVirtualUsers: 0, activeVirtualUsers: 0 },
        { elapsedMs: 500, targetVirtualUsers: 2, activeVirtualUsers: 2 },
        { elapsedMs: 1100, targetVirtualUsers: 0, activeVirtualUsers: 0 }
      ],
      systemMetrics: [
        { elapsedMs: 250, systemCpuPercent: 11, processCpuPercent: 4, systemMemoryUsedPercent: 60, processRssBytes: 4 * 1024 * 1024 },
        { elapsedMs: 250, systemCpuPercent: 21, processCpuPercent: 8, systemMemoryUsedPercent: 62, processRssBytes: 5 * 1024 * 1024 }
      ],
      url: 'https://private.example.test', dataset: [{ token: 'do-not-return' }], ...report
    }
  };
}

test('builds a bounded comparison summary and normalized time series without request data', () => {
  const comparison = buildPerformanceComparison([savedRun('first'), savedRun('second', { p95Ms: 65 })]);
  assert.equal(comparison.runs.length, 2);
  assert.equal(comparison.metricDefinitions.find((metric) => metric.key === 'p95Ms').label, 'p95 latency');
  assert.equal(comparison.runs[0].metrics.p95Ms, 45);
  assert.equal(comparison.runs[1].metrics.p95Ms, 65);
  assert.equal(comparison.runs[0].metrics.peakProcessRssBytes, 5);
  assert.deepEqual(comparison.runs[0].virtualUsers.map((point) => point.elapsedMs), [0, 500, 1000]);
  assert.deepEqual(comparison.runs[0].systemMetrics.map((point) => point.elapsedMs), [250, 500]);
  assert.equal(comparison.runs[0].systemMetrics[1].systemCpuPercent, 21);
  assert.equal(JSON.stringify(comparison).includes('private.example.test'), false);
  assert.equal(JSON.stringify(comparison).includes('do-not-return'), false);
});

test('comparison tolerates missing metrics and rejects invalid selections', () => {
  const comparison = buildPerformanceComparison([savedRun('one', { systemMetricsSummary: {} }), savedRun('two', { p95Ms: Number.NaN })]);
  assert.equal(comparison.runs[0].metrics.peakSystemCpuPercent, null);
  assert.equal(comparison.runs[1].metrics.p95Ms, null);
  assert.throws(() => buildPerformanceComparison([]), /at least two/);
  assert.throws(() => buildPerformanceComparison([savedRun('one')]), /at least two/);
  assert.throws(() => buildPerformanceComparison(Array.from({ length: 6 }, (_, index) => savedRun(`run-${index}`))), /at most 5/);
  assert.throws(() => buildPerformanceComparison([savedRun('same'), savedRun('same')]), /unique/);
  assert.throws(() => buildPerformanceComparison([savedRun(''), savedRun('two')]), /unique/);
});

test('limits chart sample size when supplied a malformed oversized report', () => {
  const points = Array.from({ length: 1300 }, (_, index) => ({ elapsedMs: index, targetVirtualUsers: index, activeVirtualUsers: index }));
  const comparison = buildPerformanceComparison([savedRun('one', { virtualUserTimeline: points }), savedRun('two')]);
  assert.equal(comparison.runs[0].virtualUsers.length, 1200);
  assert.equal(comparison.runs[0].virtualUsers.at(-1).elapsedMs, 1000);
});
