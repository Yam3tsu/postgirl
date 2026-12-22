const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { JSDOM } = require('jsdom');

async function methodField(t) {
  const read = (file) => fs.readFile(path.join(__dirname, '../renderer', file), 'utf8');
  const { window } = new JSDOM(await read('index.html'));
  t.after(() => window.close());
  const { document } = window;
  for (const link of document.querySelectorAll('link[rel=stylesheet]')) {
    const style = document.createElement('style');
    style.textContent = await read(path.basename(link.getAttribute('href')));
    link.replaceWith(style);
  }
  const select = document.querySelector('.request-bar #method');
  return { window, select, color: (element) => window.getComputedStyle(element).color };
}

test('the method selector centers the label vertically and balances the dropdown arrow', async t => {
  const { window, select } = await methodField(t);
  const style = window.getComputedStyle(select);
  assert.equal(style.alignItems, 'center');
  assert.equal(style.justifyContent, 'space-between');
  assert.equal(style.paddingLeft, style.paddingRight);
  assert.equal(style.paddingTop, style.paddingBottom);
  const rules = [...window.document.styleSheets].flatMap(sheet => [...sheet.cssRules]);
  const sides = rules.find(rule => rule.selectorText === '#method::before, #method::picker-icon');
  assert.equal(sides.style.width, '8px');
  assert.equal(sides.style.margin, '0');
});

test('the method field, dropdown and labels share the dark theme palette', async (t) => {
  const { window, select, color } = await methodField(t);
  const palette = {
    GET: 'rgb(107, 221, 154)', HEAD: 'rgb(107, 221, 154)', POST: 'rgb(255, 228, 126)',
    PUT: 'rgb(116, 174, 246)', PATCH: 'rgb(192, 168, 225)', DELETE: 'rgb(247, 154, 142)',
    OPTIONS: 'rgb(241, 94, 176)'
  };
  assert.equal(color(select), palette.GET);
  const label = window.document.createElement('span');
  window.document.body.append(label);
  for (const [method, expected] of Object.entries(palette)) {
    // Programmatic changes from paste and restored tabs do not emit change.
    select.value = method;
    label.className = 'method-tag ' + method.toLowerCase();
    assert.equal(color(select), expected, method);
    assert.equal(color(label), expected, method);
    for (const option of select.options) {
      assert.equal(color(option), palette[option.value] || 'rgb(255, 255, 255)', option.value);
    }
  }
});

test('protocols and custom methods use neutral text and never inherit the previous method color', async (t) => {
  const { window, select, color } = await methodField(t);
  select.add(new window.Option('PROPFIND', 'PROPFIND'));
  for (const method of ['WEBSOCKET', 'GRPC', 'MQTT', 'PROPFIND']) {
    select.value = 'DELETE';
    select.value = method;
    assert.equal(select.value, method);
    assert.equal(color(select), 'rgb(255, 255, 255)');
    assert.equal(color(select.selectedOptions[0]), color(select));
  }
  select.add(new window.Option('patch', 'patch'));
  select.value = 'patch';
  assert.equal(color(select), 'rgb(192, 168, 225)');
});
