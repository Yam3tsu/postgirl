'use strict';

{
  const app = window.Postgirl;
  const { $, state, requestDefaults, ask, showError } = app;

  function normalizeMock(mock) {
    const examples = Array.isArray(mock?.examples) && mock.examples.length
      ? structuredClone(mock.examples)
      : [{ id: 'default', name: 'Default', status: mock?.status || 200, headers: structuredClone(mock?.headers || { 'content-type': 'application/json' }), body: mock?.body || '' }];
    const selected = examples.find((item) => item.id === mock?.selectedExampleId) || examples[0];
    return { ...selected, examples, selectedExampleId: selected.id };
  }

  function renderMockFields(mock, selectedId) {
    const normalized = normalizeMock(mock);
    const selected = normalized.examples.find((item) => item.id === selectedId) || normalized.examples.find((item) => item.id === normalized.selectedExampleId) || normalized.examples[0];
    const select = $('#mockExampleSelect');
    select.replaceChildren();
    for (const example of normalized.examples) {
      const option = document.createElement('option');
      option.value = example.id;
      option.textContent = example.name || 'Example';
      select.append(option);
    }
    select.value = selected.id; state.currentMockExampleId = selected.id;
    $('#mockMatch').value = JSON.stringify(mock?.match || {}, null, 2);
    $('#mockStatus').value = selected.status || 200;
    $('#mockHeaders').value = JSON.stringify(selected.headers || {}, null, 2);
    $('#mockBody').value = selected.body || '';
    $('#deleteMockExampleButton').disabled = normalized.examples.length <= 1;
    if (state.currentRequest?.id) {
      const direct = `${location.origin}/mock/${state.currentRequest.id}?example=${encodeURIComponent(selected.id)}`;
      const collectionBase = state.selectedCollectionId ? `${location.origin}/mock/collection/${state.selectedCollectionId}/` : '';
      $('#mockUrl').textContent = `Direct example: ${direct}${collectionBase ? `\nMatch routes: ${collectionBase}<saved path> (use the saved method)` : ''}`;
    } else $('#mockUrl').textContent = 'Save this request to get a local mock URL.';
  }

  function readMockHeaders() {
    let headers;
    try { headers = JSON.parse($('#mockHeaders').value || '{}'); }
    catch { throw new Error('Mock headers must be a JSON object.'); }
    if (!headers || Array.isArray(headers) || typeof headers !== 'object') throw new Error('Mock headers must be a JSON object.');
    return headers;
  }

  function validateJsonPaths(match) {
    if (match.jsonPath != null && (!match.jsonPath || Array.isArray(match.jsonPath) || typeof match.jsonPath !== 'object'
      || Object.entries(match.jsonPath).some(([path, value]) => {
        const scalar = (item) => item === null || typeof item !== 'object';
        const operatorRule = value && typeof value === 'object' && !Array.isArray(value)
          && Object.keys(value).length === 1 && ['all', 'none'].includes(Object.keys(value)[0])
          && scalar(value[Object.keys(value)[0]]);
        return path.length > 256
          || !/^\$(?:\.[A-Za-z_$][\w$-]*|\[(?:\d{1,6}|\*)\])+$/.test(path)
          || (!scalar(value) && !operatorRule);
      }))) {
      throw new Error('Mock JSONPath rules must use $.property, [index], or [*] paths with scalar values or a single {all:value}/{none:value} operator.');
    }
  }

  function validateRegex(match) {
    if (match.regex != null) {
      const regex = match.regex;
      if (!regex || Array.isArray(regex) || typeof regex !== 'object'
        || Object.keys(regex).some((key) => !['headers', 'body'].includes(key))) {
        throw new Error('Mock regex rules support headers and body.');
      }
      if (regex.headers != null && (!regex.headers || Array.isArray(regex.headers) || typeof regex.headers !== 'object'
        || Object.values(regex.headers).some((pattern) => !window.PostgirlMockRegex.isSafeMockRegexSource(pattern)))) {
        throw new Error('Mock header regex rules must use safe patterns up to 256 characters.');
      }
      if (Object.hasOwn(regex, 'body') && !window.PostgirlMockRegex.isSafeMockRegexSource(regex.body)) {
        throw new Error('Mock body regex must use a safe pattern up to 256 characters.');
      }
    }
  }

  function readMockFields(mock) {
    const normalized = normalizeMock(mock);
    const exampleId = state.currentMockExampleId || normalized.selectedExampleId;
    const active = normalized.examples.find((item) => item.id === exampleId) || normalized.examples[0];
    const headers = readMockHeaders();
    let match;
    try { match = JSON.parse($('#mockMatch').value || '{}'); }
    catch { throw new Error('Mock match rules must be valid JSON.'); }
    if (!match || Array.isArray(match) || typeof match !== 'object') throw new Error('Mock match rules must be a JSON object.');
    if (match.headers != null && (!match.headers || Array.isArray(match.headers) || typeof match.headers !== 'object'
      || Object.values(match.headers).some((value) => typeof value !== 'string'))) throw new Error('Mock header match rules must map header names to string values.');
    validateJsonPaths(match);
    validateRegex(match);
    if (Object.keys(match).some((key) => !['headers', 'body', 'jsonPath', 'regex'].includes(key))) throw new Error('Mock match rules support headers, body, jsonPath, and regex.');
    const updated = { ...active, status: Number($('#mockStatus').value) || 200, headers, body: $('#mockBody').value };
    const examples = normalized.examples.map((item) => item.id === active.id ? updated : item);
    return { ...updated, examples, selectedExampleId: active.id, match };
  }

  async function addMockExample() {
    try {
      const request = state.currentRequest || requestDefaults();
      const mock = readMockFields(request.mock || requestDefaults().mock);
      const name = await ask('New response example', `Example ${mock.examples.length + 1}`);
      if (!name?.trim()) return;
      const example = {
        id: globalThis.crypto?.randomUUID?.() || `example-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        name: name.trim(), status: 200, headers: { 'content-type': 'application/json' }, body: ''
      };
      mock.examples.push(example);
      request.mock = { ...example, examples: mock.examples, selectedExampleId: example.id, match: mock.match };
      state.currentRequest = request;
      renderMockFields(request.mock, example.id);
    } catch (error) { showError(error); }
  }

  function deleteMockExample() {
    try {
      const request = state.currentRequest || requestDefaults();
      const mock = readMockFields(request.mock || requestDefaults().mock);
      if (mock.examples.length <= 1) return;
      const examples = mock.examples.filter((item) => item.id !== state.currentMockExampleId);
      const selected = examples[0];
      request.mock = { ...selected, examples, selectedExampleId: selected.id, match: mock.match };
      state.currentRequest = request;
      renderMockFields(request.mock, selected.id);
    } catch (error) { showError(error); }
  }

  function bindMockExamples() {
    $('#mockExampleSelect').addEventListener('change', (event) => {
      try {
        const request = state.currentRequest || requestDefaults();
        request.mock = readMockFields(request.mock || requestDefaults().mock);
        state.currentRequest = request;
        renderMockFields(request.mock, event.target.value);
      } catch (error) { event.target.value = state.currentMockExampleId || ''; showError(error); }
    });
    $('#addMockExampleButton').addEventListener('click', addMockExample);
    $('#deleteMockExampleButton').addEventListener('click', deleteMockExample);
  }

  app.mockEditor = { renderMockFields, readMockFields, deleteMockExample, bindMockExamples };
}
