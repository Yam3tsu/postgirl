const RULES = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/g],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
  ['Bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}/gi]
];
const SKIP_KEYS = /^(?:id|workspaceId|createdAt|updatedAt|binaryBase64|fileBase64|encryptedValue|importSourceEncrypted)$/i;
const MAX_NODES = 30000;
const MAX_STRING_LENGTH = 2 * 1024 * 1024;
const MAX_FINDINGS = 500;

function scanSecrets(state) {
  const findings = [];
  const seen = new Set();
  const visited = new WeakSet();
  let nodes = 0;
  const inspect = (text, location) => {
    if (typeof text !== 'string' || text.length > MAX_STRING_LENGTH || findings.length >= MAX_FINDINGS) return;
    for (const [name, pattern] of RULES) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) && findings.length < MAX_FINDINGS) {
        const value = match[0];
        const finding = { rule: name, location, preview: `${value.slice(0, 5)}…${value.slice(-3)}` };
        const key = `${finding.rule}\0${finding.location}\0${finding.preview}`;
        if (!seen.has(key)) { seen.add(key); findings.push(finding); }
      }
    }
  };
  const walk = (value, location, depth = 0) => {
    if (nodes++ >= MAX_NODES || depth > 24 || findings.length >= MAX_FINDINGS || value == null) return;
    if (typeof value === 'string') { inspect(value, location); return; }
    if (typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${location} / ${index}`, depth + 1));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (!SKIP_KEYS.test(key)) walk(child, `${location} / ${key}`, depth + 1);
      if (nodes >= MAX_NODES || findings.length >= MAX_FINDINGS) break;
    }
  };
  for (const environment of state.environments || []) {
    for (const item of environment.values || []) walk(item.value, `Environment / ${environment.name} / ${item.key}`);
  }
  for (const record of state.globals || []) {
    for (const item of record.values || []) walk(item.value, `Globals / ${record.workspaceId || record.id} / ${item.key}`);
  }
  for (const collection of state.collections || []) walk(collection.items || [], `Collection / ${collection.name}`);
  for (const entry of state.history || []) walk(entry, `History / ${entry.method || 'Request'} ${entry.url || ''}`);
  return findings;
}

module.exports = { scanSecrets };
