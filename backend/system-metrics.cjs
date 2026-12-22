const os = require('node:os');

function readPerformanceSnapshot(readers = {}) {
  const system = readers.system || os;
  const processRef = readers.processRef || process;
  const cpuEntries = system.cpus();
  const cpus = Array.isArray(cpuEntries) ? cpuEntries.map((cpu) => ({ ...(cpu?.times || {}) })) : [];
  return {
    cpuCount: Math.max(1, cpus.length),
    cpus,
    totalMemoryBytes: system.totalmem(),
    freeMemoryBytes: system.freemem(),
    processCpu: processRef.cpuUsage(),
    processMemory: processRef.memoryUsage()
  };
}

function cpuTotals(cpus) {
  return (Array.isArray(cpus) ? cpus : []).reduce((total, cpu) => {
    for (const key of ['user', 'nice', 'sys', 'idle', 'irq']) total[key] += Number.isFinite(cpu?.[key]) ? cpu[key] : 0;
    return total;
  }, { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 });
}

function boundedPercent(value, total) {
  if (!(total > 0) || !Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value / total * 100)) * 100) / 100;
}

function systemCpuDeltas(previous, current) {
  const before = cpuTotals(previous?.cpus);
  const after = cpuTotals(current?.cpus);
  const previousTotal = Object.values(before).reduce((sum, value) => sum + value, 0);
  const currentTotal = Object.values(after).reduce((sum, value) => sum + value, 0);
  const totalDelta = Math.max(0, currentTotal - previousTotal);
  const idleDelta = Math.max(0, after.idle - before.idle);
  const busyDelta = Math.min(totalDelta, Math.max(0, totalDelta - idleDelta));
  return { busyDelta, totalDelta };
}

function processCpuDeltas(current, previous, elapsedMs) {
  const processCpuDelta = Math.max(0,
    Number(current?.processCpu?.user || 0) + Number(current?.processCpu?.system || 0)
      - Number(previous?.processCpu?.user || 0) - Number(previous?.processCpu?.system || 0));
  const wallMicros = Math.max(0, Number(elapsedMs) || 0) * 1000;
  const cpuCount = Math.max(1, Number(current?.cpuCount) || 1);
  return { processCpuDelta, wallMicros, cpuCount };
}

function calculatePerformanceMetricSample(previous, current, elapsedMs) {
  const { busyDelta, totalDelta } = systemCpuDeltas(previous, current);
  const { processCpuDelta, wallMicros, cpuCount } = processCpuDeltas(current, previous, elapsedMs);
  const totalMemoryBytes = Math.max(0, Number(current?.totalMemoryBytes) || 0);
  const freeMemoryBytes = Math.min(totalMemoryBytes, Math.max(0, Number(current?.freeMemoryBytes) || 0));
  const processMemory = current?.processMemory || {};
  const systemMemoryUsedBytes = totalMemoryBytes - freeMemoryBytes;

  return {
    elapsedMs: Math.max(0, Number(elapsedMs) || 0),
    systemCpuPercent: boundedPercent(busyDelta, totalDelta),
    processCpuPercent: boundedPercent(processCpuDelta, wallMicros * cpuCount),
    systemMemoryUsedBytes,
    systemMemoryTotalBytes: totalMemoryBytes,
    systemMemoryUsedPercent: boundedPercent(systemMemoryUsedBytes, totalMemoryBytes),
    processRssBytes: Math.max(0, Number(processMemory.rss) || 0),
    processHeapUsedBytes: Math.max(0, Number(processMemory.heapUsed) || 0)
  };
}

function summarizePerformanceMetrics(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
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
  }
  const average = (key) => Math.round(samples.reduce((sum, sample) => sum + sample[key], 0) / samples.length * 100) / 100;
  const peak = (key) => Math.max(...samples.map((sample) => sample[key]));
  return {
    sampleCount: samples.length,
    averageSystemCpuPercent: average('systemCpuPercent'),
    peakSystemCpuPercent: peak('systemCpuPercent'),
    averageProcessCpuPercent: average('processCpuPercent'),
    peakProcessCpuPercent: peak('processCpuPercent'),
    averageSystemMemoryUsedPercent: average('systemMemoryUsedPercent'),
    peakSystemMemoryUsedPercent: peak('systemMemoryUsedPercent'),
    peakProcessRssBytes: peak('processRssBytes'),
    peakProcessHeapUsedBytes: peak('processHeapUsedBytes'),
    systemMemoryTotalBytes: samples.at(-1).systemMemoryTotalBytes
  };
}

module.exports = { readPerformanceSnapshot, calculatePerformanceMetricSample, summarizePerformanceMetrics };
