const test = require('node:test');
const assert = require('node:assert/strict');
const { appendPerformanceRun } = require('../backend/server.cjs');

test('performance history initializes storage and retains at most 50 newest runs per workspace', () => {
  const state = {};
  appendPerformanceRun(state, { id: 'alpha-00', workspaceId: 'alpha', createdAt: '2026-01-01T00:00:00.000Z' });
  state.performanceRuns.push({ id: 'beta-00', workspaceId: 'beta', createdAt: '2026-01-01T00:00:00.000Z' });
  for (let index = 1; index <= 50; index++) {
    appendPerformanceRun(state, {
      id: `alpha-${String(index).padStart(2, '0')}`,
      workspaceId: 'alpha',
      createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`
    });
  }

  const alphaRuns = state.performanceRuns.filter((run) => run.workspaceId === 'alpha');
  assert.equal(alphaRuns.length, 50);
  assert.equal(alphaRuns.some((run) => run.id === 'alpha-00'), false);
  assert.equal(alphaRuns.some((run) => run.id === 'alpha-50'), true);
  assert.deepEqual(state.performanceRuns.find((run) => run.workspaceId === 'beta'), {
    id: 'beta-00', workspaceId: 'beta', createdAt: '2026-01-01T00:00:00.000Z'
  });
});
