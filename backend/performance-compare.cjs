const MAX_COMPARISON_RUNS = 5;
const MAX_TIMELINE_POINTS = 1200;

const METRICS = [
  ['total', 'Total requests', ''],
  ['completed', 'Completed', ''],
  ['failed', 'Failed', ''],
  ['requestsPerSecond', 'Nominal throughput', 'req/s'],
  ['actualRequestsPerSecond', 'Actual throughput', 'req/s'],
  ['averageMs', 'Average latency', 'ms'],
  ['p50Ms', 'p50 latency', 'ms'],
  ['p95Ms', 'p95 latency', 'ms'],
  ['p99Ms', 'p99 latency', 'ms'],
  ['averageSystemCpuPercent', 'Average system CPU', '%'],
  ['peakSystemCpuPercent', 'Peak system CPU', '%'],
  ['averageProcessCpuPercent', 'Average app CPU', '%'],
  ['peakProcessCpuPercent', 'Peak app CPU', '%'],
  ['peakSystemMemoryUsedPercent', 'Peak system memory', '%'],
  ['peakProcessRssBytes', 'Peak app RSS', 'MiB']
];

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function boundedSeries(value, durationMs, { interval = false } = {}) {
  if (!Array.isArray(value)) return [];
  const points = value.slice(0, MAX_TIMELINE_POINTS);
  let elapsedMs = 0;
  return points.map((point, index) => {
    if (interval) elapsedMs += Math.max(0, Number.isFinite(point?.elapsedMs) ? point.elapsedMs : 0);
    else elapsedMs = Number.isFinite(point?.elapsedMs) ? point.elapsedMs : index;
    return {
      elapsedMs: Math.min(durationMs, Math.max(0, elapsedMs)),
      ...(interval ? {} : {
        targetVirtualUsers: finiteOrNull(point?.targetVirtualUsers),
        activeVirtualUsers: finiteOrNull(point?.activeVirtualUsers)
      }),
      ...(interval ? {
        systemCpuPercent: finiteOrNull(point?.systemCpuPercent),
        processCpuPercent: finiteOrNull(point?.processCpuPercent),
        systemMemoryUsedPercent: finiteOrNull(point?.systemMemoryUsedPercent),
        processRssBytes: finiteOrNull(point?.processRssBytes)
      } : {})
    };
  });
}

function buildPerformanceComparison(runs) {
  if (!Array.isArray(runs) || runs.length < 2) throw new Error('Choose at least two performance runs to compare.');
  if (runs.length > MAX_COMPARISON_RUNS) throw new Error(`Compare at most ${MAX_COMPARISON_RUNS} performance runs at a time.`);
  const ids = runs.map((run) => run?.id);
  if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
    throw new Error('Performance run IDs must be unique.');
  }

  return {
    metricDefinitions: METRICS.map(([key, label, unit]) => ({ key, label, unit })),
    runs: runs.map((run) => {
      const report = run.report || {};
      const durationMs = Math.max(0, Number.isFinite(report.durationMs) ? report.durationMs : 0);
      const summary = report.systemMetricsSummary || {};
      const metrics = Object.fromEntries(METRICS.map(([key]) => {
        const value = key === 'averageSystemCpuPercent' || key === 'peakSystemCpuPercent'
          || key === 'averageProcessCpuPercent' || key === 'peakProcessCpuPercent'
          || key === 'peakSystemMemoryUsedPercent' || key === 'peakProcessRssBytes'
          ? summary[key] : report[key];
        return [key, finiteOrNull(value)];
      }));
      if (metrics.peakProcessRssBytes !== null) metrics.peakProcessRssBytes /= 1024 * 1024;
      const createdAt = typeof run.createdAt === 'string' ? run.createdAt : '';
      return {
        id: run.id,
        createdAt,
        label: `${String(run.method || 'GET').slice(0, 20)} · ${String(run.requestName || report.requestName || 'Request').slice(0, 160)} · ${String(report.profileType || 'unknown').slice(0, 32)} · ${createdAt || run.id}`,
        profileType: String(report.profileType || 'unknown').slice(0, 32),
        durationMs,
        metrics,
        virtualUsers: boundedSeries(report.virtualUserTimeline, durationMs),
        systemMetrics: boundedSeries(report.systemMetrics, durationMs, { interval: true })
      };
    })
  };
}

module.exports = { buildPerformanceComparison, MAX_COMPARISON_RUNS, MAX_TIMELINE_POINTS };
