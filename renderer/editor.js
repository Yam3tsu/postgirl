'use strict';

{
  const app = window.Postgirl;
  const { $, state, requestDefaults, api, toast, ask, findCollectionItem, showError, formatBytes } = app;


  // Keep the pasted URL byte-for-byte until Params is edited. The sender
  // appends structured rows, so only one representation goes on the wire.
  function queryFromUrl() {
    const url = $('#url').value.split('#', 1)[0];
    const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    return Array.from(new URLSearchParams(query), ([key, value]) => ({ key, value }));
  }

  function baseUrl() {
    return $('#url').value.trim().replace(/^([^?#]*)\?[^#]*/, '$1');
  }

  function updateLinkedQuery() {
    if (!state.linkedQuery) return;
    state.linkedQuery = 'edited';
    const params = new URLSearchParams();
    for (const row of readPairRows('#queryRows', false)) {
      if (row.enabled && row.key) params.append(row.key, row.value);
    }
    const query = params.toString();
    $('#url').value = baseUrl().replace(/^[^#]*/, (url) => url + (query ? '?' + query : ''));
    state.lastUrl = $('#url').value;
  }

  function renderBodyFields(request) {
    state.binaryRead = null;
    $('#binaryFile').value = '';
    $('#bodyMode').value = request.bodyMode || 'raw'; renderBodyMode();
    $('#body').value = request.body || '';
    $('#binaryFile').dataset.fileBase64 = request.binaryBase64 || '';
    $('#binaryFile').dataset.fileName = request.binaryFilename || '';
    $('#binaryFile').dataset.fileContentType = request.binaryContentType || '';
    $('#binaryFileName').textContent = request.binaryFilename ? `${request.binaryFilename} (${request.binaryBase64 ? 'saved file available' : 'select to send'})` : 'Select a file (maximum 10 MiB)';
    $('#binaryContentType').value = request.binaryContentType || '';
    renderPairRows('#bodyRows', request.bodyData || [], true);
    $('#graphqlQuery').value = request.graphql?.query || '';
    $('#graphqlVariables').value = JSON.stringify(request.graphql?.variables || {}, null, 2);
  }

  function renderGrpcFields(request) {
    $('#grpcService').value = request.grpc?.service || '';
    $('#grpcMethod').value = request.grpc?.method || '';
    $('#grpcProto').value = request.grpc?.proto || '';
    $('#grpcProtoDependencies').value = '';
    state.grpcProtoReadToken++; state.grpcProtoReadPromise = null;
    $('#grpcProtoDependencies').dataset.protoFiles = JSON.stringify(request.grpc?.protoFiles || []);
    $('#grpcProtoDependenciesStatus').textContent = request.grpc?.protoFiles?.length ? `${request.grpc.protoFiles.length} saved dependency files` : 'No dependencies selected';
    $('#grpcMessage').value = JSON.stringify(request.grpc?.message || {}, null, 2);
    $('#grpcMetadata').value = JSON.stringify(request.grpc?.metadata || {}, null, 2);
    $('#grpcTls').checked = request.grpc?.tls !== false;
  }

  function renderMqttFields(request) {
    $('#mqttClientId').value = request.mqtt?.clientId || '';
    $('#mqttUsername').value = request.mqtt?.username || '';
    $('#mqttPassword').value = request.mqtt?.password || '';
    $('#mqttTopic').value = request.mqtt?.topic || '';
    $('#mqttQos').value = String(request.mqtt?.qos || 0);
    $('#mqttRetain').checked = request.mqtt?.retain === true;
    $('#mqttPayload').value = request.mqtt?.payload || '';
  }

  function renderProtocolFields(request) {
    const method = request.method || 'GET';
    if (![...$('#method').options].some((option) => option.value === method)) $('#method').add(new window.Option(method, method));
    $('#method').value = method;
    $('#url').value = request.url || '';
    $('#headers').value = JSON.stringify(request.headers || {}, null, 2);
    state.lastUrl = $('#url').value;
    state.linkedQuery = request.urlQueryLinked ? (request.query?.length ? 'edited' : 'raw') : null;
    renderPairRows('#queryRows', state.linkedQuery === 'raw' ? queryFromUrl() : request.query || [], false);
    if (state.linkedQuery === 'edited') updateLinkedQuery();
    renderBodyFields(request);
    renderGrpcFields(request);
    renderMqttFields(request);
    $('#authType').value = request.auth?.type || 'none';
    app.auth.renderAuthFields(request.auth);
  }

  function pasteCurl(source) {
    if (!window.PostgirlCurl.isCurlCommand(source)) return false;
    try {
      const { request, warnings } = window.PostgirlCurl.parseCurlRequest(source);
      app.connections.closeSocket(false); app.connections.closeMqtt(false);
      renderProtocolFields(request);
      if (request.followRedirects) $('#followRedirects').checked = true;
      if (request.timeout) $('#requestTimeout').value = request.timeout;
      if (state.currentRequest) {
        state.currentRequest.importAuthChanged = true;
        state.currentRequest.importBodyChanged = true;
        // Do not export old duplicate headers, URL parts or body alternatives.
        const sourceRequest = state.currentRequest.importSource?.request;
        if (sourceRequest && typeof sourceRequest === 'object') {
          for (const key of ['url', 'auth', 'header', 'body']) delete sourceRequest[key];
        }
      }
      const panel = request.body || request.bodyMode !== 'raw' ? 'body'
        : Object.keys(request.headers).length ? 'headers' : request.auth.type !== 'none' ? 'auth' : 'query';
      $(`[data-tab="${panel}"]`).click();
      app.workbench.change();
      $('#url').setSelectionRange(0, 0);
      toast(warnings.length ? warnings.join(' ') : 'cURL loaded · ' + request.method);
    } catch (error) {
      if (window.PostgirlCurl.isCurlCommand($('#url').value)) $('#url').value = state.lastUrl || '';
      showError(error);
    }
    return true;
  }

  function bindUrl() {
    const input = $('#url');
    // A single-line input strips newlines before the input event.
    input.addEventListener('paste', (event) => {
      const text = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text');
      if (!window.PostgirlCurl.isCurlCommand(text)) return;
      event.preventDefault();
      pasteCurl(text);
    });
    const update = (event) => {
      if (event.inputType === 'insertFromPaste' && pasteCurl(event.data)) return;
      if (window.PostgirlCurl.isCurlCommand(input.value)) {
        if (event.type === 'change' || event.inputType !== 'insertText' || event.data?.length > 1) pasteCurl(input.value);
        return;
      }
      if (state.lastUrl === input.value) return;
      state.lastUrl = input.value;
      if (state.linkedQuery) {
        state.linkedQuery = 'raw';
        renderPairRows('#queryRows', queryFromUrl(), false);
      }
    };
    input.addEventListener('input', update);
    input.addEventListener('change', update);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) { event.preventDefault(); app.connections.send(); }
    });
    for (const type of ['input', 'change']) $('#queryRows').addEventListener(type, updateLinkedQuery);
  }

  function loadEditor(request, collectionId) {
    state.currentRequest = structuredClone(request);
    state.selectedCollectionId = collectionId || null;
    state.selectedFolderId = request.folderId || null;
    state.selectedRequestId = request.id || null;
    $('#requestName').textContent = request.name || 'New request';
    $('#requestNameInput').value = request.name || '';
    $('#duplicateRequestButton').disabled = !request.id;
    $('#disableCookies').checked = request.disableCookies === true;
    $('#followRedirects').checked = request.followRedirects !== false;
    $('#requestTimeout').value = request.timeout || 30000;
    renderProtocolFields(request);
    $('#preRequest').value = request.preRequest || '';
    $('#tests').value = request.tests || '';
    app.mockEditor.renderMockFields(request.mock || requestDefaults().mock, request.mock?.selectedExampleId);
    app.collections.renderCollections();
    app.flowCanvas.updateFlowActions();
  }

  function readHttpFields() {
    const headers = app.auth.readHeaders();
    if (window.PostgirlCurl.isCurlCommand($('#url').value)) throw new Error('Paste a complete cURL command or enter a URL.');
    const query = state.linkedQuery === 'raw' ? [] : readPairRows('#queryRows', false);
    const timeout = Number($('#requestTimeout').value || 30000);
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 120000) throw new Error('Request timeout must be 1000–120000 milliseconds.');
    const bodyMode = $('#bodyMode').value;
    const bodyData = ['formdata', 'urlencoded'].includes(bodyMode) ? readPairRows('#bodyRows', true) : [];
    return { timeout, query, headers, bodyMode, bodyData };
  }

  function readGraphqlFields() {
    const query = $('#graphqlQuery').value;
    if (!query.trim()) return null;
    try {
      return { query, variables: JSON.parse($('#graphqlVariables').value || '{}') };
    } catch {
      throw new Error('GraphQL variables must be a JSON value.');
    }
  }

  function readGrpcFields() {
    const proto = $('#grpcProto').value;
    if ($('#method').value !== 'GRPC' && !proto.trim()) return null;
    try {
      return {
        service: $('#grpcService').value.trim(),
        method: $('#grpcMethod').value.trim(),
        proto,
        protoFiles: JSON.parse($('#grpcProtoDependencies').dataset.protoFiles || '[]'),
        message: JSON.parse($('#grpcMessage').value || '{}'),
        metadata: JSON.parse($('#grpcMetadata').value || '{}'),
        tls: $('#grpcTls').checked
      };
    } catch {
      throw new Error('gRPC message and metadata must be valid JSON.');
    }
  }

  function readRequest() {
    const { timeout, query, headers, bodyMode, bodyData } = readHttpFields();
    const authType = $('#authType').value;
    const values = [...document.querySelectorAll('#authFields [data-key]')].map((input) => ({ key: input.dataset.key, value: input.value }));
    const graphql = readGraphqlFields();
    const grpc = readGrpcFields();
    const mqtt = {
      clientId: $('#mqttClientId').value.trim(), username: $('#mqttUsername').value,
      password: $('#mqttPassword').value, topic: $('#mqttTopic').value.trim(),
      qos: Number($('#mqttQos').value), retain: $('#mqttRetain').checked, payload: $('#mqttPayload').value
    };
    const mock = app.mockEditor.readMockFields(state.currentRequest?.mock || requestDefaults().mock);
    return {
      id: state.selectedRequestId,
      name: $('#requestNameInput').value.trim() || $('#url').value.trim() || 'Request',
      method: $('#method').value,
      url: state.linkedQuery === 'edited' ? baseUrl() : $('#url').value.trim(),
      ...(state.linkedQuery ? { urlQueryLinked: true } : {}),
      timeout, followRedirects: $('#followRedirects').checked,
      query,
      headers,
      bodyMode,
      body: $('#body').value,
      bodyData,
      binaryBase64: $('#binaryFile').dataset.fileBase64 || '',
      binaryFilename: $('#binaryFile').dataset.fileName || '',
      binaryContentType: $('#binaryContentType').value.trim(),
      graphql,
      grpc,
      mqtt,
      auth: { type: authType, values },
      preRequest: $('#preRequest').value,
      tests: $('#tests').value,
      disableCookies: $('#disableCookies').checked,
      mock,
      ...(state.currentRequest?.importSource ? { importSource: structuredClone(state.currentRequest.importSource) } : {}),
      ...(state.currentRequest?.importAuthUnsupported ? { importAuthUnsupported: true, importAuthChanged: state.currentRequest.importAuthChanged === true } : {}),
      ...(state.currentRequest?.importAuthInherited ? { importAuthInherited: true, importAuthChanged: state.currentRequest.importAuthChanged === true } : {}),
      ...(state.currentRequest?.importBodyUnsupported ? { importBodyUnsupported: true, importBodyChanged: state.currentRequest.importBodyChanged === true } : {})
    };
  }

  function renderBodyMode() {
    const raw = $('#bodyMode').value === 'raw';
    const binary = $('#bodyMode').value === 'binary';
    $('#rawBodyFields').classList.toggle('hidden', !raw);
    $('#binaryBodyFields').classList.toggle('hidden', !binary);
    $('#formBodyFields').classList.toggle('hidden', raw || binary);
  }

  function renderPairRows(selector, entries, formData) {
    const root = $(selector); root.replaceChildren();
    const rows = entries?.length ? entries : [{ key: '', value: '', enabled: true, type: 'text' }];
    for (const entry of rows) root.append(createPairRow(entry, formData));
  }

  function createPairRow(entry, formData) {
    const row = document.createElement('div');
    row.className = `pair-row${formData ? ' form-pair-row' : ''}`;
    const key = document.createElement('input');
    key.dataset.pairKey = '';
    key.value = entry.key || '';
    key.placeholder = formData ? 'Key' : 'Parameter';
    let valueControl;
    let typeSelect;
    const makeValueControl = (type, saved = {}) => {
      const input = document.createElement('input');
      input.dataset.pairValue = '';
      if (type === 'file') {
        input.type = 'file'; input.dataset.fileBase64 = saved.fileBase64 || '';
        input.dataset.fileName = saved.filename || '';
        input.dataset.fileContentType = saved.contentType || '';
        input.title = saved.filename ? `Saved file: ${saved.filename} (choose again to replace)` : 'Choose a file';
        if (saved.filename) input.setAttribute('aria-label', `Saved file ${saved.filename}; choose a replacement`);
        input.addEventListener('change', async () => {
          const file = input.files?.[0]; if (!file) return;
          if (file.size > 10 * 1024 * 1024) { input.value = ''; return showError(new Error('Form-data files are limited to 10 MiB.')); }
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = '';
            for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            input.dataset.fileBase64 = btoa(binary);
            input.dataset.fileName = file.name;
            input.dataset.fileContentType = file.type || 'application/octet-stream';
            input.title = `Selected: ${file.name} (${formatBytes(file.size)})`;
          } catch (error) { showError(error); }
        });
      } else {
        input.type = 'text';
        input.value = saved.value || '';
        input.placeholder = 'Value';
      }
      return input;
    };
    if (formData) {
      typeSelect = document.createElement('select');
      typeSelect.dataset.formType = '';
      typeSelect.innerHTML = '<option value="text">Text</option><option value="file">File</option>';
      typeSelect.value = entry.type === 'file' ? 'file' : 'text';
      valueControl = makeValueControl(typeSelect.value, entry);
      typeSelect.addEventListener('change', () => {
        const previous = valueControl;
        const saved = typeSelect.value === 'file' ? { filename: '', fileBase64: '', contentType: '' } : { value: '' };
        const next = makeValueControl(typeSelect.value, saved);
        previous.replaceWith(next);
        valueControl = next;
      });
    } else valueControl = makeValueControl('text', { value: entry.value });
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.dataset.pairEnabled = '';
    enabled.checked = entry.enabled !== false;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'pair-remove';
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      const parent = row.parentElement;
      row.remove();
      if (!parent.children.length) parent.append(createPairRow({}, formData));
      parent.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    row.append(key);
    if (typeSelect) row.append(typeSelect);
    row.append(valueControl, enabled, remove);
    return row;
  }

  function readPairRows(selector, formData) {
    return [...$(`${selector}`).querySelectorAll('.pair-row')].map((row) => {
      const key = row.querySelector('[data-pair-key]').value;
      const value = row.querySelector('[data-pair-value]');
      const enabled = row.querySelector('[data-pair-enabled]').checked;
      if (formData && row.querySelector('[data-form-type]').value === 'file') {
        const filename = value.dataset.fileName || value.files?.[0]?.name || '';
        return { key, type: 'file', filename, contentType: value.dataset.fileContentType || '', fileBase64: value.dataset.fileBase64 || '', enabled };
      }
      return { key, value: value.value, type: 'text', enabled };
    }).filter((item) => item.key || item.value || item.filename);
  }

  async function saveRequest() {
    const tab = app.workbench.active;
    if (!tab || tab.saving || pasteCurl($('#url').value)) return;
    tab.saving = true;
    try {
      if (state.grpcProtoReadPromise) await state.grpcProtoReadPromise;
      if (tab !== app.workbench.active) return;
      const gitRevision = state.data.workspaceGit?.revision;
      if (tab.upstreamChanged && !await ask('Replace the synced request?', '', 'The saved request changed in Git while you were editing. Save this draft over the synced version?', { noInput: true, submitLabel: 'Replace' })) return;
      if (tab !== app.workbench.active) return;
      const request = readRequest();
      const revision = tab.revision;
      const folderId = $('#requestFolder').value || null;
      let collectionId = state.selectedCollectionId;
      if (!collectionId) {
        const name = await ask('Save request', 'My Collection', 'Create a collection for this request.');
        if (!name?.trim()) return;
        const collection = await api('/collections', { name: name.trim() });
        collectionId = collection.id;
      }
      const saved = await api('/requests', { collectionId, folderId, request, gitRevision });
      await app.refresh();
      app.workbench.commit(tab, saved, collectionId, revision);
      toast('Request saved locally');
    } catch (error) { showError(error); await app.workspaceGit.poll(); }
    finally { tab.saving = false; }
  }

  async function duplicateRequest() {
    if (!state.selectedRequestId || !state.selectedCollectionId) return;
    try {
      const collection = state.data?.collections.find((item) => item.id === state.selectedCollectionId);
      const source = collection && findCollectionItem(collection.items, state.selectedRequestId);
      if (!source) throw new Error('The saved request could not be found.');
      const request = structuredClone(source);
      const originalName = request.name || request.url || 'Request';
      delete request.id;
      request.name = `Copy of ${originalName}`.slice(0, 200);
      const saved = await api('/requests', {
        collectionId: state.selectedCollectionId,
        folderId: $('#requestFolder').value || null,
        request
      });
      await app.refresh();
      app.setRequest(saved, collection.id);
      toast('Request duplicated locally');
    } catch (error) { showError(error); }
  }

  function bindRequestFields() {
    renderBodyMode();
    $('#bodyMode').addEventListener('change', () => {
      if (state.currentRequest?.importBodyUnsupported) state.currentRequest.importBodyChanged = true;
      renderBodyMode();
    });
    $('#addQueryButton').addEventListener('click', () => $('#queryRows').append(createPairRow({}, false)));
    $('#addBodyFieldButton').addEventListener('click', () => $('#bodyRows').append(createPairRow({}, true)));
    $('#headerPreset').addEventListener('change', () => app.auth.renderHeaderPresets());
    $('#applyPreset').addEventListener('click', app.auth.applyHeaderPreset);
    $('#newPreset').addEventListener('click', () => app.auth.editHeaderPreset());
    $('#editPreset').addEventListener('click', () => app.auth.editHeaderPreset($('#headerPreset').value));
    $('#removePreset').addEventListener('click', app.auth.removeHeaderPreset);
    $('#presetCancel').addEventListener('click', app.auth.closeHeaderPreset);
    const markImportedAuthChanged = () => {
      if (state.currentRequest?.importAuthUnsupported || state.currentRequest?.importAuthInherited) state.currentRequest.importAuthChanged = true;
    };
    $('#authType').addEventListener('change', () => {
      markImportedAuthChanged();
      app.auth.renderAuthFields();
    });
    $('#authFields').addEventListener('input', markImportedAuthChanged);
    $('#authFields').addEventListener('change', markImportedAuthChanged);
    $('#binaryFile').addEventListener('change', async (event) => {
      const input = event.currentTarget;
      const file = input.files?.[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) { input.value = ''; return showError(new Error('Binary files are limited to 10 MiB.')); }
      try {
        const read = state.binaryRead = {};
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (read !== state.binaryRead) return;
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        input.dataset.fileBase64 = btoa(binary);
        input.dataset.fileName = file.name;
        input.dataset.fileContentType = file.type || 'application/octet-stream';
        $('#binaryFileName').textContent = `${file.name} (${formatBytes(file.size)})`;
        if (!$('#binaryContentType').value.trim()) $('#binaryContentType').value = input.dataset.fileContentType;
      } catch (error) { showError(error); }
    });
  }

  function bindGrpcDependencies() {
    $('#grpcProtoDependenciesButton').addEventListener('click', () => $('#grpcProtoDependencies').click());
    $('#grpcProtoDependenciesClear').addEventListener('click', () => {
      state.grpcProtoReadToken++; state.grpcProtoReadPromise = null;
      const input = $('#grpcProtoDependencies');
      input.value = '';
      input.dataset.protoFiles = '[]';
      $('#grpcProtoDependenciesStatus').textContent = 'No dependencies selected';
    });
    $('#grpcProtoDependencies').addEventListener('change', async (event) => {
      const input = event.currentTarget;
      const token = ++state.grpcProtoReadToken;
      const pending = (async () => {
        const files = [...(input.files || [])].filter((file) => /\.proto$/i.test(file.webkitRelativePath || file.name));
        if (files.length > 32) throw new Error('gRPC supports at most 32 imported proto files.');
        const rootBytes = new TextEncoder().encode($('#grpcProto').value).byteLength;
        if (rootBytes + files.reduce((sum, file) => sum + file.size, 0) > 1024 * 1024) throw new Error('Protocol definitions exceed 1 MiB total.');
        const protoFiles = await Promise.all(files.map(async (file) => ({
          path: file.webkitRelativePath || file.name,
          content: await file.text()
        })));
        if (token !== state.grpcProtoReadToken) return;
        const total = rootBytes + protoFiles.reduce((sum, file) => sum + new TextEncoder().encode(file.content).byteLength, 0);
        if (total > 1024 * 1024) throw new Error('Protocol definitions exceed 1 MiB total.');
        input.dataset.protoFiles = JSON.stringify(protoFiles);
        $('#grpcProtoDependenciesStatus').textContent = protoFiles.length ? `${protoFiles.length} dependency files selected` : 'No .proto files found in folder';
      })();
      state.grpcProtoReadPromise = pending;
      try { await pending; }
      catch (error) {
        if (token !== state.grpcProtoReadToken) return;
        input.dataset.protoFiles = '[]';
        $('#grpcProtoDependenciesStatus').textContent = 'No dependencies selected';
        showError(error);
      }
      finally { if (token === state.grpcProtoReadToken) state.grpcProtoReadPromise = null; }
    });
  }

  function bindRequestActions() {
    bindUrl();
    $('#saveButton').addEventListener('click', saveRequest);
    $('#codeSnippetButton').addEventListener('click', async () => {
      try {
        const request = readRequest();
        request.binaryBase64 = '';
        request.bodyData = (request.bodyData || []).map((field) => field.type === 'file' ? { ...field, fileBase64: '' } : field);
        const target = $('#codeSnippetTarget').value;
        const generated = await api('/codegen', { request, target });
        const label = $('#codeSnippetTarget').selectedOptions[0]?.textContent || generated.label;
        const notes = [`Generated locally for ${label}. Authentication values may appear in the snippet; review it before sharing.`, ...generated.warnings];
        const snippet = await ask(`${label} code snippet`, generated.snippet, notes.join('\n'), { multiline: true, submitLabel: 'Copy snippet', cancelLabel: 'Close' });
        if (snippet === null) return;
        await window.navigator.clipboard.writeText(snippet);
        toast(`${label.split(' · ')[0]} snippet copied`);
      } catch (error) { showError(error); }
    });
    $('#sendButton').addEventListener('click', app.connections.send);
    $('#socketSend').addEventListener('click', app.connections.sendSocketMessage);
    $('#socketMessage').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('#socketSend').click(); });
    $('#socketClose').addEventListener('click', () => app.connections.closeSocket());
    $('#mqttConnect').addEventListener('click', () => app.connections.connectMqtt().catch(showError));
    $('#mqttSubscribe').addEventListener('click', app.connections.subscribeMqtt);
    $('#mqttPublish').addEventListener('click', app.connections.publishMqtt);
    $('#mqttDisconnect').addEventListener('click', () => app.connections.closeMqtt());
  }

  app.editor = {
    pasteCurl, loadEditor, readRequest, renderBodyMode, renderPairRows, readPairRows,
    duplicateRequest, bindRequestFields, bindGrpcDependencies, bindRequestActions
  };
}
