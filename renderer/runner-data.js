(function attachRunnerData(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PostgirlRunnerData = api;
})(globalThis, () => {
  'use strict';

  function validateRunnerIterations(iterations) {
    if (!Array.isArray(iterations) || iterations.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Runner data must be an array of flat objects.');
    if (iterations.length > 100 || iterations.some((row) => Object.values(row).some((value) => value !== null && typeof value === 'object'))) throw new Error('Runner data supports up to 100 flat rows.');
    return iterations;
  }

  function csvRecords(rows) {
    if (!rows.length) throw new Error('CSV needs a header row and at least one data row.');
    const headers = rows.shift(); headers[0] = headers[0].replace(/^\uFEFF/, '');
    if (!headers.length || headers.some((name) => !name.trim()) || new Set(headers).size !== headers.length) throw new Error('CSV headers must be non-empty and unique.');
    if (!rows.length) throw new Error('CSV needs a header row and at least one data row.');
    if (rows.length > 100) throw new Error('Runner data supports up to 100 flat rows.');
    const records = rows.map((values) => {
      if (values.length > headers.length) throw new Error('CSV row has more values than the header.');
      return Object.fromEntries(headers.map((header, index) => [header, values[index] ?? '']));
    });
    return validateRunnerIterations(records);
  }

  function parseRunnerCsv(source) {
    if (typeof source !== 'string') throw new Error('CSV data must be text.');
    if (new TextEncoder().encode(source).byteLength > 10 * 1024 * 1024) throw new Error('Runner data files are limited to 10 MiB.');
    const rows = []; let row = []; let field = ''; let quoted = false;
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (quoted) {
        if (char === '"' && source[i + 1] === '"') { field += '"'; i++; }
        else if (char === '"') quoted = false;
        else field += char;
      } else if (char === '"') {
        if (field) throw new Error('CSV contains a quote in an unquoted field.');
        quoted = true;
      } else if (char === ',') { row.push(field); field = ''; }
      else if (char === '\n' || char === '\r') {
        row.push(field); field = '';
        if (row.some((value) => value !== '')) rows.push(row);
        row = [];
        if (char === '\r' && source[i + 1] === '\n') i++;
      } else field += char;
    }
    if (quoted) throw new Error('CSV contains an unterminated quoted field.');
    row.push(field);
    if (row.some((value) => value !== '')) rows.push(row);
    return csvRecords(rows);
  }

  function parseRunnerDataFile(filename, content) {
    if (/\.csv$/i.test(filename)) return parseRunnerCsv(content);
    if (/\.json$/i.test(filename)) {
      let data;
      try { data = JSON.parse(content); } catch { throw new Error('Runner JSON file is invalid.'); }
      return validateRunnerIterations(data);
    }
    throw new Error('Choose a .csv or .json runner data file.');
  }

  return { validateRunnerIterations, parseRunnerCsv, parseRunnerDataFile };
});
