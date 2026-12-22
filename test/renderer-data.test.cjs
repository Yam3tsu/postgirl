const test = require('node:test');
const assert = require('node:assert/strict');
const { withBackend, waitFor } = require('./helpers.cjs');
const { editor } = require('./renderer-editor.cjs');

for (const name of ['runner', 'performance']) {
  test(name + ' file picker reports asynchronous parsing errors and accepts a retry', async t => {
    const { backend } = await withBackend(t);
    const { $, window } = await editor(t, backend);
    const input = $('#' + name + 'DataFile');
    const select = async (text, expected) => {
      Object.defineProperty(input, 'files', {
        configurable: true, value: [{ name: 'data.json', size: text.length, text: async () => text }]
      });
      input.dispatchEvent(new window.Event('change'));
      await waitFor(() => $('#toast').textContent.includes(expected), { label: expected });
    };
    await select('{', 'Runner JSON file is invalid');
    await select('[{"count":1}]', 'Loaded 1 ' + name + ' data rows');
    assert.match($('#toast').textContent, /Loaded 1/);
  });
}
