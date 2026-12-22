const assert = require('node:assert/strict');
const { submitRunnerDialog } = require('./renderer-fixtures.cjs');
const { waitFor } = require('./helpers.cjs');

function previewImages(ui, doc) {
  ui.state.response = { headers: { 'content-type': 'image/png' }, bodyBase64: 'AQID', body: '', truncated: false };
  ui.renderResponseTab('preview');
  assert.equal(doc.querySelector('#responsePreview img').src, 'data:image/png;base64,AQID');
  ui.state.response = { headers: { 'content-type': 'image/svg+xml' }, body: '<svg xmlns="http://www.w3.org/2000/svg"><script>window.compromised=true</script><text>Safe SVG</text></svg>', truncated: false };
  ui.renderResponseTab('preview');
  const svgPreview = doc.querySelector('#responsePreview img');
  assert.equal(svgPreview.alt, 'HTTP response SVG image');
  assert.match(svgPreview.src, /^data:image\/svg\+xml;charset=utf-8,/);
  assert.equal(doc.querySelector('#responsePreview script'), null);
}

async function previewPdf(window, t, doc, ui) {
  const originalCanvasContext = window.HTMLCanvasElement.prototype.getContext;
  window.HTMLCanvasElement.prototype.getContext = () => ({});
  t.after(() => { window.HTMLCanvasElement.prototype.getContext = originalCanvasContext; });
  const renderedPdfPages = [];
  const pdfBytes = Buffer.from('%PDF-1.4\nunit-pdf\n%%EOF');
  const pdfjsStub = {
    GlobalWorkerOptions: {},
    getDocument(options) {
      assert.deepEqual([...options.data], [...pdfBytes]);
      assert.equal(options.cMapUrl, '/vendor/pdfjs/cmaps/');
      return { promise: Promise.resolve({
        numPages: 2,
        getPage: async (pageNumber) => ({
          getViewport: ({ scale }) => ({ width: 100 * scale, height: 140 * scale }),
          render: ({ viewport }) => { renderedPdfPages.push({ pageNumber, scale: viewport.width / 100 }); return { promise: Promise.resolve(), cancel() {} }; }
        }),
        destroy() {}
      }) };
    }
  };
  const pdfResponse = { bodyBase64: pdfBytes.toString('base64') };
  const pdfPreview = doc.querySelector('#responsePreview');
  await ui.renderPdfPreview(pdfResponse, pdfPreview, pdfjsStub);
  assert.equal(doc.querySelector('.pdf-page-status').textContent, 'Page 1 of 2');
  assert.deepEqual(renderedPdfPages.at(-1), { pageNumber: 1, scale: 1 });
  doc.querySelector('[aria-label="Next PDF page"]').click();
  await waitFor(() => renderedPdfPages.some((page) => page.pageNumber === 2), { label: 'PDF page navigation' });
  await waitFor(() => !doc.querySelector('[aria-label="Previous PDF page"]').disabled, { label: 'PDF page rendering completion' });
  doc.querySelector('[aria-label="Zoom in"]').click();
  await waitFor(() => renderedPdfPages.some((page) => page.pageNumber === 2 && page.scale === 1.25), { label: 'PDF zoom control' });
  await waitFor(() => !doc.querySelector('[aria-label="Zoom out"]').disabled, { label: 'PDF zoom rendering completion' });
  assert.equal(doc.querySelector('.pdf-page-status').textContent, 'Page 2 of 2');
  doc.querySelector('[aria-label="Zoom out"]').click();
  await waitFor(() => renderedPdfPages.some((page) => page.pageNumber === 2 && page.scale === 1), { label: 'PDF zoom out control' });
  await waitFor(() => !doc.querySelector('[aria-label="Previous PDF page"]').disabled, { label: 'PDF zoom out rendering completion' });
  doc.querySelector('[aria-label="Previous PDF page"]').click();
  await waitFor(() => renderedPdfPages.filter((page) => page.pageNumber === 1).length > 1, { label: 'PDF previous-page control' });
  const brokenPdfjs = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.reject(new Error('Invalid PDF structure')) }) };
  await ui.renderPdfPreview(pdfResponse, pdfPreview, brokenPdfjs);
  assert.match(doc.querySelector('.pdf-page-status').textContent, /Unable to open PDF: Invalid PDF structure/);
  await ui.renderPdfPreview({ bodyBase64: '' }, pdfPreview);
  assert.equal(doc.querySelector('.pdf-page-status').textContent, 'PDF bytes are unavailable for this response.');
  const emptyPdfjs = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 0 }) }) };
  await ui.renderPdfPreview(pdfResponse, pdfPreview, emptyPdfjs);
  assert.match(doc.querySelector('.pdf-page-status').textContent, /Unable to open PDF: The PDF has no pages/);
  const renderFailurePdfjs = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 100, height: 140 }), render: () => ({ promise: Promise.reject(new Error('Canvas failed')) }) }) }) }) };
  await ui.renderPdfPreview(pdfResponse, pdfPreview, renderFailurePdfjs);
  assert.match(doc.querySelector('.pdf-page-status').textContent, /Unable to render PDF page: Canvas failed/);
}

