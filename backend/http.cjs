function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readRequestText(req, maxBytes, message = 'Request body too large') {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > maxBytes) throw Object.assign(new Error(message), { statusCode: 413 });
    chunks.push(chunk);
  }
  // HTTP chunks may divide a multibyte character.
  return Buffer.concat(chunks, size).toString('utf8');
}

async function readJson(req, maxBytes = 25 * 1024 * 1024) {
  const text = await readRequestText(req, maxBytes);
  return text ? JSON.parse(text) : {};
}

module.exports = { readJson, readRequestText, sendJson };
