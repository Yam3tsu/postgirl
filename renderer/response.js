'use strict';

{
  const app = window.Postgirl;
  const { $, state, toast, formatBytes, escapeHtml } = app;

  let pdfjsPromise = null;
  let activePdfPreview = null;

  function* jsonKeys(value) {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) yield String(index);
    } else {
      for (const key in value) {
        if (Object.hasOwn(value, key)) yield key;
      }
    }
  }

  function renderJsonTree(container, value) {
    container.replaceChildren();
    let nodeCount = 0; let limitShown = false;
    const append = (parent, key, child, depth) => {
      if (nodeCount >= 1000) {
        if (!limitShown) {
          const limit = document.createElement('div');
          limit.className = 'json-tree-limit';
          limit.textContent = 'Additional JSON nodes omitted for performance.';
          parent.append(limit);
          limitShown = true;
        }
        return;
      }
      nodeCount++;
      const keyLabel = key === null ? '' : `${key}: `;
      if (child && typeof child === 'object') {
        const size = Array.isArray(child) ? child.length : Object.keys(child).length;
        const details = document.createElement('details');
        details.className = 'json-tree-node';
        details.open = depth === 0;
        const summary = document.createElement('summary');
        summary.textContent = `${keyLabel}${Array.isArray(child) ? `Array (${size})` : `Object (${size})`}`;
        details.append(summary);
        if (depth >= 48) {
          const limit = document.createElement('div');
          limit.className = 'json-tree-limit';
          limit.textContent = 'Nested content omitted at depth limit.';
          details.append(limit);
        } else {
          const children = document.createElement('div');
          children.className = 'json-tree-children';
          for (const childKey of jsonKeys(child)) {
            if (nodeCount >= 1000) {
              append(children, childKey, null, depth + 1);
              break;
            }
            append(children, childKey, child[childKey], depth + 1);
          }
          details.append(children);
        }
        parent.append(details);
        return;
      }
      const row = document.createElement('div');
      row.className = 'json-tree-value';
      const label = document.createElement('span');
      label.className = 'json-tree-key';
      label.textContent = keyLabel;
      const rendered = document.createElement('span');
      rendered.className = child === null ? 'json-null' : `json-${typeof child}`;
      rendered.textContent = JSON.stringify(child);
      row.append(label, rendered); parent.append(row);
    };
    append(container, null, value, 0);
  }

  function filterJsonTree(container, query) {
    const search = String(query || '').trim().toLowerCase();
    container.querySelector('.json-tree-search-empty')?.remove();
    const rows = [...container.querySelectorAll('.json-tree-value')];
    const limits = [...container.querySelectorAll('.json-tree-limit')];
    if (!search) {
      for (const node of [...rows, ...limits, ...container.querySelectorAll('details')]) node.hidden = false;
      return;
    }
    for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(search);
    for (const limit of limits) limit.hidden = !limit.textContent.toLowerCase().includes(search);
    const details = [...container.querySelectorAll('details')];
    for (const node of details.reverse()) {
      const summary = node.querySelector(':scope > summary');
      const summaryMatches = summary?.textContent.toLowerCase().includes(search) || false;
      const descendantMatches = [...node.querySelectorAll('.json-tree-value, .json-tree-limit, details')]
        .some((child) => child !== node && !child.hidden);
      node.hidden = !summaryMatches && !descendantMatches;
      if (!node.hidden) node.open = true;
    }
    if ([...container.querySelectorAll('details')].every((node) => node.hidden)) {
      const empty = document.createElement('div');
      empty.className = 'json-tree-search-empty';
      empty.textContent = 'No matching JSON keys or values.';
      container.append(empty);
    }
  }

  function disposePdfPreview() {
    const active = activePdfPreview;
    activePdfPreview = null;
    if (!active) return;
    active.renderTask?.cancel?.();
    active.loadingTask?.destroy?.();
    active.document?.destroy?.();
  }

  function decodeBase64Bytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  function createPdfControls(preview) {
    const container = document.createElement('section');
    container.className = 'pdf-preview';
    const toolbar = document.createElement('div');
    toolbar.className = 'pdf-toolbar';
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.textContent = 'Previous';
    previous.setAttribute('aria-label', 'Previous PDF page');
    const pageStatus = document.createElement('span');
    pageStatus.className = 'pdf-page-status';
    pageStatus.setAttribute('role', 'status');
    pageStatus.textContent = 'Loading PDF…';
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = 'Next';
    next.setAttribute('aria-label', 'Next PDF page');
    const zoomOut = document.createElement('button');
    zoomOut.type = 'button';
    zoomOut.textContent = '−';
    zoomOut.setAttribute('aria-label', 'Zoom out');
    const zoomLabel = document.createElement('span');
    zoomLabel.className = 'pdf-zoom';
    const zoomIn = document.createElement('button');
    zoomIn.type = 'button';
    zoomIn.textContent = '+';
    zoomIn.setAttribute('aria-label', 'Zoom in');
    toolbar.append(previous, pageStatus, next, zoomOut, zoomLabel, zoomIn);
    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'pdf-canvas-wrap';
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page';
    canvas.setAttribute('aria-label', 'PDF page');
    canvasWrap.append(canvas);
    container.append(toolbar, canvasWrap);
    preview.append(container);
    return { pageStatus, previous, next, zoomOut, zoomIn, zoomLabel, canvas };
  }

  async function renderPdfPreview(response, preview, pdfjs = null) {
    disposePdfPreview();
    preview.replaceChildren();
    const { pageStatus, previous, next, zoomOut, zoomIn, zoomLabel, canvas } = createPdfControls(preview);
    if (!response.bodyBase64) {
      pageStatus.textContent = 'PDF bytes are unavailable for this response.';
      previous.disabled = next.disabled = zoomOut.disabled = zoomIn.disabled = true;
      return;
    }

    let currentPage = 1;
    let scale = 1;
    let renderTask = null;
    let loadingTask = null;
    let pdfDocument = null;
    let rendering = false;
    let renderError = null;
    const active = { get renderTask() { return renderTask; }, get loadingTask() { return loadingTask; }, get document() { return pdfDocument; } };
    activePdfPreview = active;
    const updateControls = () => {
      previous.disabled = rendering || currentPage <= 1;
      next.disabled = rendering || !pdfDocument || currentPage >= pdfDocument.numPages;
      zoomOut.disabled = rendering || scale <= 0.5;
      zoomIn.disabled = rendering || scale >= 3;
      zoomLabel.textContent = `${Math.round(scale * 100)}%`;
      if (pdfDocument) pageStatus.textContent = renderError || `Page ${currentPage} of ${pdfDocument.numPages}`;
    };
    const renderPage = async () => {
      if (!pdfDocument || activePdfPreview !== active) return;
      rendering = true; renderError = null; updateControls();
      renderTask?.cancel?.();
      try {
        const page = await pdfDocument.getPage(currentPage);
        if (activePdfPreview !== active) return;
        const viewport = page.getViewport({ scale });
        const ratio = Math.min(Math.max(Number(window.devicePixelRatio) || 1, 1), 2);
        canvas.width = Math.ceil(viewport.width * ratio);
        canvas.height = Math.ceil(viewport.height * ratio);
        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas rendering is unavailable.');
        renderTask = page.render({ canvas, canvasContext: context, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
        await renderTask.promise;
      } catch (error) {
        if (error?.name !== 'RenderingCancelledException' && activePdfPreview === active) renderError = `Unable to render PDF page: ${error.message}`;
      } finally {
        if (activePdfPreview === active) { rendering = false; updateControls(); }
      }
    };
    previous.addEventListener('click', () => { if (currentPage > 1 && !rendering) { currentPage--; void renderPage(); } });
    next.addEventListener('click', () => { if (pdfDocument && currentPage < pdfDocument.numPages && !rendering) { currentPage++; void renderPage(); } });
    zoomOut.addEventListener('click', () => { if (scale > 0.5 && !rendering) { scale = Math.max(0.5, Math.round((scale - 0.25) * 100) / 100); void renderPage(); } });
    zoomIn.addEventListener('click', () => { if (scale < 3 && !rendering) { scale = Math.min(3, Math.round((scale + 0.25) * 100) / 100); void renderPage(); } });
    try {
      if (!pdfjs) {
        if (!pdfjsPromise) pdfjsPromise = import('/vendor/pdfjs/legacy/build/pdf.min.mjs').catch((error) => { pdfjsPromise = null; throw error; });
        pdfjs = await pdfjsPromise;
      }
      if (activePdfPreview !== active) return;
      pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/legacy/build/pdf.worker.min.mjs';
      loadingTask = pdfjs.getDocument({
        data: decodeBase64Bytes(response.bodyBase64),
        cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true,
        standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
        wasmUrl: '/vendor/pdfjs/wasm/'
      });
      pdfDocument = await loadingTask.promise;
      if (!Number.isInteger(pdfDocument.numPages) || pdfDocument.numPages < 1) throw new Error('The PDF has no pages.');
      if (activePdfPreview !== active) { pdfDocument.destroy?.(); return; }
      updateControls(); await renderPage();
    } catch (error) {
      if (activePdfPreview === active) {
        pageStatus.textContent = `Unable to open PDF: ${error.message}`;
        previous.disabled = next.disabled = zoomOut.disabled = zoomIn.disabled = true;
      }
    }
  }

  function renderPreview(preview, response) {
    preview.replaceChildren();
    const message = document.createElement('p');
    message.className = 'hint-block';
    if (!response) { message.textContent = 'Send an HTTP request to preview its response.'; preview.append(message); return; }
    if (response.truncated) { message.textContent = 'Preview is unavailable because the response exceeds the 20 MiB display limit.'; preview.append(message); return; }
    const contentType = String(response.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (/^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/.test(contentType) && response.bodyBase64) {
      const image = document.createElement('img');
      image.alt = 'HTTP response image';
      image.src = `data:${contentType};base64,${response.bodyBase64}`;
      preview.append(image);
      return;
    }
    if (contentType === 'image/svg+xml' && response.body) {
      const image = document.createElement('img');
      image.alt = 'HTTP response SVG image';
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(response.body)}`;
      preview.append(image);
      return;
    }
    if (contentType === 'application/pdf') { void renderPdfPreview(response, preview).catch((error) => { preview.textContent = `Unable to open PDF: ${error.message}`; }); return; }
    if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
      const frame = document.createElement('iframe');
      frame.title = 'Sandboxed HTML response preview';
      frame.setAttribute('sandbox', '');
      frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:"></head><body>${response.body || ''}</body></html>`;
      preview.append(frame); return;
    }
    message.textContent = `Preview is not available for ${contentType || 'this response type'}.`;
    preview.append(message); return;
  }

  function renderBody(response, modes, tree, treeTools, body) {
    const original = response?.body || '';
    let parsed; let isJson = false;
    if (original) { try { parsed = JSON.parse(original); isJson = parsed !== null && typeof parsed === 'object'; } catch {} }
    if (isJson) {
      modes.classList.remove('hidden');
      for (const button of modes.querySelectorAll('[data-body-mode]')) button.classList.toggle('active', button.dataset.bodyMode === state.responseViewMode);
      if (state.responseViewMode === 'visualize') {
        renderJsonTree(tree, parsed);
        filterJsonTree(tree, $('#jsonTreeSearch').value);
        treeTools.classList.remove('hidden');
        tree.classList.remove('hidden');
        body.classList.add('hidden');
        return;
      }
      tree.classList.add('hidden'); body.classList.remove('hidden');
      body.textContent = state.responseViewMode === 'raw' ? original : JSON.stringify(parsed, null, 2);
      return;
    }
    state.responseViewMode = 'pretty';
    tree.classList.add('hidden');
    body.classList.remove('hidden');
    body.textContent = original || (response ? '(empty response)' : body.textContent || 'No response yet');
  }

  function renderResponseTab(tab = 'body') {
    $('#responseBody').classList.remove('empty-response');
    if (tab !== 'preview') disposePdfPreview();
    const response = state.response;
    for (const button of document.querySelectorAll('[data-response-tab]')) button.classList.toggle('active', button.dataset.responseTab === tab);
    const body = $('#responseBody');
    const tests = $('#testResults');
    const preview = $('#responsePreview');
    const modes = $('#responseBodyModes');
    const tree = $('#responseJsonTree');
    const treeTools = $('#jsonTreeTools');
    body.classList.toggle('hidden', tab === 'tests' || tab === 'preview' || (tab === 'body' && state.responseViewMode === 'visualize'));
    tests.classList.toggle('hidden', tab !== 'tests');
    preview.classList.toggle('hidden', tab !== 'preview');
    modes.classList.add('hidden');
    treeTools.classList.add('hidden');
    if (tab !== 'body') tree.classList.add('hidden');
    if (tab === 'tests') return;
    if (tab === 'preview') {
      return renderPreview(preview, response);
    }
    if (tab === 'headers') {
      body.textContent = response?.headers ? JSON.stringify(response.headers, null, 2) : '(no HTTP response headers)';
      return;
    }
    if (tab === 'cookies') {
      const cookies = response?.cookies || [];
      body.textContent = cookies.length ? cookies.join('\n') : '(no response cookies)';
      return;
    }
    return renderBody(response, modes, tree, treeTools, body);
  }

  function showResponseText(text) {
    $('#responseBody').classList.remove('empty-response');
    $('#performanceBreakdown').classList.add('hidden');
    state.response = null;
    state.responseViewMode = 'pretty';
    $('#responseBodyModes').classList.add('hidden');
    $('#jsonTreeTools').classList.add('hidden');
    $('#responseJsonTree').classList.add('hidden');
    $('#responseBody').classList.remove('hidden');
    $('#testResults').classList.add('hidden');
    $('#responsePreview').classList.add('hidden');
    $('#responseBody').textContent = text;
    for (const button of document.querySelectorAll('[data-response-tab]')) button.classList.toggle('active', button.dataset.responseTab === 'body');
  }

  function showResult(result) {
    disposePdfPreview();
    $('#jsonTreeSearch').value = '';
    $('#testResults').replaceChildren();
    $('#responseMeta').textContent = '';
    if (!result) {
      $('#responseSummary').textContent = 'No response yet';
      showResponseText('Send the request to see the response');
      $('#responseBody').classList.add('empty-response');
      return;
    }
    if (result.cancelled) {
      $('#responseSummary').textContent = 'Request cancelled';
      showResponseText('Request cancelled');
      return;
    }
    $('#performanceBreakdown').classList.add('hidden');
    state.response = result;
    $('#responseSummary').textContent = `${result.status || result.error || ''} · ${result.responseTime ?? 0} ms · ${formatBytes(result.size || 0)}`;
    $('#responseMeta').innerHTML = result.error
      ? `<span class="status-error">${escapeHtml(result.error)}</span>`
      : `<span class="${result.ok ? 'status-ok' : 'status-error'}">${result.code} ${escapeHtml(result.status)}</span> · ${result.truncated ? 'first 20 MB shown · ' : ''}${escapeHtml(result.url || '')}`;
    $('#testResults').replaceChildren(...(result.tests || []).map((test) => {
      const row = document.createElement('div');
      row.className = `test-row${test.passed ? '' : ' fail'}`;
      row.textContent = `${test.skipped ? 'SKIP' : test.passed ? '✓' : '×'} ${test.name}${test.error ? ` — ${test.error}` : ''}`;
      return row;
    }));
    if (result.historyWarning || result.cookieJarWarning) toast([result.historyWarning, result.cookieJarWarning].filter(Boolean).join(' '));
    if (result.skipped) {
      $('#responseSummary').textContent = 'Request skipped';
      $('#responseMeta').textContent = '';
      showResponseText('The pre-request script skipped this request.');
    } else renderResponseTab('body');
  }

  function bindResponse() {
    document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
      if (tab.dataset.responseTab) { renderResponseTab(tab.dataset.responseTab); return; }
      document.querySelectorAll('[data-tab]').forEach((node) => node.classList.toggle('active', node === tab));
      document.querySelectorAll('.tab-panel').forEach((node) => node.classList.toggle('hidden', node.dataset.panel !== tab.dataset.tab));
    }));
    document.querySelectorAll('[data-body-mode]').forEach((button) => button.addEventListener('click', () => {
      state.responseViewMode = button.dataset.bodyMode;
      renderResponseTab('body');
    }));
    $('#copyResponseButton').addEventListener('click', () => navigator.clipboard.writeText($('#responseBody').textContent).then(() => toast('Response copied')));
    $('#jsonTreeSearch').addEventListener('input', (event) => filterJsonTree($('#responseJsonTree'), event.target.value));
    $('#jsonTreeExpandAll').addEventListener('click', () => $('#responseJsonTree').querySelectorAll('details:not([hidden])').forEach((node) => { node.open = true; }));
    $('#jsonTreeCollapseAll').addEventListener('click', () => $('#responseJsonTree').querySelectorAll('details:not([hidden])').forEach((node) => { node.open = false; }));
  }

  app.response = { renderJsonTree, renderPdfPreview, renderResponseTab, showResponseText, showResult, bindResponse };
}
