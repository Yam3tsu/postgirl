const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Each test gets its own short-lived CA. No private material ships with the repository.
function createTlsFixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'postgirl-tls-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe', windowsHide: true });
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  openssl('req', '-new', '-x509', ...key, '-days', '1', '-subj', '/CN=Postgirl Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca-key.pem', '-out', 'ca.pem');
  for (const role of ['server', 'client']) {
    openssl('req', '-new', ...key, '-subj', '/CN=Postgirl Test ' + role,
      '-keyout', role + '-key.pem', '-out', role + '.csr');
    fs.writeFileSync(path.join(cwd, role + '.cnf'), 'basicConstraints=critical,CA:FALSE\n'
      + 'extendedKeyUsage=' + role + 'Auth\n' + (role === 'server' ? 'subjectAltName=IP:127.0.0.1\n' : ''));
    openssl('x509', '-req', '-in', role + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem',
      '-CAcreateserial', '-days', '1', '-extfile', role + '.cnf', '-out', role + '.pem');
  }
  return name => fs.readFileSync(path.join(cwd, name), 'utf8');
}

module.exports = { createTlsFixture };
