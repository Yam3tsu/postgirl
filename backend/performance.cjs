const REQUIRED_POINTS = Object.freeze({
  fixed: ['initial', 'final'],
  'ramp-up': ['initial', 'rampLeadStart', 'rampLeadEnd', 'final'],
  spike: ['initial', 'spikeStart', 'spikePeak', 'spikeEnd', 'final'],
  peak: ['initial', 'rampLeadStart', 'rampLeadEnd', 'rampDownStart', 'rampDownEnd', 'final']
});
const DATASET_DISTRIBUTIONS = new Set(['ordered', 'random', 'sequential', 'round-robin']);

function validatePerformanceDataset(input, requestedDistribution) {
  const rows = input ?? [];
  if (!Array.isArray(rows) || rows.length > 100 || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row)
    || Object.values(row).some((value) => value !== null && typeof value === 'object'))) {
    throw new Error('Performance data must contain up to 100 flat JSON rows.');
  }
  if (Buffer.byteLength(JSON.stringify(rows)) > 10 * 1024 * 1024) throw new Error('Performance data is limited to 10 MiB.');
  const distributionType = requestedDistribution || 'ordered';
  if (!DATASET_DISTRIBUTIONS.has(distributionType)) throw new Error('Performance data distribution must be ordered, random, sequential, or round-robin.');
  return { rows: structuredClone(rows), distributionType };
}

function buildLoadProfile(type, durationMs, maxUsers, customPoints) {
  if (!Object.hasOwn(REQUIRED_POINTS, type)) throw new Error(`Invalid profile type: ${type}`);
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 30000) throw new Error('Profile duration must be between 1000 and 30000 milliseconds.');
  if (!Number.isInteger(maxUsers) || maxUsers < 1 || maxUsers > 100) throw new Error('Profile virtual users must be between 1 and 100.');
  if (customPoints !== undefined && !Array.isArray(customPoints)) throw new Error('Profile control points must be an array.');
  if (customPoints && customPoints.length > REQUIRED_POINTS[type].length) throw new Error('Profile contains too many control points.');
  const point = (id, portion, count) => ({ id, time: { millis: Math.round(durationMs * portion) }, load: { count } });
  const low = Math.min(1, maxUsers);
  let controlPoints;
  if (Array.isArray(customPoints)) {
    controlPoints = customPoints.map((item) => ({ id: item?.id, time: { millis: item?.timeMs }, load: { count: item?.virtualUsers } }));
    if (controlPoints.some((item) => item.load.count > maxUsers)) throw new Error('Control point virtual users cannot exceed the configured maximum.');
  } else if (type === 'fixed') controlPoints = [point('initial', 0, maxUsers), point('final', 1, maxUsers)];
  else if (type === 'ramp-up') controlPoints = [point('initial', 0, 0), point('rampLeadStart', 0.1, low), point('rampLeadEnd', 0.9, maxUsers), point('final', 1, maxUsers)];
  else if (type === 'spike') controlPoints = [point('initial', 0, low), point('spikeStart', 0.25, low), point('spikePeak', 0.3, maxUsers), point('spikeEnd', 0.4, low), point('final', 1, low)];
  else controlPoints = [point('initial', 0, low), point('rampLeadStart', 0.15, low), point('rampLeadEnd', 0.4, maxUsers), point('rampDownStart', 0.6, maxUsers), point('rampDownEnd', 0.9, low), point('final', 1, low)];
  const profile = { type, options: { totalDuration: { millis: durationMs } }, controlPoints };
  const evaluated = evaluateLoadProfile(profile);
  if (!evaluated.isValid) throw new Error(evaluated.errors.join(' '));
  return { type, durationMs, maxUsers, options: { totalDuration: { millis: durationMs } }, controlPoints, transitions: evaluated.transitions };
}

function checkControlPoints(profile, errors, durationMs) {
  const ids = new Set();
  for (const point of profile.controlPoints) {
    if (!point || typeof point.id !== 'string' || ids.has(point.id)) errors.push('Control point IDs must be unique strings');
    else ids.add(point.id);
    const time = point?.time?.millis;
    const count = point?.load?.count;
    if (!Number.isFinite(time) || time < 0 || time > durationMs) errors.push('Control point times must be within the profile duration');
    if (!Number.isInteger(count) || count < 0 || count > 100) errors.push('Control point virtual users must be an integer from 0 to 100');
  }
  const missing = REQUIRED_POINTS[profile.type].filter((id) => !ids.has(id));
  if (missing.length) errors.push(`${profile.type} profile is missing control point(s): ${missing.join(', ')}`);
}

function evaluateLoadProfile(profile) {
  const errors = [];
  if (!profile || !Object.hasOwn(REQUIRED_POINTS, profile.type)) return { isValid: false, errors: [`Invalid profile type - ${profile?.type}`] };
  const durationMs = profile.options?.totalDuration?.millis;
  if (!Number.isFinite(durationMs) || durationMs <= 0) errors.push('Total duration is required');
  if (!Array.isArray(profile.controlPoints)) errors.push('Control points are required');
  if (errors.length) return { isValid: false, errors };
  checkControlPoints(profile, errors, durationMs);
  if (errors.length) return { isValid: false, errors };
  const transitions = profile.controlPoints
    .map((point) => ({ time: point.time.millis, value: point.load.count }))
    .sort((a, b) => a.time - b.time);
  for (let i = 1; i < transitions.length; i++) {
    if (transitions[i].time <= transitions[i - 1].time) errors.push('Control point times must be strictly increasing');
  }
  if (transitions[0].time !== 0 || transitions.at(-1).time !== durationMs) errors.push('The profile must start at zero and end at the total duration');
  return errors.length ? { isValid: false, errors } : { isValid: true, errors: [], transitions };
}

function getTargetVUCount(elapsedMs, durationMs, transitions) {
  if (!Array.isArray(transitions) || transitions.length === 0) return 0;
  if (elapsedMs >= durationMs) return transitions.at(-1).value;
  if (elapsedMs <= transitions[0].time) return transitions[0].value;
  for (let i = 1; i < transitions.length; i++) {
    const current = transitions[i];
    const previous = transitions[i - 1];
    if (elapsedMs <= current.time) {
      return Math.round(previous.value + ((elapsedMs - previous.time) / (current.time - previous.time)) * (current.value - previous.value));
    }
  }
  return transitions.at(-1).value;
}

function selectPerformanceDataRow(dataFileConfig, partitionIndex, executionIndex, random = Math.random) {
  const contents = dataFileConfig?.contents;
  if (!Array.isArray(contents) || contents.length === 0) return null;
  const distributionType = dataFileConfig.distributionType || 'ordered';
  let index = partitionIndex;
  if (distributionType === 'random') index = Math.floor(random() * contents.length);
  else if (distributionType === 'sequential') index = partitionIndex % contents.length;
  else if (distributionType === 'round-robin') index = Number.isInteger(executionIndex) ? executionIndex % contents.length : partitionIndex % contents.length;
  return Number.isInteger(index) && index >= 0 ? contents[index] ?? null : null;
}

function summarizeLatencies(samples) {
  if (!samples.length) return { minMs: 0, maxMs: 0, averageMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (ratio) => sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
  return {
    minMs: sorted[0], maxMs: sorted.at(-1),
    averageMs: Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50Ms: percentile(0.5), p90Ms: percentile(0.9), p95Ms: percentile(0.95), p99Ms: percentile(0.99)
  };
}

module.exports = { buildLoadProfile, evaluateLoadProfile, getTargetVUCount, selectPerformanceDataRow, summarizeLatencies, validatePerformanceDataset };
