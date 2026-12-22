const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLoadProfile, evaluateLoadProfile, getTargetVUCount, selectPerformanceDataRow, summarizeLatencies, validatePerformanceDataset } = require('../backend/performance.cjs');

test('performance load profiles expose the four original shapes with bounded virtual users', () => {
  const expected = {
    fixed: ['initial', 'final'],
    'ramp-up': ['initial', 'rampLeadStart', 'rampLeadEnd', 'final'],
    spike: ['initial', 'spikeStart', 'spikePeak', 'spikeEnd', 'final'],
    peak: ['initial', 'rampLeadStart', 'rampLeadEnd', 'rampDownStart', 'rampDownEnd', 'final']
  };
  for (const [type, ids] of Object.entries(expected)) {
    const profile = buildLoadProfile(type, 10_000, 8);
    assert.deepEqual(profile.controlPoints.map((point) => point.id), ids);
    assert.equal(profile.transitions[0].time, 0);
    assert.equal(profile.transitions.at(-1).time, 10_000);
    assert.ok(profile.controlPoints.every((point) => point.load.count >= 0 && point.load.count <= 8));
    assert.equal(getTargetVUCount(0, profile.durationMs, profile.transitions), profile.transitions[0].value);
    assert.equal(getTargetVUCount(profile.durationMs, profile.durationMs, profile.transitions), profile.transitions.at(-1).value);
  }
  assert.deepEqual(buildLoadProfile('fixed', 1000, 1).transitions, [{ time: 0, value: 1 }, { time: 1000, value: 1 }]);
  assert.throws(() => buildLoadProfile('unknown', 1000, 1), /Invalid profile type/);
  assert.throws(() => buildLoadProfile('fixed', 999, 1), /duration/);
  assert.throws(() => buildLoadProfile('fixed', 1000, 101), /virtual users/);
  const custom = buildLoadProfile('ramp-up', 1000, 8, [
    { id: 'initial', timeMs: 0, virtualUsers: 0 }, { id: 'rampLeadStart', timeMs: 250, virtualUsers: 2 },
    { id: 'rampLeadEnd', timeMs: 750, virtualUsers: 6 }, { id: 'final', timeMs: 1000, virtualUsers: 8 }
  ]);
  assert.deepEqual(custom.transitions, [{ time: 0, value: 0 }, { time: 250, value: 2 }, { time: 750, value: 6 }, { time: 1000, value: 8 }]);
  assert.throws(() => buildLoadProfile('fixed', 1000, 2, [
    { id: 'initial', timeMs: 0, virtualUsers: 0 }, { id: 'final', timeMs: 1000, virtualUsers: 3 }
  ]), /cannot exceed/);
});

test('profile validation requires named points and ordered unique timestamps', () => {
  assert.deepEqual(evaluateLoadProfile({ type: 'peak', options: { totalDuration: { millis: 1000 } }, controlPoints: [] }).isValid, false);
  const duplicate = buildLoadProfile('fixed', 1000, 2);
  duplicate.controlPoints[1].time.millis = 0;
  const invalid = evaluateLoadProfile(duplicate);
  assert.equal(invalid.isValid, false);
  assert.match(invalid.errors.join(' '), /strictly increasing/);
  assert.match(evaluateLoadProfile({ type: 'ramp-up', options: { totalDuration: { millis: 1000 } }, controlPoints: [] }).errors.join(' '), /rampLeadStart/);
});

test('virtual user count follows piecewise linear control point transitions', () => {
  const profile = buildLoadProfile('ramp-up', 1000, 8);
  assert.equal(getTargetVUCount(50, 1000, profile.transitions), 1);
  assert.equal(getTargetVUCount(500, 1000, profile.transitions), 5);
  assert.equal(getTargetVUCount(950, 1000, profile.transitions), 8);
  assert.equal(getTargetVUCount(500, 1000, []), 0);
  assert.equal(getTargetVUCount(1200, 1000, profile.transitions), 8);
});

test('performance latency summary returns bounded nearest-rank percentiles', () => {
  assert.deepEqual(summarizeLatencies([]), { minMs: 0, maxMs: 0, averageMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0 });
  assert.deepEqual(summarizeLatencies([10, 40, 20, 30]), { minMs: 10, maxMs: 40, averageMs: 25, p50Ms: 20, p90Ms: 40, p95Ms: 40, p99Ms: 40 });
});

