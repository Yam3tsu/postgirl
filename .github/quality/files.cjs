const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

function sourceFiles(directories) {
  const files = ['main.cjs', 'preload.cjs'];
  for (const directory of directories) {
    for (const name of fs.readdirSync(path.join(root, directory), { recursive: true })) {
      if (/\.[cm]?js$/.test(name)) files.push(directory + '/' + name.split(path.sep).join('/'));
    }
  }
  return files.sort();
}

const application = ['backend', 'renderer', 'scripts'];
const applicationFiles = () => sourceFiles(application);
const qualityFiles = () => sourceFiles([...application, 'test', 'examples', '.github/quality']);

module.exports = { root, applicationFiles, qualityFiles };
