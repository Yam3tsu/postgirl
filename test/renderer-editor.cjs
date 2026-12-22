const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { Script } = require('node:vm');
const { waitFor } = require('./helpers.cjs');

async function loadRendererScripts(dom, skip = []) {
  // Give V8 the real source path for coverage while running inside the
  // jsdom window. Load exactly the files and order declared by index.html.
  for (const script of dom.window.document.querySelectorAll('script[src]')) {
    const name = path.basename(script.src);
    if (skip.includes(name)) continue;
    const filename = path.join(__dirname, '../renderer', name);
    new Script(await fs.readFile(filename, 'utf8'), { filename }).runInContext(dom.getInternalVMContext());
  }
}

async function editor(t, backend) {
  const renderer = (file) => fs.readFile(path.join(__dirname, '../renderer', file), 'utf8');
  const dom = new JSDOM(await renderer('index.html'), { url: backend.origin, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  const $ = (selector) => window.document.querySelector(selector);
  window.structuredClone = structuredClone;
  window.AbortController = AbortController;
  const calls = [];
  window.fetch = (url, options) => {
    calls.push(url);
    return fetch(new URL(url, backend.origin), options);
  };
  await loadRendererScripts(dom);
  await waitFor(() => $('#openRequests [role=tab]'), { label: 'editor startup' });
  const click = (selector) => $(selector).click();
  const input = (selector, value) => {
    const field = $(selector);
    field.value = value;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const paste = (source) => {
    const event = new window.Event('paste', { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: (type) => type === 'text/plain' ? source : '' } });
    $('#url').dispatchEvent(event);
    return event.defaultPrevented;
  };
  const key = (selector, key, ctrlKey = false) => $(selector).dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key, ctrlKey }));
  const send = async () => {
    click('#sendButton');
    await waitFor(() => !$('#sendButton').disabled, { label: 'send' });
    assert.match($('#responseMeta').textContent, /200|302/, $('#toast').textContent);
  };
  return { $, click, input, paste, key, send, calls, window };
}

module.exports = { editor, loadRendererScripts };
