'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, ask, showError } = app;

  function clearMcpForm() {
    state.mcpEditingServerId = null;
    $('#mcpName').value = '';
    $('#mcpCommand').value = '';
    $('#mcpArgs').value = '[]';
    $('#mcpCwd').value = '';
    $('#mcpEnv').value = '{}';
    $('#mcpUrl').value = '';
    $('#mcpHeaders').value = '{}';
    $('#mcpEnv').placeholder = '{"API_TOKEN":"..."}';
    $('#mcpHeaders').placeholder = '{"Authorization":"Bearer ..."}';
    $('#mcpTransport').value = 'stdio';
    $('#mcpSaveButton').textContent = 'Save server locally';
    $('#mcpFormHint').textContent = 'stdio launches the configured process. Network connections are made only when you connect to a server you configured.';
    renderMcpTransport();
  }

  function editMcpServer(server) {
    state.mcpEditingServerId = server.id;
    $('#mcpName').value = server.name || '';
    $('#mcpTransport').value = server.transport || 'stdio';
    $('#mcpCommand').value = server.command || '';
    $('#mcpArgs').value = JSON.stringify(server.args || [], null, 2);
    $('#mcpCwd').value = server.cwd || '';
    $('#mcpUrl').value = server.url || '';
    $('#mcpEnv').value = server.hasEnvironment ? '' : '{}';
    $('#mcpHeaders').value = server.hasHeaders ? '' : '{}';
    $('#mcpEnv').placeholder = server.hasEnvironment ? 'Stored values are hidden. Leave blank to keep, enter {} to clear, or enter a replacement object.' : '{"API_TOKEN":"..."}';
    $('#mcpHeaders').placeholder = server.hasHeaders ? 'Stored values are hidden. Leave blank to keep, enter {} to clear, or enter a replacement object.' : '{"Authorization":"Bearer ..."}';
    $('#mcpSaveButton').textContent = 'Update server locally';
    $('#mcpFormHint').textContent = 'Secret environment/header values are never shown. Leave a field blank to keep saved values; enter {} to clear it.';
    renderMcpTransport();
  }

  function renderMcpTransport() {
    const stdio = $('#mcpTransport').value === 'stdio';
    $('#mcpStdioFields').classList.toggle('hidden', !stdio);
    $('#mcpHttpFields').classList.toggle('hidden', stdio);
  }

  function renderMcpServers() {
    const root = $('#mcpServerList'); root.replaceChildren();
    const servers = state.data?.mcpServers || [];
    for (const server of servers) {
      const row = document.createElement('div');
      row.className = `mcp-server-row${server.id === state.selectedMcpServerId ? ' selected' : ''}`;
      const detail = document.createElement('button');
      detail.className = 'mcp-server-select';
      const label = document.createElement('strong');
      label.textContent = server.name;
      const target = document.createElement('span');
      target.textContent = server.transport === 'stdio' ? `${server.command} ${(server.args || []).join(' ')}` : server.url;
      detail.append(label, target); detail.addEventListener('click', () => {
        state.selectedMcpServerId = server.id; state.mcpCatalog = null;
        $('#mcpActiveName').textContent = server.name;
        $('#mcpStatus').textContent = 'Disconnected';
        $('#mcpDisconnectButton').disabled = true;
        renderMcpServers();
        renderMcpCatalog();
      });
      const connect = document.createElement('button');
      connect.className = 'mcp-mini';
      connect.textContent = 'Connect';
      connect.addEventListener('click', (event) => { event.stopPropagation(); state.selectedMcpServerId = server.id; connectMcp(server.id); });
      const edit = document.createElement('button');
      edit.className = 'mcp-mini';
      edit.textContent = 'Edit';
      edit.title = 'Edit server configuration';
      edit.addEventListener('click', (event) => { event.stopPropagation(); state.selectedMcpServerId = server.id; editMcpServer(server); });
      const remove = document.createElement('button');
      remove.className = 'mcp-mini';
      remove.textContent = '×';
      remove.title = 'Delete server';
      remove.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!await ask('Delete MCP server?', '', `Remove “${server.name}” and its saved connection settings?`, { noInput: true, submitLabel: 'Delete' })) return;
        try {
          await api(`/mcp/servers/${server.id}`, null, 'DELETE');
          if (state.selectedMcpServerId === server.id) { state.selectedMcpServerId = null; state.mcpCatalog = null; }
          await app.refresh();
        } catch (error) { showError(error); }
      });
      row.append(detail, connect, edit, remove); root.append(row);
    }
    if (!servers.length) { const empty = document.createElement('span'); empty.className = 'empty'; empty.textContent = 'No MCP servers configured.'; root.append(empty); }
  }

  function renderCatalogSection(idName, items, action, catalog) {
    const root = $(`#${idName}`); root.replaceChildren();
    const category = idName === 'mcpTools' ? 'tool' : idName === 'mcpResources' ? 'resource' : 'prompt';
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'mcp-item';
      const info = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = item.name || item.uri || item.title || 'Unnamed';
      const description = document.createElement('span');
      description.textContent = item.description || item.uri || '';
      info.append(name, description);
      const button = document.createElement('button');
      button.textContent = category === 'tool' ? 'Call' : category === 'prompt' ? 'Get' : 'Read';
      button.disabled = !state.mcpCatalog;
      button.addEventListener('click', () => action(item));
      row.append(info, button); root.append(row);
    }
    const error = catalog?.[idName === 'mcpTools' ? 'tools' : idName === 'mcpResources' ? 'resources' : 'prompts']?.error;
    if (error) { const note = document.createElement('span'); note.className = 'hint-block'; note.textContent = error; root.append(note); }
    if (!items.length && !error) { const empty = document.createElement('span'); empty.className = 'empty'; empty.textContent = catalog ? `No ${category}s available.` : 'Connect to a server to load items.'; root.append(empty); }
  }

  function renderResourceTemplates(catalog) {
    const resourcesRoot = $('#mcpResources');
    for (const template of catalog?.templates?.resourceTemplates || []) {
      const row = document.createElement('div'); row.className = 'mcp-item';
      const info = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = template.name || 'Resource template';
      const uri = document.createElement('span');
      uri.textContent = template.uriTemplate;
      info.append(name, uri);
      const button = document.createElement('button');
      button.textContent = 'Read URI';
      button.addEventListener('click', async () => {
        const value = await ask('Read resource URI', template.uriTemplate, 'Enter a concrete URI for this resource template.');
        if (value) readMcpResource(value);
      }); row.append(info, button); resourcesRoot.append(row);
    }
  }

  function renderMcpCatalog() {
    const catalog = state.mcpCatalog;
    const sections = [
      ['mcpTools', catalog?.tools?.tools || [], (item) => callMcpTool(item)],
      ['mcpResources', catalog?.resources?.resources || [], (item) => readMcpResource(item.uri)],
      ['mcpPrompts', catalog?.prompts?.prompts || [], (item) => getMcpPrompt(item)]
    ];
    for (const [idName, items, action] of sections) {
      renderCatalogSection(idName, items, action, catalog);
    }
    renderResourceTemplates(catalog);
  }

  async function connectMcp(serverId = state.selectedMcpServerId) {
    if (!serverId) return showError(new Error('Select a saved MCP server first.'));
    const server = state.data?.mcpServers?.find((item) => item.id === serverId);
    state.selectedMcpServerId = serverId;
    $('#mcpStatus').textContent = 'Connecting…';
    $('#mcpDisconnectButton').disabled = true;
    $('#mcpActiveName').textContent = server?.name || 'MCP server';
    try {
      const catalog = await api(`/mcp/${serverId}/connect`, {});
      state.mcpCatalog = catalog; $('#mcpDisconnectButton').disabled = false;
      $('#mcpStatus').textContent = `Connected · ${catalog.serverInfo?.name || 'MCP server'}`;
      $('#mcpOutput').textContent = catalog.instructions || 'Connected. Choose a tool, resource, or prompt.';
      renderMcpServers(); renderMcpCatalog();
    } catch (error) { state.mcpCatalog = null; $('#mcpStatus').textContent = 'Connection failed'; renderMcpCatalog(); showError(error); }
  }

  async function disconnectMcp() {
    if (!state.selectedMcpServerId) return;
    try {
      await api(`/mcp/${state.selectedMcpServerId}/disconnect`, {});
      state.mcpCatalog = null;
      $('#mcpStatus').textContent = 'Disconnected';
      $('#mcpDisconnectButton').disabled = true;
      renderMcpCatalog();
    } catch (error) { showError(error); }
  }

  function showMcpResult(value) {
    const text = JSON.stringify(value, null, 2);
    $('#mcpOutput').textContent = text.length > 2 * 1024 * 1024 ? `${text.slice(0, 2 * 1024 * 1024)}\n… output truncated` : text;
  }

  async function callMcpTool(tool) {
    const required = tool.inputSchema?.required || [];
    const initial = JSON.stringify(Object.fromEntries(required.map((key) => [key, ''])), null, 2);
    const raw = await ask(`Call tool: ${tool.name}`, initial || '{}', tool.description || 'Enter tool arguments as a JSON object.', { submitLabel: 'Call' });
    if (raw == null) return;
    try {
      const args = JSON.parse(raw || '{}');
      if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Tool arguments must be a JSON object.');
      showMcpResult(await api(`/mcp/${state.selectedMcpServerId}/tools/call`, { name: tool.name, arguments: args }));
    } catch (error) { showError(error); }
  }

  async function readMcpResource(uri) {
    try { showMcpResult(await api(`/mcp/${state.selectedMcpServerId}/resources/read`, { uri })); }
    catch (error) { showError(error); }
  }

  async function getMcpPrompt(prompt) {
    const required = (prompt.arguments || []).filter((item) => item.required).map((item) => item.name);
    const initial = JSON.stringify(Object.fromEntries(required.map((key) => [key, ''])), null, 2);
    const raw = await ask(`Get prompt: ${prompt.name}`, initial || '{}', prompt.description || 'Enter prompt arguments as a JSON object.', { submitLabel: 'Get prompt' });
    if (raw == null) return;
    try {
      const args = JSON.parse(raw || '{}');
      if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Prompt arguments must be a JSON object.');
      showMcpResult(await api(`/mcp/${state.selectedMcpServerId}/prompts/get`, { name: prompt.name, arguments: args }));
    } catch (error) { showError(error); }
  }

  async function saveMcpServer() {
    try {
      const transport = $('#mcpTransport').value;
      const parseObject = (selector, label) => {
        const value = JSON.parse($(selector).value || '{}');
        if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${label} must be a JSON object.`);
        return value;
      };
      const args = JSON.parse($('#mcpArgs').value || '[]');
      if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) throw new Error('Arguments must be a JSON array of strings.');
      const optionalMap = (selector, label) => {
        if (state.mcpEditingServerId && !$(selector).value.trim()) return undefined;
        return parseObject(selector, label);
      };
      const payload = {
        name: $('#mcpName').value.trim(), transport,
        command: $('#mcpCommand').value.trim(), args, cwd: $('#mcpCwd').value.trim(),
        env: optionalMap('#mcpEnv', 'Environment'), url: $('#mcpUrl').value.trim(), headers: optionalMap('#mcpHeaders', 'Headers')
      };
      const editing = state.mcpEditingServerId;
      const saved = editing
        ? await api(`/mcp/servers/${editing}`, payload, 'PUT')
        : await api('/mcp/servers', payload);
      if (editing) {
        state.mcpCatalog = null;
        $('#mcpDisconnectButton').disabled = true;
        renderMcpCatalog();
      }
      clearMcpForm();
      await app.refresh();
      state.selectedMcpServerId = saved.id;
      renderMcpServers();
      $('#mcpActiveName').textContent = saved.name;
      $('#mcpStatus').textContent = 'Saved · disconnected';
      toast('MCP server saved locally');
    } catch (error) { showError(error); }
  }

  function bindMcp() {
    renderMcpTransport();
    $('#mcpTransport').addEventListener('change', renderMcpTransport);
    $('#mcpNewButton').addEventListener('click', () => { clearMcpForm(); $('#mcpName').focus(); });
    $('#mcpSaveButton').addEventListener('click', saveMcpServer);
    $('#mcpDisconnectButton').addEventListener('click', disconnectMcp);
  }

  app.mcp = { renderMcpServers, bindMcp };
}
