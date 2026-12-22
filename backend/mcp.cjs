const MAX_RESULT_BYTES = 2 * 1024 * 1024;

function plainObject(value, label) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`);
  return value;
}

function encodeResult(value) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    throw new Error('MCP result exceeds the 2 MB display limit.');
  }
  return value;
}

function withTimeout(promise, milliseconds, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds / 1000} seconds.`)), milliseconds);
    })
  ]).finally(() => clearTimeout(timer));
}

class McpManager {
  constructor() { this.connections = new Map(); }

  async connect(server) {
    if (this.connections.has(server.id)) await this.disconnect(server.id);
    const sdk = await import('@modelcontextprotocol/client');
    const client = new sdk.Client({ name: 'postgirl', version: '0.1.0' });
    let transport;
    if (server.transport === 'stdio') {
      if (!server.command || typeof server.command !== 'string') throw new Error('A server command is required for stdio.');
      const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/client/stdio');
      const env = { ...getDefaultEnvironment(), ...plainObject(server.env, 'Environment') };
      transport = new StdioClientTransport({
        command: server.command,
        args: Array.isArray(server.args) ? server.args.map(String) : [],
        cwd: server.cwd || undefined,
        env,
        stderr: 'inherit'
      });
    } else if (server.transport === 'http' || server.transport === 'sse') {
      let endpoint;
      try { endpoint = new URL(server.url); } catch { throw new Error('Enter a valid MCP server URL.'); }
      if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('MCP server URL must use HTTP or HTTPS.');
      const headers = plainObject(server.headers, 'Headers');
      for (const [name, value] of Object.entries(headers)) {
        if (typeof value !== 'string') throw new Error(`MCP header “${name}” must be a string.`);
      }
      if (server.transport === 'http') {
        transport = new sdk.StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers },
          redirectPolicy: 'same-origin'
        });
      } else {
        transport = new sdk.SSEClientTransport(endpoint, { requestInit: { headers } });
      }
    } else {
      throw new Error('MCP transport must be stdio, http, or sse.');
    }

    const connection = { id: server.id, client, transport, connectedAt: new Date().toISOString() };
    this.connections.set(server.id, connection);
    try {
      await withTimeout(client.connect(transport), 20000, 'MCP connection');
      const catalog = await this.catalog(server.id);
      return { connected: true, serverInfo: client.getServerVersion?.() || null, instructions: client.getInstructions?.() || null, ...catalog };
    } catch (error) {
      await this.disconnect(server.id).catch(() => {});
      throw error;
    }
  }

  require(id) {
    const connection = this.connections.get(id);
    if (!connection) throw new Error('MCP server is not connected.');
    return connection;
  }

  async catalog(id) {
    const { client } = this.require(id);
    const [tools, resources, templates, prompts] = await Promise.all([
      withTimeout(client.listTools(), 20000, 'MCP tools/list').catch((error) => ({ error: error.message, tools: [] })),
      withTimeout(client.listResources(), 20000, 'MCP resources/list').catch((error) => ({ error: error.message, resources: [] })),
      withTimeout(client.listResourceTemplates(), 20000, 'MCP resources/templates/list').catch((error) => ({ error: error.message, resourceTemplates: [] })),
      withTimeout(client.listPrompts(), 20000, 'MCP prompts/list').catch((error) => ({ error: error.message, prompts: [] }))
    ]);
    return encodeResult({ tools, resources, templates, prompts });
  }

  async callTool(id, name, args) {
    const { client } = this.require(id);
    return encodeResult(await withTimeout(
      client.callTool({ name: String(name), arguments: plainObject(args, 'Tool arguments') }),
      120000,
      'MCP tool call'
    ));
  }

  async readResource(id, uri) {
    const { client } = this.require(id);
    return encodeResult(await withTimeout(client.readResource({ uri: String(uri) }), 30000, 'MCP resource read'));
  }

  async getPrompt(id, name, args) {
    const { client } = this.require(id);
    return encodeResult(await withTimeout(
      client.getPrompt({ name: String(name), arguments: plainObject(args, 'Prompt arguments') }),
      30000,
      'MCP prompt request'
    ));
  }

  async disconnect(id) {
    const connection = this.connections.get(id);
    if (!connection) return;
    this.connections.delete(id);
    try {
      if (connection.transport instanceof (await import('@modelcontextprotocol/client')).StreamableHTTPClientTransport) {
        await connection.transport.terminateSession?.();
      }
    } catch {}
    await connection.client.close();
  }

  async close() {
    await Promise.all([...this.connections.keys()].map((id) => this.disconnect(id).catch(() => {})));
  }
}

module.exports = { McpManager, plainObject };
