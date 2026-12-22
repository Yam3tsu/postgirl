const { validateHeaderName, validateHeaderValue } = require('node:http');

function normalizeHeaderPreset(value) {
  const name = typeof value?.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > 200) throw new Error('Preset names must contain 1 to 200 characters.');
  if (!Array.isArray(value.headers) || !value.headers.length || value.headers.length > 200) {
    throw new Error('Provide 1 to 200 header rows.');
  }
  const headers = value.headers.map((entry, index) => {
    const key = typeof entry?.key === 'string' ? entry.key.trim() : '';
    if (!key || key.length > 256 || typeof entry.value !== 'string' || entry.value.length > 16384) {
      throw new Error(`Invalid key or value in header row ${index + 1}.`);
    }
    try { validateHeaderName(key); validateHeaderValue(key, entry.value); }
    catch { throw new Error(`Invalid HTTP header in row ${index + 1}.`); }
    return {
      key, value: entry.value, enabled: entry.enabled !== false && entry.disabled !== true,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {})
    };
  });
  const result = { name, headers };
  if (Buffer.byteLength(JSON.stringify(result)) > 262144) throw new Error('Header presets are limited to 256 KiB.');
  return result;
}

module.exports = { normalizeHeaderPreset };
