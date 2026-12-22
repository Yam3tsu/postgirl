const { flattenItems } = require('./collection.cjs');
const { summarizeLatencies } = require('./performance.cjs');

function performanceRequests(input, requestIds, collection) {
  if (requestIds === undefined) {
    if (!input.url) throw new Error('A request URL is required.');
    return [input];
  }
  if (!collection || !Array.isArray(requestIds) || !requestIds.length || requestIds.length > 100
    || requestIds.some((key) => typeof key !== 'string') || new Set(requestIds).size !== requestIds.length) {
    throw new Error('Select between 1 and 100 unique saved HTTP requests from one collection.');
  }
  const available = new Map(flattenItems(collection.items).map((item) => [item.id, item]));
  return requestIds.map((id) => {
    const item = available.get(id);
    if (!item?.url || !item.method || ['GRPC', 'MQTT', 'WEBSOCKET'].includes(item.method)) {
      throw new Error('A selected HTTP request is missing or belongs to a different collection.');
    }
    return { ...structuredClone(item), collectionId: collection.id, environmentId: input.environmentId };
  });
}

function reportLabel(name, fallback) {
  const text = String(name || '').trim();
  return !text || /:\/\//.test(text) ? fallback : text.slice(0, 160);
}

function accumulator() {
  return { completed: 0, failed: 0, skipped: 0, statuses: {}, errors: {}, tests: { passed: 0, failed: 0, skipped: 0 }, samples: [] };
}

function record(stats, result, error) {
  if (!result) {
    stats.failed++;
    const code = error?.code || error?.name;
    const key = typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,40}$/.test(code) ? code
      : ['Error', 'TypeError', 'AbortError', 'SyntaxError', 'RangeError'].includes(code) ? code : 'request_error';
    stats.errors[key] = (stats.errors[key] || 0) + 1;
    return;
  }
  for (const test of result.tests || []) stats.tests[test.skipped ? 'skipped' : test.passed ? 'passed' : 'failed']++;
  if (result.skipped) { stats.skipped++; return; }
  stats.completed++;
  stats.statuses[result.code] = (stats.statuses[result.code] || 0) + 1;
  stats.samples.push(result.responseTime);
}

function summary({ samples, ...stats }) {
  return { ...stats, total: stats.completed + stats.failed, ...summarizeLatencies(samples) };
}

function performanceStats(requests) {
  const aggregate = accumulator();
  const buckets = requests.map(() => accumulator());
  return {
    add(index, result, error) {
      record(aggregate, result, error);
      record(buckets[index], result, error);
    },
    report() {
      return {
        ...summary(aggregate),
        byRequest: buckets.map((bucket, index) => ({
          position: index + 1, method: String(requests[index].method || 'GET').slice(0, 20),
          name: reportLabel(requests[index].name, 'Request ' + (index + 1)), ...summary(bucket)
        }))
      };
    }
  };
}

module.exports = { performanceRequests, performanceStats, reportLabel };
