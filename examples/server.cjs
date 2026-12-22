const http = require('node:http');

function createServer() {
  return http.createServer((request, response) => {
    const healthy = request.method === 'GET' && request.url === '/health';
    response.writeHead(healthy ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: healthy ? 'ok' : 'unknown' }));
  });
}

if (require.main === module) {
  createServer().listen(3210, '127.0.0.1', () => {
    console.log('Listening on http://127.0.0.1:3210/health. Press Ctrl+C to stop.');
  });
}

module.exports = { createServer };
