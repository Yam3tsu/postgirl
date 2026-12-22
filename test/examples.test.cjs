const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { runCli } = require('../backend/cli.cjs');
const { COLLECTION_SCHEMA } = require('../backend/collection.cjs');
const { createServer } = require('../examples/server.cjs');

test('the quick start collection runs against the local example server using a disposable store', async t => {
  const file = path.resolve(__dirname, '../examples/health.postgirl_collection.json');
  assert.equal(require(file).info.schema, COLLECTION_SCHEMA);
  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(url + '/unknown')).status, 404);
  let result = '';
  const stream = { write: text => { result += text; } };
  const code = await runCli({
    args: ['run', file, '-i', 'Health', '--env-var', 'baseUrl=' + url, '-r', 'cli'],
    output: stream, errorOutput: stream
  });
  assert.equal(code, 0, result);
  assert.match(result, /PASS Service is healthy/);
});
