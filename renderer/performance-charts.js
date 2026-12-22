(() => {
  const $ = selector => document.querySelector(selector);

  function formatComparisonMetric(value, unit) {
    if (!Number.isFinite(value)) return '—';
    const digits = unit === 'MiB' ? 1 : unit === 'ms' || unit === 'req/s' || unit === '%' ? 2 : 0;
    const formatted = Number(value.toFixed(digits)).toLocaleString();
    return unit ? `${formatted} ${unit}` : formatted;
  }

  function comparisonSvgElement(name, attributes = {}) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    return element;
  }

  function renderPerformanceComparisonChart(container, runs, { title, seriesKey, valueKey, unit = '', transform = (value) => value }) {
    const section = document.createElement('section'); section.className = 'performance-comparison-chart';
    const heading = document.createElement('h4'); heading.textContent = title; section.append(heading);
    const svg = comparisonSvgElement('svg', { viewBox: '0 0 720 220', role: 'img', 'aria-label': title });
    const height = 220; const left = 48; const right = 704; const top = 18; const bottom = 178;
    const maxTime = Math.max(1, ...runs.map((run) => run.durationMs));
    const allValues = runs.flatMap((run) => (run[seriesKey] || []).map((point) => transform(point[valueKey])).filter(Number.isFinite));
    const maxValue = Math.max(1, ...allValues);
    for (let tick = 0; tick <= 2; tick++) {
      const ratio = tick / 2; const y = bottom - ratio * (bottom - top);
      svg.append(comparisonSvgElement('line', { x1: left, y1: y, x2: right, y2: y, class: 'comparison-grid-line' }));
      const label = comparisonSvgElement('text', { x: left - 7, y: y + 4, 'text-anchor': 'end' });
      label.textContent = `${Math.round(maxValue * ratio * 100) / 100}${unit}`; svg.append(label);
    }
    svg.append(comparisonSvgElement('line', { x1: left, y1: top, x2: left, y2: bottom, class: 'comparison-axis-line' }));
    svg.append(comparisonSvgElement('line', { x1: left, y1: bottom, x2: right, y2: bottom, class: 'comparison-axis-line' }));
    const colors = ['#ff8a3d', '#65b7ff', '#9ad46a', '#d58cff', '#ffc856'];
    const legend = document.createElement('div'); legend.className = 'performance-comparison-legend';
    runs.forEach((run, index) => {
      const points = run[seriesKey] || [];
      let hasMove = false;
      const pathData = points.map((point) => {
        const value = transform(point[valueKey]);
        if (!Number.isFinite(value)) return '';
        const x = left + Math.min(maxTime, Math.max(0, point.elapsedMs)) / maxTime * (right - left);
        const y = bottom - Math.max(0, value) / maxValue * (bottom - top);
        const command = hasMove ? 'L' : 'M'; hasMove = true;
        return `${command}${x.toFixed(1)},${y.toFixed(1)}`;
      }).filter(Boolean).join(' ');
      if (pathData) svg.append(comparisonSvgElement('path', { d: pathData, stroke: colors[index % colors.length], class: 'comparison-series', 'data-run-id': run.id }));
      const item = document.createElement('span'); item.className = 'performance-comparison-legend-item';
      const swatch = document.createElement('i'); swatch.style.backgroundColor = colors[index % colors.length];
      const label = document.createElement('span'); label.textContent = run.label;
      item.append(swatch, label); legend.append(item);
    });
    const xLabel = comparisonSvgElement('text', { x: (left + right) / 2, y: height - 10, 'text-anchor': 'middle' });
    xLabel.textContent = 'Elapsed time (ms)'; svg.append(xLabel);
    section.append(svg, legend); container.append(section);
  }

  function renderPerformanceComparison(comparison) {
    const panel = $('#performanceComparison');
    const tableRoot = $('#performanceComparisonMetrics');
    const charts = $('#performanceComparisonCharts');
    tableRoot.replaceChildren(); charts.replaceChildren();
    const table = document.createElement('table'); table.className = 'performance-comparison-table';
    const head = document.createElement('thead'); const headerRow = document.createElement('tr');
    const metricHeader = document.createElement('th'); metricHeader.textContent = 'Metric'; headerRow.append(metricHeader);
    for (const run of comparison.runs) { const cell = document.createElement('th'); cell.textContent = run.label; cell.title = run.label; headerRow.append(cell); }
    head.append(headerRow); table.append(head);
    const body = document.createElement('tbody');
    for (const metric of comparison.metricDefinitions) {
      const row = document.createElement('tr'); const name = document.createElement('th'); name.scope = 'row'; name.textContent = metric.label; row.append(name);
      for (const run of comparison.runs) { const cell = document.createElement('td'); cell.textContent = formatComparisonMetric(run.metrics[metric.key], metric.unit); row.append(cell); }
      body.append(row);
    }
    table.append(body); tableRoot.append(table);
    renderPerformanceComparisonChart(charts, comparison.runs, { title: 'Active virtual users', seriesKey: 'virtualUsers', valueKey: 'activeVirtualUsers', unit: ' users' });
    renderPerformanceComparisonChart(charts, comparison.runs, { title: 'System CPU', seriesKey: 'systemMetrics', valueKey: 'systemCpuPercent', unit: '%' });
    renderPerformanceComparisonChart(charts, comparison.runs, { title: 'Application RSS', seriesKey: 'systemMetrics', valueKey: 'processRssBytes', unit: ' MiB', transform: (value) => value / (1024 * 1024) });
    $('#performanceComparisonTitle').textContent = `Run comparison · ${comparison.runs.length} reports`;
    panel.classList.remove('hidden');
  }

  window.PostgirlPerformanceCharts = { renderPerformanceComparison };
})();
