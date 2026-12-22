'use strict';

{
  const $ = (selector) => document.querySelector(selector);
  const state = {
    data: null, selectedCollectionId: null, selectedFolderId: null, selectedRequestId: null,
    selectedFlowId: null, flowCanvasOpen: false, openApiImportContent: null, graphqlImportContent: null,
    performanceResolver: null, performanceIterations: null, performanceDataName: '',
    selectedMcpServerId: null, mcpEditingServerId: null, mcpCatalog: null,
    currentRequest: null, currentMockExampleId: null,
    runnerIterations: null, runnerRunId: null, runnerJobStatus: null, lastRunnerReport: null,
    response: null, responseViewMode: 'pretty', socket: null, socketPoll: null,
    mqttConnectionId: null, mqttPoll: null, grpcProtoReadPromise: null, grpcProtoReadToken: 0,
    cookies: []
  };

  function requestDefaults() {
    return {
      id: null, name: 'New request', method: 'GET', url: '', query: [], headers: {},
      bodyMode: 'raw', body: '', bodyData: [], graphql: null, grpc: null, mqtt: null,
      auth: { type: 'none', values: [] }, preRequest: '', tests: '', disableCookies: false,
      mock: { status: 200, headers: { 'content-type': 'application/json' }, body: '' }
    };
  }

  async function api(path, body, method = body ? 'POST' : 'GET', signal) {
    const response = await fetch(`/api${path}`, {
      method, signal,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  }

  function toast(message) {
    const node = $('#toast');
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove('show'), 2400);
  }

  function ask(title, initial = '', message = '', options = {}) {
    return new Promise((resolve) => {
      const backdrop = $('#dialogBackdrop');
      const input = $('#dialogInput');
      const textarea = $('#dialogTextarea');
      $('#dialogTitle').textContent = title;
      $('#dialogMessage').textContent = message;
      $('#dialogSubmit').textContent = options.submitLabel || 'Continue';
      $('#dialogCancel').textContent = options.cancelLabel || 'Cancel';
      input.type = options.inputType === 'password' ? 'password' : 'text';
      input.autocomplete = options.inputType === 'password' ? 'new-password' : 'off';
      input.value = options.multiline ? '' : initial;
      input.placeholder = options.placeholder || '';
      textarea.value = options.multiline ? initial : '';
      textarea.placeholder = options.placeholder || '';
      input.classList.toggle('hidden', options.noInput === true || options.multiline === true);
      textarea.classList.toggle('hidden', options.noInput === true || options.multiline !== true);
      backdrop.classList.remove('hidden');
      const finish = (value) => {
        backdrop.classList.add('hidden');
        $('#dialogForm').removeEventListener('submit', submit);
        $('#dialogCancel').removeEventListener('click', cancel);
        if (options.inputType === 'password') input.value = '';
        resolve(value);
      };
      const submit = (event) => { event.preventDefault(); finish(options.noInput ? true : options.multiline ? textarea.value : input.value); };
      const cancel = () => finish(options.noInput ? false : null);
      $('#dialogForm').addEventListener('submit', submit);
      $('#dialogCancel').addEventListener('click', cancel);
      if (!options.noInput) setTimeout(() => (options.multiline ? textarea : input).focus(), 0);
    });
  }

  function allRequests(collection) {
    const out = [];
    function walk(items, path = [], folderId = null) {
      for (const item of items || []) {
        if (Array.isArray(item.item)) walk(item.item, [...path, item.name], item.id);
        else out.push({ ...item, folderId, displayPath: [...path, item.name].filter(Boolean).join(' / ') });
      }
    }
    walk(collection?.items);
    return out;
  }

  const { validateRunnerIterations, parseRunnerDataFile } = window.PostgirlRunnerData;
  const { variableScope } = window.PostgirlExchange;

  function findCollectionItem(items, itemId) {
    for (const item of items || []) {
      if (item.id === itemId) return item;
      if (Array.isArray(item.item)) {
        const found = findCollectionItem(item.item, itemId);
        if (found) return found;
      }
    }
    return null;
  }

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function showError(error) { toast(error?.message || String(error)); }

  function formatBytes(bytes) { return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(2)} MB`; }
  function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function downloadJson(filename, value) {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  function bindDataFile(input, label, onLoad) {
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        if (file.size > 10 * 1024 * 1024) throw new Error(`${label} data files are limited to 10 MiB.`);
        const rows = parseRunnerDataFile(file.name, await file.text());
        onLoad(rows, file.name);
        toast(`Loaded ${rows.length} ${label.toLowerCase()} data rows`);
      } catch (error) {
        input.value = '';
        showError(error);
      }
    });
  }

  window.Postgirl = {
    $, state, requestDefaults, api, toast, ask, allRequests, validateRunnerIterations, variableScope,
    findCollectionItem, pause, showError, formatBytes, escapeHtml, downloadJson, bindDataFile
  };
}
