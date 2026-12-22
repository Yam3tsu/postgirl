const fs = require('node:fs');
const path = require('node:path');
const { extractFile } = require('@electron/asar');
const { root } = require('./files.cjs');

function checkPackage(source, output) {
  fs.accessSync(path.join(output, 'postgirl'), fs.constants.X_OK);
  fs.accessSync(path.join(output, 'LICENSE.electron.txt'), fs.constants.R_OK);
  fs.accessSync(path.join(output, 'LICENSES.chromium.html'), fs.constants.R_OK);
  const archive = path.join(output, 'resources', 'app.asar');
  const files = ['main.cjs', 'preload.cjs'];
  for (const dir of ['backend', 'renderer']) {
    const entries = fs.readdirSync(path.join(source, dir), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) files.push(path.relative(source, path.join(entry.parentPath, entry.name)));
    }
  }
  for (const file of files) {
    const packaged = extractFile(archive, file);
    if (!packaged.equals(fs.readFileSync(path.join(source, file)))) throw new Error('Packaged file differs: ' + file);
  }
  return files.length;
}

if (require.main === module) {
  const count = checkPackage(root, path.join(root, 'dist/linux-unpacked'));
  console.log(`Verified ${count} application files in the Linux package.`);
}

module.exports = { checkPackage };
