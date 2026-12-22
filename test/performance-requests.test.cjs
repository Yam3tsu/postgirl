const test = require('node:test');
const assert = require('node:assert/strict');
const { withBackend, api, startHttpServer } = require('./helpers.cjs');
const { performanceRequests, performanceStats, reportLabel } = require('../backend/performance-requests.cjs');

test('performance plan selection is scoped, ordered, bounded and HTTP only', () => {
  const input = { collectionId: 'c', environmentId: 'e' };
  const collection = { items: [
    { id: 'a', method: 'GET', url: '/a' },
    { item: [{ id: 'b', method: 'POST', url: '/b' }, { id: 'm', method: 'MQTT', url: '/m' }] }
  ] };
  const requests = performanceRequests(input, ['b', 'a'], collection);
  assert.deepEqual(requests.map((row) => row.id), ['b', 'a']);
  assert.equal(requests[0].environmentId, 'e');
  for (const ids of [[], [3], ['b', 'b'], ['unknown'], ['m'], Array.from({ length: 101 }, (_, i) => String(i))]) {
    assert.throws(() => performanceRequests(input, ids, collection), /HTTP/);
  }
  assert.throws(() => performanceRequests({}, ['a']), /Select/);
  assert.throws(() => performanceRequests({}, undefined), /URL/);
  assert.equal(reportLabel('http://127.0.0.1/private', 'fallback'), 'fallback');
  const stats = performanceStats(requests);
  stats.add(0, { code: 404, responseTime: 9, tests: [{ passed: true }, { skipped: true }] });
  stats.add(1, { code: 200, responseTime: 3, tests: [{ passed: false }] });
  stats.add(1, null, { code: 'ECONNRESET' });
  stats.add(1, null, { name: 'custom message' });
  stats.add(0, { skipped: true });
  const result = stats.report();
  assert.equal(result.averageMs, 6);
  assert.equal(result.total, 4);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.errors, { ECONNRESET: 1, request_error: 1 });
  assert.deepEqual(result.tests, { passed: 1, failed: 1, skipped: 1 });
  assert.equal(result.byRequest[1].p95Ms, 3);
  assert.equal(result.byRequest[0].statuses[404], 1);
});

test('each virtual user repeats a saved sequence, and history retains per-request aggregates only', async (t) => {
  const { backend } = await withBackend(t);
  const hits = [];
  const local = await startHttpServer((req, res) => {
    hits.push(req.url);
    setTimeout(() => { res.writeHead(req.url === '/a' ? 200 : 409); res.end('private result'); }, 15);
  });
  t.after(() => local.close());
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const collectionId = (await post('collections', { name: 'Mix' })).id;
  for (const request of [
    { id: 'a', name: 'A', url: local.origin + '/a', tests: "pm.variables.set('step','b'); pm.test('secret message', () => pm.response.to.be.ok)" },
    { id: 'b', name: local.origin, url: local.origin + '/{{step}}', tests: "pm.test('bad', () => pm.response.to.be.success)" },
    { id: 's', name: 'Skip', url: local.origin + '/skip', preRequest: 'pm.execution.skipRequest()' }
  ]) await post('requests', { collectionId, request: { method: 'GET', ...request } });
  const body = { request: { collectionId }, requestIds: ['a', 's', 'b'], durationMs: 1000, concurrency: 1 };
  await assert.rejects(post('performance', { ...body, requestIds: ['a','invalid'] }), { status: 400 });
  const report = await post('performance', body);
  assert.ok(hits.length >= 2);
  assert.equal(report.completed, hits.length);
  assert.ok(hits.every((url, index) => url === (index % 2 ? '/b' : '/a')));
  assert.equal(report.byRequest[0].tests.passed, Math.ceil(hits.length / 2));
  assert.equal(report.byRequest[1].total, 0);
  assert.ok(report.byRequest[1].skipped > 0);
  assert.equal(report.byRequest[2].tests.failed, Math.floor(hits.length / 2));
  assert.equal(report.byRequest[2].name, 'Request 3');
  assert.equal(report.statuses[409], report.tests.failed);
  assert.doesNotMatch(JSON.stringify(report), /127\.0\.0\.1|secret message|private result/);
  const saved = (await api(backend.origin, '/api/performance/runs')).runs[0];
  assert.deepEqual(saved.report.byRequest, report.byRequest);
});
