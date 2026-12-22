const fs = require('node:fs');
const path = require('node:path');
const { root, applicationFiles } = require('./files.cjs');

// Native coverage thresholds only consider scripts that V8 loaded.
function missingFiles(lcov, expected) {
  const measured = new Set();
  for (const line of lcov.split(/\r?\n/)) {
    if (!line.startsWith('SF:')) continue;
    measured.add(path.relative(root, path.resolve(root, line.slice(3))).split(path.sep).join('/'));
  }
  return expected.filter(file => !measured.has(file));
}

if (require.main === module) {
  const missing = missingFiles(fs.readFileSync(path.join(root, 'coverage.lcov'), 'utf8'), applicationFiles());
  if (missing.length) {
    console.error('Application files missing from coverage:\n' + missing.join('\n'));
    process.exitCode = 1;
  }
}

module.exports = { missingFiles };
