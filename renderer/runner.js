'use strict';

{
  const app = window.Postgirl;
  const {
    $, state, api, toast, ask, allRequests, validateRunnerIterations, showError, downloadJson,
    bindDataFile
  } = app;

  function exportRunnerReport() {
    const report = state.lastRunnerReport;
    if (!report) return toast('Run a collection before exporting a report');
    const collectionName = String(report.collection || 'collection').replace(/[^\w.-]+/g, '_');
    const stamp = String(report.createdAt || new Date().toISOString()).replace(/[:.]/g, '-');
    downloadJson(`${collectionName}_run_${stamp}.json`, report);
  }

  function configureRunner(collection) {
    return new Promise((resolve) => {
      const backdrop = $('#runnerBackdrop');
      const form = $('#runnerForm');
      const list = $('#runnerRequestList');
      const requests = allRequests(collection);
      list.replaceChildren();
      for (const request of requests) {
        const row = document.createElement('div'); row.className = 'runner-row';
        const label = document.createElement('label');
        label.className = 'runner-request';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.dataset.requestId = request.id;
        const method = document.createElement('span');
        method.className = `method-tag ${String(request.method || '').toLowerCase()}`;
        method.textContent = request.method || '';
        const name = document.createElement('span');
        name.textContent = request.displayPath || request.name || 'Unnamed request';
        name.title = request.url || '';
        label.append(checkbox, method, name);
        const order = document.createElement('div');
        order.className = 'runner-order';
        const move = (direction, glyph, title) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'runner-order-button';
          button.textContent = glyph;
          button.title = title;
          button.setAttribute('aria-label', title);
          button.dataset.runnerAction = direction;
          button.addEventListener('click', () => {
            if (direction === 'move-up' && row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
            if (direction === 'move-down' && row.nextElementSibling) list.insertBefore(row.nextElementSibling, row);
            updateRunnerOrder();
          });
          return button;
        };
        order.append(move('move-up', '↑', `Move ${request.name} up`), move('move-down', '↓', `Move ${request.name} down`));
        row.append(label, order); list.append(row);
      }
      const updateRunnerOrder = () => {
        const rows = [...list.querySelectorAll('.runner-row')];
        rows.forEach((row, index) => {
          row.querySelector('[data-runner-action="move-up"]').disabled = index === 0;
          row.querySelector('[data-runner-action="move-down"]').disabled = index === rows.length - 1;
        });
      };
      updateRunnerOrder();
      const selectAll = $('#runnerSelectAll');
      selectAll.checked = requests.length > 0;
      selectAll.indeterminate = false;
      $('#runnerDelay').value = '0';
      $('#runnerStopOnFailure').checked = false;
      backdrop.classList.remove('hidden');
      const finish = (value) => {
        backdrop.classList.add('hidden');
        form.removeEventListener('submit', submit);
        $('#runnerCancel').removeEventListener('click', cancel);
        selectAll.removeEventListener('change', toggleAll);
        list.removeEventListener('change', updateSelectAll);
        resolve(value);
      };
      const submit = (event) => {
        event.preventDefault();
        const requestIds = [...list.querySelectorAll('[data-request-id]:checked')].map((input) => input.dataset.requestId);
        const delayMs = Number($('#runnerDelay').value);
        if (!requestIds.length) return showError(new Error('Select at least one saved request to run.'));
        if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) return showError(new Error('Runner delay must be an integer from 0 to 30000 milliseconds.'));
        finish({ requestIds, delayMs, stopOnFailure: $('#runnerStopOnFailure').checked });
      };
      const cancel = () => finish(null);
      const toggleAll = () => {
        for (const checkbox of list.querySelectorAll('[data-request-id]')) checkbox.checked = selectAll.checked;
        selectAll.indeterminate = false;
      };
      const updateSelectAll = () => {
        const checks = [...list.querySelectorAll('[data-request-id]')];
        const checkedCount = checks.filter((checkbox) => checkbox.checked).length;
        selectAll.checked = checks.length > 0 && checkedCount === checks.length;
        selectAll.indeterminate = checkedCount > 0 && checkedCount < checks.length;
      };
      form.addEventListener('submit', submit);
      $('#runnerCancel').addEventListener('click', cancel);
      selectAll.addEventListener('change', toggleAll);
      list.addEventListener('change', updateSelectAll);
    });
  }

  async function runCollection() {
    if (!state.selectedCollectionId) return showError(new Error('Select or create a collection first.'));
    $('#exportRunnerReportButton').classList.add('hidden');
    state.lastRunnerReport = null;
    try {
      let iterations = state.runnerIterations ? structuredClone(state.runnerIterations) : null;
      if (!iterations) {
        const raw = await ask('Collection runner', '[]', 'Enter an optional JSON array of flat iteration data objects, or load a CSV/JSON file first. Use [] for one run with the current environment. Maximum: 100 rows.', { submitLabel: 'Run' });
        if (raw == null) return;
        try { iterations = validateRunnerIterations(JSON.parse(raw)); }
        catch (error) { throw new Error(error.message === 'Runner data supports up to 100 flat rows.' ? error.message : 'Enter a JSON array with at most 100 flat data objects.', { cause: error }); }
      }
      if (!iterations.length) iterations = [{}];
      const collection = state.data.collections.find((item) => item.id === state.selectedCollectionId);
      const options = await configureRunner(collection);
      if (!options) return;
      const started = await api('/run', { collectionId: state.selectedCollectionId, environmentId: $('#environmentSelect').value, iterations, ...options, background: true });
      state.runnerRunId = started.runId; state.runnerJobStatus = started.status;
      $('#runnerProgressBackdrop').classList.remove('hidden');
      renderRunnerProgress(started);
      await pollRunnerJob(started.runId);
    } catch (error) { showError(error); }
  }

  function runnerLines(results) {
    return results.map((item) => {
      const status = item.error ? 'ERROR' : item.skipped ? 'SKIP' : item.code;
      const time = item.responseTime == null ? '' : ` · ${item.responseTime} ms`;
      const lines = [`${status}  iteration ${item.iteration} · ${item.name}${time}`];
      if (item.error || item.warning) lines.push('  ' + (item.error || item.warning));
      for (const test of item.tests || []) {
        lines.push(`  ${test.skipped ? 'SKIP' : test.passed ? 'PASS' : 'FAIL'} ${test.name}${test.error ? ': ' + test.error : ''}`);
      }
      return lines.join('\n');
    }).join('\n\n');
  }

  async function openRunnerHistory() {
    const list = $('#runnerHistoryList');
    list.replaceChildren();
    $('#runnerHistoryBackdrop').classList.remove('hidden');
    $('#runnerHistoryClose').focus();
    try {
      const { runs } = await api('/runner/runs');
      if (!runs.length) list.textContent = 'No saved collection runs.';
      for (const run of runs) {
        const row = document.createElement('article');
        row.className = 'performance-history-row';
        const details = document.createElement('div');
        details.className = 'performance-history-details';
        const title = document.createElement('strong');
        const collection = state.data.collections.find((item) => item.id === run.collectionId);
        title.textContent = `${collection?.name || 'Deleted collection'} · ${run.status} · ${new Date(run.createdAt).toLocaleString()}`;
        const counts = document.createElement('span');
        counts.textContent = `${run.completedRequests} steps · ${run.skipped} skipped · ${run.errors} errors · ${run.iterationsCompleted}/${run.iterations} iterations`;
        const tests = document.createElement('span');
        tests.textContent = `Tests · ${run.tests.passed} passed · ${run.tests.failed} failed · ${run.tests.skipped} skipped`;
        const statuses = document.createElement('span');
        statuses.className = 'muted';
        statuses.textContent = Object.entries(run.statuses).map(([code, count]) => `HTTP ${code} × ${count}`).join(' · ');
        details.append(title, counts, tests, statuses);
        const download = document.createElement('button');
        download.className = 'quiet';
        download.textContent = 'Export';
        download.onclick = () => downloadJson(`run-${run.id}.json`, run);
        const remove = document.createElement('button');
        remove.className = 'quiet';
        remove.textContent = 'Delete';
        remove.onclick = async () => {
          try {
            await api('/runner/runs/' + encodeURIComponent(run.id), undefined, 'DELETE');
            await openRunnerHistory();
          } catch (error) { showError(error); }
        };
        row.append(details, download, remove); list.append(row);
      }
    } catch (error) { list.textContent = error.message; }
  }

  function renderRunnerProgress(job) {
    state.runnerJobStatus = job.status;
    const total = Math.max(1, Number(job.totalRequests) || 0);
    $('#runnerProgress').max = total;
    $('#runnerProgress').value = Math.min(Number(job.completedRequests) || 0, total);
    $('#runnerProgressSummary').textContent = `${job.status} · ${job.completedRequests || 0}/${job.totalRequests || 0} requests`;
    if (job.results?.some((row) => Object.hasOwn(row, 'nextRequestId'))) {
      $('#runnerProgress').removeAttribute('value');
      $('#runnerProgressSummary').textContent = `${job.status} · ${job.completedRequests} steps · script-controlled order`;
    }
    $('#runnerProgressOutput').textContent = runnerLines(job.results || []) || 'Waiting for the first response…';
    const paused = job.status === 'paused';
    $('#runnerPauseButton').textContent = paused ? 'Resume' : 'Pause';
    $('#runnerPauseButton').disabled = !['running', 'paused'].includes(job.status);
    $('#runnerStopButton').disabled = !['running', 'paused'].includes(job.status);
  }

  async function controlRunner(action) {
    if (!state.runnerRunId) return;
    try {
      const job = await api(`/run/${state.runnerRunId}/${action}`, {}, 'POST');
      renderRunnerProgress(job);
    } catch (error) { showError(error); }
  }

  async function pollRunnerJob(runId) {
    while (state.runnerRunId === runId) {
      const job = await api(`/run/${runId}`);
      renderRunnerProgress(job);
      if (['completed', 'stopped', 'failed'].includes(job.status)) {
        state.runnerRunId = null;
        const report = { ...job, ...(job.report || {}), status: job.status, selectedRequestIds: job.selectedRequestIds || [], createdAt: new Date().toISOString() };
        state.lastRunnerReport = report;
        $('#exportRunnerReportButton').classList.remove('hidden');
        const lines = runnerLines(job.results);
        $('#responseSummary').textContent = job.status === 'completed'
          ? `Run complete · ${report.iterationsCompleted ?? job.iterations} iterations · ${job.results.length} requests`
          : job.status === 'stopped' ? `Run stopped · ${job.completedRequests}/${job.totalRequests} requests${report.stopReason ? ' · ' + report.stopReason : ''}`
            : `Run failed · ${job.error || 'Unknown error'}`;
        app.response.showResponseText(lines || 'This collection has no saved requests.');
        $('#responseMeta').textContent = job.collection;
        $('#testResults').replaceChildren();
        $('#runnerProgressBackdrop').classList.add('hidden');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  function bindRunner() {
    $('#runnerHistoryButton').addEventListener('click', openRunnerHistory);
    $('#runnerHistoryClose').addEventListener('click', () => $('#runnerHistoryBackdrop').classList.add('hidden'));
    $('#runButton').addEventListener('click', runCollection);
    $('#runnerPauseButton').addEventListener('click', () => controlRunner(state.runnerJobStatus === 'paused' ? 'resume' : 'pause'));
    $('#runnerStopButton').addEventListener('click', () => controlRunner('stop'));
    $('#runnerDataButton').addEventListener('click', () => $('#runnerDataFile').click());
    bindDataFile($('#runnerDataFile'), 'Runner', (rows, name) => {
      state.runnerIterations = rows;
      $('#runnerDataButton').textContent = name;
      $('#runnerDataButton').title = `${rows.length} runner rows loaded`;
      $('#clearRunnerDataButton').classList.remove('hidden');
    });
    $('#clearRunnerDataButton').addEventListener('click', () => {
      state.runnerIterations = null;
      $('#runnerDataFile').value = '';
      $('#runnerDataButton').textContent = 'Load runner data';
      $('#runnerDataButton').title = '';
      $('#clearRunnerDataButton').classList.add('hidden');
    });
    $('#exportRunnerReportButton').addEventListener('click', exportRunnerReport);
  }

  app.runner = { bindRunner };
}