function previewHtml(ui, doc) {
  ui.state.response = { headers: { 'content-type': 'text/html' }, body: '<h1>Safe preview</h1><script>window.compromised=true</script>', truncated: false };
  ui.renderResponseTab('preview');
  const previewFrame = doc.querySelector('#responsePreview iframe');
  assert.equal(previewFrame.getAttribute('sandbox'), '');
  assert.match(previewFrame.srcdoc, /default-src 'none'/);
  assert.match(previewFrame.srcdoc, /Safe preview/);
  ui.state.response.truncated = true;
  ui.renderResponseTab('preview');
  assert.match(doc.querySelector('#responsePreview').textContent, /20 MiB display limit/);
}

function inspectJson(ui, doc, window) {
  const jsonBody = '{"unsafe":"<script>not executable</script>","nested":{"count":2},"items":[true,null]}';
  ui.state.response = { headers: { 'content-type': 'application/json' }, body: jsonBody, truncated: false };
  ui.state.responseViewMode = 'pretty'; ui.renderResponseTab('body');
  assert.equal(doc.querySelector('#responseBody').textContent, JSON.stringify(JSON.parse(jsonBody), null, 2));
  doc.querySelector('[data-body-mode="visualize"]').click();
  const jsonTree = doc.querySelector('#responseJsonTree');
  assert.equal(jsonTree.classList.contains('hidden'), false);
  assert.match(jsonTree.textContent, /nested: Object \(1\)/);
  assert.match(jsonTree.textContent, /Array \(2\)/);
  assert.match(jsonTree.textContent, /<script>not executable<\/script>/);
  assert.equal(jsonTree.querySelector('script'), null);
  assert.equal(doc.querySelector('#responseBody').classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#jsonTreeTools').classList.contains('hidden'), false);
  const jsonSearch = doc.querySelector('#jsonTreeSearch');
  jsonSearch.value = 'count'; jsonSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(jsonTree.querySelector('.json-string').closest('.json-tree-value').hidden, true);
  assert.ok([...jsonTree.querySelectorAll('.json-tree-value')].some((node) => !node.hidden && /count/.test(node.textContent)));
  doc.querySelector('#jsonTreeExpandAll').click();
  assert.ok([...jsonTree.querySelectorAll('details:not([hidden])')].every((node) => node.open));
  doc.querySelector('#jsonTreeCollapseAll').click();
  assert.ok([...jsonTree.querySelectorAll('details:not([hidden])')].every((node) => !node.open));
  jsonSearch.value = 'not-present'; jsonSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(jsonTree.textContent, /No matching JSON keys or values/);
  jsonSearch.value = ''; jsonSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
  doc.querySelector('[data-body-mode="raw"]').click();
  assert.equal(doc.querySelector('#responseBody').textContent, jsonBody);
  assert.equal(jsonTree.classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#jsonTreeTools').classList.contains('hidden'), true);
  doc.querySelector('[data-body-mode="pretty"]').click();
  assert.equal(doc.querySelector('#responseBody').textContent, JSON.stringify(JSON.parse(jsonBody), null, 2));
  const deep = {}; let deepCursor = deep;
  for (let index = 0; index < 52; index++) { deepCursor.child = {}; deepCursor = deepCursor.child; }
  ui.renderJsonTree(jsonTree, deep);
  assert.match(jsonTree.textContent, /Nested content omitted at depth limit/);
  ui.renderJsonTree(jsonTree, Array(1001).fill(0));
  assert.match(jsonTree.textContent, /Additional JSON nodes omitted for performance/);
}

function checkRequestValidation(doc, ui) {
  doc.querySelector('#headers').value = '[]';
  assert.throws(() => ui.readRequest(), /Headers must be a JSON object/);
  doc.querySelector('#headers').value = '{}';
  doc.querySelector('#graphqlQuery').value = 'query { hello }';
  doc.querySelector('#graphqlVariables').value = '{';
  assert.throws(() => ui.readRequest(), /GraphQL variables must be a JSON value/);
  doc.querySelector('#graphqlVariables').value = '{}';
  doc.querySelector('#method').value = 'GRPC';
  doc.querySelector('#grpcMessage').value = '{';
  assert.throws(() => ui.readRequest(), /gRPC message and metadata must be valid JSON/);
  doc.querySelector('#method').value = 'GET'; doc.querySelector('#graphqlQuery').value = '';
  doc.querySelector('#grpcMessage').value = '{}';

}

async function attachFiles(ui, doc, window) {
  ui.renderPairRows('#bodyRows', [{ key: 'upload', type: 'file', filename: 'saved.txt', fileBase64: 'c2F2ZWQ=', contentType: 'text/plain' }], true);
  assert.equal(ui.readPairRows('#bodyRows', true)[0].filename, 'saved.txt');
  const typeSelect = doc.querySelector('#bodyRows [data-form-type]');
  typeSelect.value = 'text'; typeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.querySelector('#bodyRows [data-pair-value]').type, 'text');
  typeSelect.value = 'file'; typeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.querySelector('#bodyRows [data-pair-value]').type, 'file');
  const fileInput = doc.querySelector('#bodyRows [data-pair-value]');
  Object.defineProperty(fileInput, 'files', { configurable: true, value: [{ size: 3, name: 'small.txt', type: 'text/plain', arrayBuffer: async () => Uint8Array.from([65, 66, 67]).buffer }] });
  fileInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => fileInput.dataset.fileBase64 === 'QUJD', { label: 'UI form file encoding' });
  assert.equal(ui.readPairRows('#bodyRows', true)[0].filename, 'small.txt');
  Object.defineProperty(fileInput, 'files', { configurable: true, value: [{ size: 10 * 1024 * 1024 + 1, name: 'large.bin', type: 'application/octet-stream', arrayBuffer: async () => new ArrayBuffer(0) }] });
  fileInput.dispatchEvent(new window.Event('change'));
  assert.match(doc.querySelector('#toast').textContent, /limited to 10 MiB/);

  doc.querySelector('#bodyMode').value = 'raw'; ui.renderBodyMode();
  assert.equal(doc.querySelector('#formBodyFields').classList.contains('hidden'), true);
  doc.querySelector('#bodyMode').value = 'formdata'; ui.renderBodyMode();
  assert.equal(doc.querySelector('#formBodyFields').classList.contains('hidden'), false);
  doc.querySelector('#bodyMode').value = 'binary'; ui.renderBodyMode();
  assert.equal(doc.querySelector('#formBodyFields').classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#binaryBodyFields').classList.contains('hidden'), false);
  const binaryInput = doc.querySelector('#binaryFile');
  Object.defineProperty(binaryInput, 'files', { configurable: true, value: [{ size: 3, name: 'payload.bin', type: 'application/x-test', arrayBuffer: async () => Uint8Array.from([0, 128, 255]).buffer }] });
  binaryInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => binaryInput.dataset.fileBase64 === 'AID/', { label: 'UI binary file encoding' });
  const binaryRequest = ui.readRequest();
  assert.equal(binaryRequest.binaryFilename, 'payload.bin');
  assert.equal(binaryRequest.binaryBase64, 'AID/');
  assert.equal(binaryRequest.binaryContentType, 'application/x-test');
}

