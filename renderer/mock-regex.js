(function attachMockRegex(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PostgirlMockRegex = api;
})(globalThis, () => {
  'use strict';

  const MAX_SOURCE_LENGTH = 256;
  const MAX_INPUT_LENGTH = 1024 * 1024;
  const MAX_CACHE_SIZE = 256;
  const cache = new Map();

  function repetitionLength(source, offset) {
    const match = source.slice(offset).match(/^\{(\d{1,3})(?:,(\d{0,3}))?\}/);
    if (!match) return 0;
    const minimum = Number(match[1]);
    const maximum = match[2] === undefined || match[2] === '' ? minimum : Number(match[2]);
    if (minimum > 100 || maximum > 100 || (match[2] !== undefined && match[2] !== '' && minimum > maximum)) return 0;
    return match[0].length;
  }

  function parseSafeSource(source) {
    if (typeof source !== 'string' || source.length > MAX_SOURCE_LENGTH) return null;
    let escaped = false;
    let characterClass = false;
    let quantifiers = 0;
    for (let offset = 0; offset < source.length; offset++) {
      const character = source[offset];
      if (escaped) {
        if (/[1-9]/.test(character) || character === 'k') return null;
        escaped = false;
        continue;
      }
      if (character === '\\') { escaped = true; continue; }
      if (characterClass) {
        if (character === ']') characterClass = false;
        continue;
      }
      if (character === '[') { characterClass = true; continue; }
      if (['(', ')'].includes(character)) return null;
      if (['*', '+', '?'].includes(character)) {
        quantifiers++;
      } else if (character === '{') {
        const length = repetitionLength(source, offset);
        if (!length) return null;
        quantifiers++;
        offset += length - 1;
      }
      if (quantifiers > 1) return null;
    }
    if (escaped || characterClass) return null;
    try { return new RegExp(source); }
    catch { return null; }
  }

  function compileSafeMockRegex(source) {
    if (typeof source !== 'string' || source.length > MAX_SOURCE_LENGTH) return null;
    const cached = cache.get(source);
    if (cached) {
      cache.delete(source);
      cache.set(source, cached);
      return cached;
    }
    const compiled = parseSafeSource(source);
    if (!compiled) return null;
    cache.set(source, compiled);
    if (cache.size > MAX_CACHE_SIZE) cache.delete(cache.keys().next().value);
    return compiled;
  }

  function isSafeMockRegexSource(source) {
    return compileSafeMockRegex(source) !== null;
  }

  function testMockRegex(source, value) {
    const text = String(value ?? '');
    if (text.length > MAX_INPUT_LENGTH) return false;
    return compileSafeMockRegex(source)?.test(text) || false;
  }

  return { isSafeMockRegexSource, testMockRegex };
});
