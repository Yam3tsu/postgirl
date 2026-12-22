'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, allRequests, showError, bindDataFile } = app;

  const loadProfileDefaults = {
    fixed: [{ id: 'initial', percent: 0, users: 'max' }, { id: 'final', percent: 100, users: 'max' }],
    'ramp-up': [{ id: 'initial', percent: 0, users: 0 }, { id: 'rampLeadStart', percent: 10, users: 1 }, { id: 'rampLeadEnd', percent: 90, users: 'max' }, { id: 'final', percent: 100, users: 'max' }],
    spike: [{ id: 'initial', percent: 0, users: 1 }, { id: 'spikeStart', percent: 25, users: 1 }, { id: 'spikePeak', percent: 30, users: 'max' }, { id: 'spikeEnd', percent: 40, users: 1 }, { id: 'final', percent: 100, users: 1 }],
    peak: [{ id: 'initial', percent: 0, users: 1 }, { id: 'rampLeadStart', percent: 15, users: 1 }, { id: 'rampLeadEnd', percent: 40, users: 'max' }, { id: 'rampDownStart', percent: 60, users: 'max' }, { id: 'rampDownEnd', percent: 90, users: 1 }, { id: 'final', percent: 100, users: 1 }]
  };

  function renderPerformancePointEditor(preserve = false) {
    const list = $('#performancePointList');
    const previous = new Map([...list.querySelectorAll('[data-point-id]')].map((row) => [row.dataset.pointId, {
      percent: Number(row.querySelector('[data-point-percent]').value), users: Number(row.querySelector('[data-point-users]').value), maxBound: row.dataset.maxBound === 'true'
    }]));
    const type = $('#performanceProfileType').value;
    const maxUsers = Number($('#performanceMaxUsers').value) || 1;
    list.replaceChildren();
    for (const point of loadProfileDefaults[type]) {
      const prior = preserve ? previous.get(point.id) : null;
      const row = document.createElement('div');
      row.className = 'performance-point-row';
      row.dataset.pointId = point.id;
      row.dataset.maxBound = prior ? String(prior.maxBound) : String(point.users === 'max');
      const name = document.createElement('span'); name.textContent = point.id;
      const percent = document.createElement('input');
      percent.type = 'number';
      percent.min = '0';
      percent.max = '100';
      percent.step = '0.1';
      percent.value = String(prior?.percent ?? point.percent);
      percent.dataset.pointPercent = '';
      percent.setAttribute('aria-label', `${point.id} time percentage`);
      const users = document.createElement('input');
      users.type = 'number';
      users.min = '0';
      users.max = String(maxUsers);
      users.step = '1';
      users.value = String(prior?.maxBound ? maxUsers : prior?.users ?? (point.users === 'max' ? maxUsers : point.users));
      users.dataset.pointUsers = '';
      users.setAttribute('aria-label', `${point.id} virtual users`);
      users.addEventListener('input', () => { row.dataset.maxBound = 'false'; });
      row.append(name, percent, users); list.append(row);
    }
  }

  function readPerformanceOptions() {
    const concurrency = Number($('#performanceMaxUsers').value);
    const seconds = Number($('#performanceDuration').value);
    const profileType = $('#performanceProfileType').value;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) throw new Error('Maximum virtual users must be an integer from 1 to 100.');
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 30) throw new Error('Duration must be between 1 and 30 seconds.');
    const durationMs = Math.round(seconds * 1000);
    const rows = [...$('#performancePointList').querySelectorAll('[data-point-id]')];
    const points = rows.map((row) => ({
      id: row.dataset.pointId,
      percent: Number(row.querySelector('[data-point-percent]').value),
      virtualUsers: Number(row.querySelector('[data-point-users]').value)
    }));
    if (points.some((point) => !Number.isFinite(point.percent) || point.percent < 0 || point.percent > 100 || !Number.isInteger(point.virtualUsers) || point.virtualUsers < 0 || point.virtualUsers > concurrency)) {
      throw new Error('Control point times must be 0–100% and virtual users must be integers within the configured maximum.');
    }
    if (points[0]?.percent !== 0 || points.at(-1)?.percent !== 100 || points.some((point, index) => index > 0 && point.percent <= points[index - 1].percent)) {
      throw new Error('Control point times must increase from 0% to 100%.');
    }
    let requestIds;
    if ($('#performanceScope').value === 'collection') {
      requestIds = [...document.querySelectorAll('#performanceRequests input:checked')].map((checkbox) => checkbox.value);
      if (!requestIds.length || requestIds.length > 100) throw new Error('Choose between 1 and 100 saved HTTP requests.');
    }
    const datasetDistribution = $('#performanceDatasetDistribution').value;
    if (!['ordered', 'random', 'sequential', 'round-robin'].includes(datasetDistribution)) throw new Error('Choose a valid performance data distribution.');
    return {
      concurrency, durationMs, profileType, datasetDistribution, ...(requestIds ? { requestIds } : {}),
      iterations: state.performanceIterations ? structuredClone(state.performanceIterations) : [],
      controlPoints: points.map(({ id, percent, virtualUsers }) => ({ id, timeMs: Math.round(durationMs * percent / 100), virtualUsers }))
    };
  }

  function updatePerformanceDatasetStatus() {
    const loaded = Array.isArray(state.performanceIterations);
    $('#performanceDataSummary').textContent = loaded
      ? `${state.performanceDataName || 'Dataset'} · ${state.performanceIterations.length} row(s) loaded (max 100).`
      : 'No dataset loaded; the saved request uses current Collection and Environment values.';
    $('#performanceClearDataButton').classList.toggle('hidden', !loaded);
    $('#performanceDataButton').textContent = state.performanceDataName || 'Load JSON/CSV data';
  }

  function finishPerformanceDialog(options) {
    const resolve = state.performanceResolver;
    if (!resolve) return;
    state.performanceResolver = null;
    $('#performanceBackdrop').classList.add('hidden');
    resolve(options);
  }

  function askPerformanceOptions() {
    const list = $('#performanceRequests');
    const scope = $('#performanceScope');
    scope.value = 'editor';
    list.classList.add('hidden');
    list.replaceChildren();
    const collection = state.data.collections.find((item) => item.id === state.selectedCollectionId);
    for (const request of allRequests(collection)) {
      if (!request.url || !request.method || ['GRPC', 'WEBSOCKET', 'MQTT'].includes(request.method)) continue;
      const label = document.createElement('label');
      label.className = 'runner-select-all';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = request.id;
      checkbox.checked = request.id === state.selectedRequestId;
      label.append(checkbox, request.method + ' · ' + request.displayPath);
      list.append(label);
    }
    scope.options[1].disabled = !list.childElementCount;
    scope.onchange = () => list.classList.toggle('hidden', scope.value !== 'collection');
    renderPerformancePointEditor();
    updatePerformanceDatasetStatus();
    $('#performanceBackdrop').classList.remove('hidden');
    $('#performanceMaxUsers').focus();
    return new Promise((resolve) => { state.performanceResolver = resolve; });
  }

  async function performanceRun() {
    try {
      const options = await askPerformanceOptions();
      if (!options) return;
      const request = options.requestIds ? {} : { ...app.editor.readRequest(), folderId: state.selectedFolderId };
      if (!options.requestIds && !request.url) throw new Error('Enter a request URL first.');
      $('#performanceButton').disabled = true;
      $('#performanceButton').textContent = 'Running…';
      const report = await api('/performance', { request: { ...request, collectionId: state.selectedCollectionId, environmentId: $('#environmentSelect').value }, ...options });
      displayPerformanceReport(report);
    } catch (error) { showError(error); }
    finally { $('#performanceButton').disabled = false; $('#performanceButton').textContent = 'Performance'; }
  }

  function displayPerformanceReport(report) {
    $('#responseSummary').textContent = `Performance run complete · ${report.profileType} · ${report.total} requests · ${report.datasetRows || 0} data rows`;
    const metrics = report.systemMetricsSummary || {};
    const mb = (bytes) => Math.round((Number(bytes) || 0) / (1024 * 1024));
    $('#responseMeta').textContent = `${report.requestsPerSecond} requests/sec · ${report.averageMs} ms average · p50 ${report.p50Ms} · p95 ${report.p95Ms} · p99 ${report.p99Ms} ms · ${report.datasetRows || 0} data rows (${report.datasetDistribution || 'ordered'}) · System CPU avg/peak ${metrics.averageSystemCpuPercent || 0}/${metrics.peakSystemCpuPercent || 0}% · process CPU ${metrics.averageProcessCpuPercent || 0}/${metrics.peakProcessCpuPercent || 0}% · system memory peak ${metrics.peakSystemMemoryUsedPercent || 0}% · app RSS peak ${mb(metrics.peakProcessRssBytes)} MiB`;
    app.response.showResponseText(JSON.stringify(report, null, 2));
    $('#testResults').replaceChildren();
    const container = $('#performanceBreakdown');
    container.replaceChildren();
    if (!report.byRequest?.length) return;
    const table = document.createElement('table');
    table.className = 'performance-comparison-table';
    const heading = table.createTHead().insertRow();
    for (const title of ['Request', 'HTTP', 'Errors', 'Skipped', 'Tests failed', 'Avg ms', 'p95 ms', 'p99 ms']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = title;
      heading.append(cell);
    }
    const rows = table.createTBody();
    for (const item of report.byRequest) {
      const row = rows.insertRow();
      const statuses = Object.entries(item.statuses).map(([code, count]) => code + ' × ' + count).join(', ');
      for (const value of [item.method + ' ' + item.name, statuses || '—', item.failed, item.skipped, item.tests.failed, item.averageMs, item.p95Ms, item.p99Ms]) {
        row.insertCell().textContent = String(value);
      }
    }
    container.append(table); container.classList.remove('hidden');
  }

  async function renderPerformanceHistory() {
    const list = $('#performanceHistoryList');
    const status = $('#performanceHistoryStatus');
    list.replaceChildren(); status.textContent = 'Loading saved reports…';
    try {
      const { runs } = await api('/performance/runs');
      list.replaceChildren();
      $('#performanceComparison').classList.add('hidden');
      status.textContent = runs.length ? `${runs.length} saved run${runs.length === 1 ? '' : 's'} · newest first` : 'No saved performance runs.';
      for (const run of runs) {
        const row = document.createElement('article');
        row.className = 'performance-history-row';
        const selector = document.createElement('input');
        selector.type = 'checkbox';
        selector.className = 'performance-run-selector';
        selector.dataset.runId = run.id;
        selector.setAttribute('aria-label', `Select ${run.method} ${run.requestName} for comparison`);
        const details = document.createElement('div');
        details.className = 'performance-history-details';
        const title = document.createElement('strong');
        title.textContent = `${run.method} · ${run.requestName}`;
        const date = document.createElement('small');
        const parsedDate = Date.parse(run.createdAt);
        date.textContent = Number.isFinite(parsedDate) ? new Date(parsedDate).toLocaleString() : String(run.createdAt || 'Unknown date');
        const metrics = document.createElement('small');
        metrics.textContent = `${run.report.profileType} · ${run.report.total} requests · ${run.report.requestsPerSecond} requests/sec · p95 ${run.report.p95Ms} ms`;
        details.append(title, date, metrics);
        const actions = document.createElement('div');
        actions.className = 'performance-history-actions';
        const view = document.createElement('button');
        view.type = 'button';
        view.textContent = 'View report';
        view.addEventListener('click', () => {
          $('#performanceHistoryBackdrop').classList.add('hidden');
          displayPerformanceReport(run.report);
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'quiet';
        remove.textContent = 'Delete';
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try { await api(`/performance/runs/${encodeURIComponent(run.id)}`, undefined, 'DELETE'); await renderPerformanceHistory(); }
          catch (error) { remove.disabled = false; showError(error); }
        });
        actions.append(view, remove);
        row.append(selector, details, actions);
        list.append(row);
      }
      updatePerformanceComparisonSelection();
    } catch (error) {
      list.replaceChildren();
      status.textContent = 'Could not load saved performance runs.';
      updatePerformanceComparisonSelection();
      showError(error);
    }
  }

  function updatePerformanceComparisonSelection() {
    const selected = [...document.querySelectorAll('.performance-run-selector:checked')];
    const button = $('#performanceCompareButton');
    button.disabled = selected.length < 2 || selected.length > 5;
    button.textContent = `Compare selected${selected.length ? ` (${selected.length})` : ''}`;
    $('#performanceCompareSelection').textContent = selected.length > 5
      ? 'Choose at most five reports.'
      : selected.length < 2 ? 'Select 2–5 reports to compare.' : `${selected.length} reports selected.`;
  }

  async function compareSelectedPerformanceRuns() {
    const runIds = [...document.querySelectorAll('.performance-run-selector:checked')].map((checkbox) => checkbox.dataset.runId);
    try {
      const comparison = await api('/performance/runs/compare', { runIds });
      window.PostgirlPerformanceCharts.renderPerformanceComparison(comparison);
    } catch (error) { showError(error); }
  }

  async function openPerformanceHistory() {
    $('#performanceHistoryBackdrop').classList.remove('hidden');
    $('#performanceHistoryClose').focus();
    await renderPerformanceHistory();
  }

  function bindPerformance() {
    $('#performanceProfileType').addEventListener('change', () => renderPerformancePointEditor());
    $('#performanceMaxUsers').addEventListener('input', () => renderPerformancePointEditor(true));
    $('#performanceCancel').addEventListener('click', () => finishPerformanceDialog(null));
    $('#performanceBackdrop').addEventListener('click', (event) => { if (event.target === event.currentTarget) finishPerformanceDialog(null); });
    $('#performanceDataButton').addEventListener('click', () => { $('#performanceDataFile').value = ''; $('#performanceDataFile').click(); });
    bindDataFile($('#performanceDataFile'), 'Performance', (rows, name) => {
      state.performanceIterations = rows;
      state.performanceDataName = name;
      updatePerformanceDatasetStatus();
    });
    $('#performanceClearDataButton').addEventListener('click', () => {
      state.performanceIterations = null;
      state.performanceDataName = '';
      $('#performanceDataFile').value = '';
      updatePerformanceDatasetStatus();
    });
    $('#performanceForm').addEventListener('submit', (event) => {
      event.preventDefault();
      try { finishPerformanceDialog(readPerformanceOptions()); }
      catch (error) { showError(error); }
    });
    $('#performanceButton').addEventListener('click', performanceRun);
    $('#performanceHistoryButton').addEventListener('click', openPerformanceHistory);
    $('#performanceHistoryList').addEventListener('change', (event) => { if (event.target.matches('.performance-run-selector')) updatePerformanceComparisonSelection(); });
    $('#performanceCompareButton').addEventListener('click', compareSelectedPerformanceRuns);
    $('#performanceComparisonClose').addEventListener('click', () => $('#performanceComparison').classList.add('hidden'));
    $('#performanceHistoryClose').addEventListener('click', () => $('#performanceHistoryBackdrop').classList.add('hidden'));
    $('#performanceHistoryBackdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) $('#performanceHistoryBackdrop').classList.add('hidden');
    });
  }

  app.performance = { bindPerformance };
}