async function loadRunnerData(ui, doc, window) {
  assert.deepEqual(structuredClone(ui.parseRunnerCsv('\uFEFFname,note\r\nAda,"hello, world"\r\nGrace,"said ""hi"""')), [
    { name: 'Ada', note: 'hello, world' }, { name: 'Grace', note: 'said "hi"' }
  ]);
  assert.deepEqual(structuredClone(ui.parseRunnerCsv('id,note\n1,"line one\nline two"')), [{ id: '1', note: 'line one\nline two' }]);
  assert.throws(() => ui.parseRunnerCsv('id,id\n1,2'), /non-empty and unique/);
  assert.throws(() => ui.parseRunnerCsv('id,note\n1,"unterminated'), /unterminated quoted field/);
  const runnerFile = doc.querySelector('#runnerDataFile');
  Object.defineProperty(runnerFile, 'files', { configurable: true, value: [{ name: 'users.csv', size: 28, text: async () => 'user,role\nada,admin\ngrace,reader' }] });
  runnerFile.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.runnerIterations?.length === 2, { label: 'runner CSV file import' });
  assert.deepEqual(structuredClone(ui.state.runnerIterations), [{ user: 'ada', role: 'admin' }, { user: 'grace', role: 'reader' }]);
  assert.equal(doc.querySelector('#runnerDataButton').textContent, 'users.csv');
  doc.querySelector('#runButton').click();
  await submitRunnerDialog(window, { delayMs: '0' });
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('Run complete · 2 iterations'), { label: 'CSV collection run UI' });
  assert.match(doc.querySelector('#responseBody').textContent, /iteration 1/);
  assert.match(doc.querySelector('#responseBody').textContent, /iteration 2/);
  const runSummaryBeforeCancel = doc.querySelector('#responseSummary').textContent;
  doc.querySelector('#runButton').click();
  await waitFor(() => !doc.querySelector('#runnerBackdrop').classList.contains('hidden'), { label: 'runner cancellation dialog' });
  doc.querySelector('#runnerCancel').click();
  assert.equal(doc.querySelector('#responseSummary').textContent, runSummaryBeforeCancel);
  doc.querySelector('#clearRunnerDataButton').click();
  assert.equal(ui.state.runnerIterations, null);
}

async function exerciseResponseAndBodyEditors({ doc, window, ui, t }) {
  previewImages(ui, doc);
  await previewPdf(window, t, doc, ui);
  previewHtml(ui, doc);
  inspectJson(ui, doc, window);
  checkRequestValidation(doc, ui);
  await attachFiles(ui, doc, window);
  await loadRunnerData(ui, doc, window);
}

module.exports = { exerciseResponseAndBodyEditors };