test('performance data rows follow ordered, random, sequential, and round-robin assignment', () => {
  const dataFileConfig = { contents: [{ id: 'first' }, { id: 'second' }], distributionType: 'ordered' };
  assert.deepEqual(selectPerformanceDataRow(dataFileConfig, 0, 0), { id: 'first' });
  assert.equal(selectPerformanceDataRow(dataFileConfig, 2, 2), null);
  assert.deepEqual(selectPerformanceDataRow({ ...dataFileConfig, distributionType: 'random' }, 0, 0, () => 0.75), { id: 'second' });
  assert.deepEqual(selectPerformanceDataRow({ ...dataFileConfig, distributionType: 'sequential' }, 3, 3), { id: 'second' });
  assert.deepEqual(selectPerformanceDataRow({ ...dataFileConfig, distributionType: 'round-robin' }, 0, 3), { id: 'second' });
  assert.deepEqual(selectPerformanceDataRow({ ...dataFileConfig, distributionType: 'round-robin' }, 1, Number.NaN), { id: 'second' });
  assert.equal(selectPerformanceDataRow({ contents: [] }, 0, 0), null);
});

test('performance dataset validation enforces flat rows, row count, size, and distribution modes', () => {
  assert.deepEqual(validatePerformanceDataset(undefined), { rows: [], distributionType: 'ordered' });
  const source = [{ token: 'local-value' }];
  const copied = validatePerformanceDataset(source, 'sequential');
  source[0].token = 'changed';
  assert.deepEqual(copied, { rows: [{ token: 'local-value' }], distributionType: 'sequential' });
  assert.throws(() => validatePerformanceDataset('not an array'), /up to 100 flat/);
  assert.throws(() => validatePerformanceDataset(Array.from({ length: 101 }, () => ({}))), /up to 100 flat/);
  assert.throws(() => validatePerformanceDataset([{ nested: { value: true } }]), /up to 100 flat/);
  assert.throws(() => validatePerformanceDataset([{ list: ['not', 'flat'] }]), /up to 100 flat/);
  assert.throws(() => validatePerformanceDataset([{ text: 'x'.repeat(10 * 1024 * 1024 + 1) }]), /limited to 10 MiB/);
  assert.throws(() => validatePerformanceDataset([], 'weighted'), /distribution/);
});

test('profile builders and evaluators reject malformed control point data', () => {
  assert.throws(() => buildLoadProfile('fixed', 1000, 1, 'invalid'), /must be an array/);
  assert.throws(() => buildLoadProfile('fixed', 1000, 1, [
    { id: 'initial', timeMs: 0, virtualUsers: 0 },
    { id: 'middle', timeMs: 500, virtualUsers: 1 },
    { id: 'final', timeMs: 1000, virtualUsers: 1 }
  ]), /too many control points/);
  assert.equal(evaluateLoadProfile(null).isValid, false);
  assert.equal(evaluateLoadProfile({ type: 'fixed', options: { totalDuration: { millis: 0 } }, controlPoints: [] }).isValid, false);
  assert.equal(evaluateLoadProfile({ type: 'fixed', options: { totalDuration: { millis: 1000 } } }).isValid, false);

  const malformed = (points) => evaluateLoadProfile({ type: 'fixed', options: { totalDuration: { millis: 1000 } }, controlPoints: points });
  assert.equal(malformed([
    { id: 1, time: { millis: 0 }, load: { count: 0 } },
    { id: 'final', time: { millis: 1000 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 0 }, load: { count: 0 } },
    { id: 'initial', time: { millis: 1000 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: -1 }, load: { count: 0 } },
    { id: 'final', time: { millis: 1000 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 0 }, load: { count: 0 } },
    { id: 'final', time: { millis: 1001 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 0 }, load: { count: 1.5 } },
    { id: 'final', time: { millis: 1000 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 0 }, load: { count: 0 } },
    { id: 'final', time: { millis: 1000 }, load: { count: 101 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 100 }, load: { count: 0 } },
    { id: 'final', time: { millis: 1000 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(malformed([
    { id: 'initial', time: { millis: 0 }, load: { count: 0 } },
    { id: 'final', time: { millis: 900 }, load: { count: 0 } }
  ]).isValid, false);
  assert.equal(getTargetVUCount(50, 100, null), 0);
  assert.equal(getTargetVUCount(50, 100, [{ time: 0, value: 1 }, { time: 10, value: 2 }]), 2);
});
