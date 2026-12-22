'use strict';

{
  const app = window.Postgirl;
  const { state, allRequests, showError } = app;

  function flowGraphPositions(graph) {
    const start = graph.nodes.find((node) => node.type === 'start');
    const outgoing = new Map(graph.nodes.map((node) => [node.id, []]));
    for (const connection of graph.connections) outgoing.get(connection.from.nodeId)?.push(connection.to.nodeId);
    const levels = new Map([[start?.id, 0]]);
    const queue = start ? [start.id] : [];
    while (queue.length) {
      const id = queue.shift();
      for (const next of outgoing.get(id) || []) {
        if (!levels.has(next)) { levels.set(next, levels.get(id) + 1); queue.push(next); }
      }
    }
    const rowByLevel = new Map();
    const positions = new Map();
    for (const node of graph.nodes) {
      const level = levels.get(node.id) ?? 0;
      const row = rowByLevel.get(level) || 0;
      rowByLevel.set(level, row + 1);
      positions.set(node.id, { level, row });
    }
    return { positions, width: Math.max(1, ...[...positions.values()].map((item) => item.level + 1)) * 340, height: Math.max(1, ...[...rowByLevel.values()]) * 260 };
  }

  function flowGraphRequestSelect(flow, node) {
    const select = document.createElement('select');
    select.className = 'flow-graph-request-select';
    select.setAttribute('aria-label', `Request for graph node ${node.id}`);
    for (const collection of state.data?.collections || []) {
      for (const request of allRequests(collection)) {
        const option = document.createElement('option');
        option.value = app.flowCanvas.flowReferenceKey({ collectionId: collection.id, requestId: request.id });
        option.textContent = `${collection.name} / ${request.method} ${request.name}`;
        select.append(option);
      }
    }
    select.value = app.flowCanvas.flowReferenceKey(node);
    select.addEventListener('change', () => {
      if (!select.value) return;
      const [collectionId, requestId] = select.value.split(':').map(decodeURIComponent);
      const graph = structuredClone(flow.graph);
      const target = graph.nodes.find((item) => item.id === node.id);
      target.collectionId = collectionId; target.requestId = requestId;
      app.flows.saveFlowGraph(flow, graph);
    });
    return select;
  }

  function flowGraphConditionEditor(flow, node) {
    const editor = document.createElement('div');
    editor.className = 'flow-graph-condition-editor';
    const kind = document.createElement('select');
    kind.className = 'flow-graph-condition-kind';
    kind.setAttribute('aria-label', `Condition type for graph node ${node.id}`);
    for (const [value, label] of [['statusClass', 'Status class'], ['jsonPathEquals', 'JSONPath equals'], ['expression', 'Expression']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      kind.append(option);
    }
    kind.value = node.condition?.kind || 'statusClass';
    kind.addEventListener('change', () => app.flows.updateFlowGraphCondition(flow, node.id, kind.value === 'statusClass'
      ? { kind: 'statusClass', value: '2xx' }
      : kind.value === 'jsonPathEquals' ? { kind: 'jsonPathEquals', path: '$.ok', value: true }
        : { kind: 'expression', expression: 'response.status >= 200 && response.status < 300' }));
    editor.append(kind);
    if (kind.value === 'statusClass') {
      const value = document.createElement('select');
      value.className = 'flow-graph-condition-status';
      value.setAttribute('aria-label', `HTTP status class for graph node ${node.id}`);
      for (const entry of ['2xx', '3xx', '4xx', '5xx']) { const option = document.createElement('option'); option.value = entry; option.textContent = entry; value.append(option); }
      value.value = node.condition?.value || '2xx';
      value.addEventListener('change', () => app.flows.updateFlowGraphCondition(flow, node.id, { kind: 'statusClass', value: value.value }));
      editor.append(value);
    } else if (kind.value === 'jsonPathEquals') {
      const path = document.createElement('input');
      path.className = 'flow-graph-condition-path';
      path.value = node.condition?.path || '$.ok';
      path.setAttribute('aria-label', `JSONPath for graph node ${node.id}`);
      const expected = document.createElement('input');
      expected.className = 'flow-graph-condition-value';
      expected.value = JSON.stringify(node.condition?.value ?? true);
      expected.setAttribute('aria-label', `Expected JSON scalar for graph node ${node.id}`);
      const save = () => {
        let parsed;
        try { parsed = JSON.parse(expected.value); } catch { showError(new Error('Condition value must be valid JSON.')); return; }
        if (parsed !== null && typeof parsed === 'object') { showError(new Error('Condition value must be a JSON scalar.')); return; }
        app.flows.updateFlowGraphCondition(flow, node.id, { kind: 'jsonPathEquals', path: path.value, value: parsed });
      };
      path.addEventListener('change', save);
      expected.addEventListener('change', save);
      editor.append(path, expected);
    } else {
      const expression = document.createElement('input');
      expression.className = 'flow-graph-condition-expression';
      expression.value = node.condition?.expression || 'response.status >= 200 && response.status < 300';
      expression.setAttribute('aria-label', `Expression for graph node ${node.id}`);
      expression.addEventListener('change', () => app.flows.updateFlowGraphCondition(flow, node.id, { kind: 'expression', expression: expression.value }));
      editor.append(expression);
    }
    return editor;
  }

  function flowGraphVariableEditor(flow, node) {
    const editor = document.createElement('div');
    editor.className = 'flow-graph-variable-editor';
    const scope = document.createElement('select');
    scope.className = 'flow-graph-variable-scope';
    scope.setAttribute('aria-label', `Variable scope for graph node ${node.id}`);
    for (const [value, label] of [['flow', 'Flow'], ['collection', 'Collection'], ['environment', 'Environment']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      scope.append(option);
    }
    scope.value = node.scope || 'flow';
    scope.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'scope', scope.value));
    const collection = document.createElement('select');
    collection.className = 'flow-graph-variable-collection';
    collection.setAttribute('aria-label', `Variable Collection for graph node ${node.id}`);
    for (const item of state.data?.collections || []) { const option = document.createElement('option'); option.value = item.id; option.textContent = item.name; collection.append(option); }
    collection.value = node.collectionId || state.selectedCollectionId || state.data?.collections?.[0]?.id || '';
    collection.classList.toggle('hidden', scope.value !== 'collection');
    collection.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'collectionId', collection.value));
    const key = document.createElement('input');
    key.className = 'flow-graph-variable-key';
    key.value = node.key || 'flowValue';
    key.setAttribute('aria-label', `Variable key for graph node ${node.id}`);
    key.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'key', key.value));
    editor.append(scope, collection, key);
    if (node.type === 'createVariable') {
      const expression = document.createElement('input');
      expression.className = 'flow-graph-variable-expression';
      expression.value = node.expression || 'jsonPath("$.id")';
      expression.setAttribute('aria-label', `Variable value expression for graph node ${node.id}`);
      expression.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'expression', expression.value));
      editor.append(expression);
    }
    return editor;
  }

  function flowGraphLoopEditor(flow, node) {
    const editor = document.createElement('div');
    editor.className = 'flow-graph-loop-editor';
    if (node.type === 'forEach') {
      const expression = document.createElement('input');
      expression.className = 'flow-graph-for-expression';
      expression.value = node.expression || 'jsonPath("$.items")';
      expression.setAttribute('aria-label', `Array expression for graph node ${node.id}`);
      expression.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'expression', expression.value));
      editor.append(expression);
    } else if (node.type === 'repeat') {
      const count = document.createElement('input');
      count.type = 'number';
      count.min = '0';
      count.max = '100';
      count.step = '1';
      count.className = 'flow-graph-repeat-count';
      count.value = String(node.count ?? 3);
      count.setAttribute('aria-label', `Repeat count for graph node ${node.id}`);
      count.addEventListener('change', () => {
        const value = Number(count.value);
        if (!Number.isSafeInteger(value) || value < 0 || value > 100) { showError(new Error('Repeat count must be an integer from 0 to 100.')); return; }
        app.flows.updateFlowGraphNode(flow, node.id, 'count', value);
      });
      editor.append(count);
    } else {
      const loop = document.createElement('select');
      loop.className = 'flow-graph-collect-for';
      loop.setAttribute('aria-label', `Loop node for graph node ${node.id}`);
      for (const candidate of flow.graph.nodes.filter((item) => ['forEach', 'repeat'].includes(item.type))) {
        const option = document.createElement('option');
        option.value = candidate.id;
        option.textContent = candidate.id;
        loop.append(option);
      }
      loop.value = node.forNodeId;
      loop.addEventListener('change', () => app.flows.updateFlowGraphNode(flow, node.id, 'forNodeId', loop.value));
      editor.append(loop);
    }
    return editor;
  }

  function renderFlowGraphCanvas(flow, canvas) {
    const graph = flow.graph;
    const layout = flowGraphPositions(graph);
    const stage = document.createElement('div');
    stage.className = 'flow-graph-stage';
    stage.style.width = `${layout.width}px`;
    stage.style.height = `${layout.height}px`;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('flow-graph-links');
    svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
    svg.setAttribute('aria-label', 'Flow graph connections');
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    marker.setAttribute('id', 'flowGraphArrow');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '8');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    arrow.setAttribute('fill', '#737d91');
    marker.append(arrow);
    defs.append(marker);
    svg.append(defs);
    for (const connection of graph.connections) {
      const from = layout.positions.get(connection.from.nodeId);
      const to = layout.positions.get(connection.to.nodeId);
      if (!from || !to) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const x1 = from.level * 340 + 300; const y1 = from.row * 260 + 110;
      const x2 = to.level * 340; const y2 = to.row * 260 + 110;
      const bend = Math.max(40, Math.abs(x2 - x1) * 0.45);
      path.setAttribute('d', `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
      path.setAttribute('data-flow-connection', `${connection.from.nodeId}:${connection.from.port}->${connection.to.nodeId}`);
      svg.append(path);
    }
    stage.append(svg);
    const targets = graph.nodes.filter((node) => node.type !== 'start');
    graph.nodes.forEach((node) => {
      const position = layout.positions.get(node.id) || { level: 0, row: 0 };
      const card = document.createElement('section');
      card.className = `flow-graph-node flow-graph-node-${node.type}`;
      card.dataset.nodeId = node.id; card.dataset.nodeType = node.type;
      card.style.gridColumn = String(position.level + 1);
      card.style.gridRow = String(position.row + 1);
      const heading = document.createElement('header');
      const title = document.createElement('strong');
      title.textContent = ({ start: 'Start', request: 'HTTP Request', condition: 'Condition', forEach: 'For Each', repeat: 'Repeat', collect: 'Collect', createVariable: 'Create Variable', getVariable: 'Get Variable', output: 'Output' })[node.type];
      const id = document.createElement('small');
      id.textContent = node.id;
      heading.append(title, id);
      card.append(heading);
      if (node.type === 'request') card.append(flowGraphRequestSelect(flow, node));
      else if (node.type === 'condition') card.append(flowGraphConditionEditor(flow, node));
      else if (['forEach', 'repeat', 'collect'].includes(node.type)) card.append(flowGraphLoopEditor(flow, node));
      else if (node.type === 'createVariable' || node.type === 'getVariable') card.append(flowGraphVariableEditor(flow, node));
      else if (node.type === 'start') { const caption = document.createElement('span'); caption.textContent = 'Entry point'; card.append(caption); }
      else { const caption = document.createElement('span'); caption.textContent = 'Displays the incoming value in the run report'; card.append(caption); }
      const ports = document.createElement('div');
      ports.className = 'flow-graph-ports';
      for (const port of app.flows.flowGraphPorts(node.type)) {
        const label = document.createElement('label');
        label.textContent = `→ ${port}`;
        const select = document.createElement('select');
        select.className = 'flow-graph-connection';
        select.setAttribute('aria-label', `Connect ${node.id} ${port} output`);
        const none = document.createElement('option');
        none.value = '';
        none.textContent = 'No connection';
        select.append(none);
        for (const target of targets) { const option = document.createElement('option'); option.value = target.id; option.textContent = target.id; select.append(option); }
        const current = graph.connections.find((connection) => connection.from.nodeId === node.id && connection.from.port === port);
        select.value = current?.to.nodeId || '';
        select.addEventListener('change', () => app.flows.connectFlowGraphPort(flow, node.id, port, select.value));
        label.append(select); ports.append(label);
      }
      card.append(ports);
      if (node.type !== 'start') card.append(app.flowCanvas.flowAction('×', 'remove-node', () => app.flows.removeFlowGraphNode(flow, node.id), false, `Remove node ${node.id}`));
      stage.append(card);
    });
    canvas.append(stage);
  }

  app.flowGraph = { renderFlowGraphCanvas };
}
