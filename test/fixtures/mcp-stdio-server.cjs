const readline = require('node:readline');

const capabilities = {
  tools: { listChanged: false },
  resources: { listChanged: false },
  prompts: { listChanged: false }
};
const tools = [
  { name: 'echo', description: 'Return the supplied text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'large', description: 'Return an oversized result', inputSchema: { type: 'object', properties: {} } }
];
const rl = readline.createInterface({ input: process.stdin });

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const params = message.params || {};
  switch (message.method) {
    case 'initialize':
      reply(message.id, { protocolVersion: params.protocolVersion, capabilities, serverInfo: { name: 'test-mcp', version: '1.0.0' }, instructions: 'Local test fixture' });
      break;
    case 'notifications/initialized':
      break;
    case 'tools/list': reply(message.id, { tools }); break;
    case 'resources/list': reply(message.id, { resources: [{ uri: 'fixture://hello', name: 'Hello resource', mimeType: 'text/plain' }] }); break;
    case 'resources/templates/list': reply(message.id, { resourceTemplates: [{ name: 'Item', uriTemplate: 'fixture://items/{id}' }] }); break;
    case 'prompts/list': reply(message.id, { prompts: [{ name: 'greet', arguments: [{ name: 'who', required: true }] }] }); break;
    case 'tools/call':
      if (params.name === 'large') reply(message.id, { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024 + 10) }] });
      else reply(message.id, { content: [{ type: 'text', text: `echo:${params.arguments?.text || ''}` }], isError: false });
      break;
    case 'resources/read': reply(message.id, { contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'fixture resource body' }] }); break;
    case 'prompts/get': reply(message.id, { description: 'Greeting prompt', messages: [{ role: 'user', content: { type: 'text', text: `Hello ${params.arguments?.who || ''}` } }] }); break;
    case 'ping': reply(message.id, {}); break;
    default:
      if (message.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Unknown method ${message.method}` } })}\n`);
  }
});
