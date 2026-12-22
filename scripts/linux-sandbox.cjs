const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const systemHelpers = [
  '/usr/lib/chromium/chrome-sandbox',
  '/usr/lib/chromium-browser/chrome-sandbox',
  '/opt/google/chrome/chrome-sandbox',
  '/usr/local/sbin/chrome-devel-sandbox'
];

function isSetuidHelper(stat) {
  return stat?.isFile() && stat.uid === 0 && stat.gid === 0 && (stat.mode & 0o7777) === 0o4755;
}

function apiVersion(file) {
  try {
    const version = execFileSync(file, ['--get-api'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000
    }).trim();
    return /^[1-9]\d*$/.test(version) ? version : null;
  } catch { return null; }
}

// Chromium locates the sandbox beside its executable before main.cjs runs.
// Prefer its own helper if usable. No chmod, chown, or sandbox-disabling flags.
function prepareSandbox(directory, { candidates = systemHelpers, trusted = isSetuidHelper, version = apiVersion } = {}) {
  const bundled = path.join(directory, 'chrome-sandbox');
  const stat = file => {
    try { return fs.statSync(file, { throwIfNoEntry: false }); }
    catch (error) {
      if (!['EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  };
  const backup = bundled + '.electron';
  const entry = fs.lstatSync(bundled, { throwIfNoEntry: false });
  if (!entry?.isSymbolicLink() && trusted(entry)) return;
  const original = entry?.isSymbolicLink() ? backup : bundled;
  if (!stat(original)?.isFile()) return;
  const required = version(original);
  if (!required) return;
  const helper = candidates.find(file => trusted(stat(file)) && version(file) === required);
  if (!helper || (entry?.isSymbolicLink() && fs.readlinkSync(bundled) === helper)) return;

  const link = bundled + '.' + process.pid;
  fs.symlinkSync(helper, link);
  try {
    if (original === bundled && !stat(backup)) fs.linkSync(bundled, backup);
    fs.renameSync(link, bundled);
  } finally { fs.rmSync(link, { force: true }); }
  console.log('Postgirl: using the system sandbox helper at ' + helper);
}

if (require.main === module && process.platform === 'linux') {
  const directory = process.argv.includes('--packaged')
    ? path.resolve(__dirname, '../dist/linux-unpacked')
    : path.dirname(require('electron'));
  prepareSandbox(directory);
}

module.exports = { prepareSandbox, isSetuidHelper, apiVersion };
