const test = require('node:test');
const assert = require('node:assert/strict');
const { isSafeMockRegexSource, testMockRegex } = require('../renderer/mock-regex.js');

test('mock regex supports bounded, escaped, and character-class patterns', () => {
  assert.equal(isSafeMockRegexSource('^blue-[A-Z]{1,4}$'), true);
  assert.equal(testMockRegex('^blue-[A-Z]{1,4}$', 'blue-AB'), true);
  assert.equal(testMockRegex('^blue-[A-Z]{1,4}$', 'blue-abcde'), false);
  assert.equal(testMockRegex('^\\{"kind":"invoice"\\}$', '{"kind":"invoice"}'), true);
});

test('mock regex rejects unsafe or invalid syntax', () => {
  for (const source of ['(', '[', '\\1', '(a+)+$', 'a*a*', '^a{101}$', 'a'.repeat(257)]) {
    assert.equal(isSafeMockRegexSource(source), false, source);
    assert.equal(testMockRegex(source, 'anything'), false, source);
  }
  assert.equal(isSafeMockRegexSource(''), true);
});

test('mock regex matching rejects inputs larger than the bounded matcher limit', () => {
  assert.equal(testMockRegex('^x$', `${'x'.repeat(1024 * 1024)}x`), false);
});

test('mock regex cache remains bounded while reusing safe patterns', () => {
  assert.equal(testMockRegex('^cached$', 'cached'), true);
  assert.equal(testMockRegex('^cached$', 'other'), false);
  for (let index = 0; index < 300; index++) assert.equal(isSafeMockRegexSource(`^item-${index}$`), true);
  assert.equal(testMockRegex('^cached$', 'cached'), true);
});
