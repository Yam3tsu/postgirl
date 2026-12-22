const test = require('node:test');
const assert = require('node:assert/strict');
const { readPerformanceSnapshot, calculatePerformanceMetricSample, summarizePerformanceMetrics } = require('../backend/system-metrics.cjs');

test('performance snapshots read system and process measurements through injectable readers', () => {
  const snapshot = readPerformanceSnapshot({
    system: {
      cpus: () => [{ times: { user: 10, idle: 90 } }, { times: { user: 20, idle: 80 } }],
      totalmem: () => 4096,
      freemem: () => 1024
    },
    processRef: {
      cpuUsage: () => ({ user: 500, system: 200 }),
      memoryUsage: () => ({ rss: 2048, heapUsed: 1024 })
    }
  });
  const emptySnapshot = readPerformanceSnapshot({
    system: { cpus: () => null, totalmem: () => 0, freemem: () => 0 },
    processRef: { cpuUsage: () => ({ user: 0, system: 0 }), memoryUsage: () => ({ rss: 0, heapUsed: 0 }) }
  });
  assert.equal(emptySnapshot.cpuCount, 1);
  assert.deepEqual(emptySnapshot.cpus, []);
  assert.ok(readPerformanceSnapshot().cpuCount >= 1);
  assert.deepEqual(snapshot, {
    cpuCount: 2,
    cpus: [{ user: 10, idle: 90 }, { user: 20, idle: 80 }],
    totalMemoryBytes: 4096,
    freeMemoryBytes: 1024,
    processCpu: { user: 500, system: 200 },
    processMemory: { rss: 2048, heapUsed: 1024 }
  });
});

test('performance metric samples calculate bounded CPU and memory percentages', () => {
  const previous = {
    cpuCount: 2,
    cpus: [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }, { user: 200, nice: 0, sys: 0, idle: 800, irq: 0 }],
    processCpu: { user: 10_000, system: 5_000 }
  };
  const current = {
    cpuCount: 2,
    cpus: [{ user: 200, nice: 0, sys: 0, idle: 1000, irq: 0 }, { user: 250, nice: 0, sys: 0, idle: 850, irq: 0 }],
    processCpu: { user: 12_000, system: 6_000 },
    totalMemoryBytes: 1000,
    freeMemoryBytes: 250,
    processMemory: { rss: 1024, heapUsed: 512 }
  };
  assert.deepEqual(calculatePerformanceMetricSample(previous, current, 50), {
    elapsedMs: 50,
    systemCpuPercent: 50,
    processCpuPercent: 3,
    systemMemoryUsedBytes: 750,
    systemMemoryTotalBytes: 1000,
    systemMemoryUsedPercent: 75,
    processRssBytes: 1024,
    processHeapUsedBytes: 512
  });
});

test('performance metrics handle missing counters and clamp invalid memory/process values', () => {
  const previous = { cpuCount: 1, cpus: [{ user: 10, idle: 90 }], processCpu: { user: 10, system: 5 } };
  assert.deepEqual(calculatePerformanceMetricSample(previous, {
    cpuCount: 0,
    cpus: [{ user: 10, idle: 90 }],
    processCpu: { user: 10, system: 5 },
    totalMemoryBytes: 100,
    freeMemoryBytes: -1,
    processMemory: { rss: -1, heapUsed: Number.NaN }
  }, 0), {
    elapsedMs: 0,
    systemCpuPercent: 0,
    processCpuPercent: 0,
    systemMemoryUsedBytes: 100,
    systemMemoryTotalBytes: 100,
    systemMemoryUsedPercent: 100,
    processRssBytes: 0,
    processHeapUsedBytes: 0
  });
  const invalidCounters = calculatePerformanceMetricSample({}, {
    cpus: [{ user: Number.POSITIVE_INFINITY, idle: 0 }],
    processCpu: { user: Number.POSITIVE_INFINITY },
    totalMemoryBytes: 0,
    processMemory: null
  }, 100);
  assert.equal(invalidCounters.systemCpuPercent, 0);
  assert.equal(invalidCounters.processCpuPercent, 0);
  assert.equal(invalidCounters.systemMemoryUsedPercent, 0);
  assert.equal(invalidCounters.processRssBytes, 0);
});

test('performance summaries report averages and peaks and return an empty summary', () => {
  const emptySummary = {
    sampleCount: 0,
    averageSystemCpuPercent: 0,
    peakSystemCpuPercent: 0,
    averageProcessCpuPercent: 0,
    peakProcessCpuPercent: 0,
    averageSystemMemoryUsedPercent: 0,
    peakSystemMemoryUsedPercent: 0,
    peakProcessRssBytes: 0,
    peakProcessHeapUsedBytes: 0,
    systemMemoryTotalBytes: 0
  };
  assert.deepEqual(summarizePerformanceMetrics(null), emptySummary);
  assert.deepEqual(summarizePerformanceMetrics([]), emptySummary);
  const samples = [
    { systemCpuPercent: 10, processCpuPercent: 2, systemMemoryUsedPercent: 60, processRssBytes: 100, processHeapUsedBytes: 50, systemMemoryTotalBytes: 1000 },
    { systemCpuPercent: 30, processCpuPercent: 4, systemMemoryUsedPercent: 80, processRssBytes: 300, processHeapUsedBytes: 150, systemMemoryTotalBytes: 1000 }
  ];
  assert.deepEqual(summarizePerformanceMetrics(samples), {
    sampleCount: 2,
    averageSystemCpuPercent: 20,
    peakSystemCpuPercent: 30,
    averageProcessCpuPercent: 3,
    peakProcessCpuPercent: 4,
    averageSystemMemoryUsedPercent: 70,
    peakSystemMemoryUsedPercent: 80,
    peakProcessRssBytes: 300,
    peakProcessHeapUsedBytes: 150,
    systemMemoryTotalBytes: 1000
  });
});
