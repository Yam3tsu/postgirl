'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, allRequests, showError } = app;

  function flowGraphNodeCount(flow) {
    return flow?.graph?.nodes ? flow.graph.nodes.filter((node) => node.type !== 'start').length : (flow?.steps || []).length;
  }

  function renderBranchEditor(flow, step, index, item) {
    const branch = document.createElement('div');
    branch.className = 'flow-branch-editor';
    const condition = document.createElement('select');
    condition.className = 'flow-branch-condition';
    condition.setAttribute('aria-label', `Condition for Flow step ${index + 1}`);
    for (const [value, label] of [['statusClass', 'Status class'], ['jsonPathEquals', 'JSONPath equals'], ['expression', 'Expression']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      condition.append(option);
    }
    condition.value = step.condition?.kind || 'statusClass';
    condition.addEventListener('change', () => app.flows.updateFlowBranch(flow, index, 'condition', condition.value === 'statusClass'
      ? { kind: 'statusClass', value: '2xx' }
      : condition.value === 'jsonPathEquals'
        ? { kind: 'jsonPathEquals', path: '$.ok', value: true }
        : { kind: 'expression', expression: 'response.status >= 200 && response.status < 300' }));
    const label = document.createElement('span');
    label.textContent = `${index + 1}. If previous response matches`;
    branch.append(label, condition);
    if (condition.value === 'statusClass') {
      const statusClass = document.createElement('select');
      statusClass.className = 'flow-branch-status';
      statusClass.setAttribute('aria-label', `HTTP status class for Flow step ${index + 1}`);
      for (const value of ['2xx', '3xx', '4xx', '5xx']) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = `${value} response`;
        statusClass.append(option);
      }
      statusClass.value = step.condition?.value || '2xx';
      statusClass.addEventListener('change', () => app.flows.updateFlowBranch(flow, index, 'condition', { kind: 'statusClass', value: statusClass.value }));
      branch.append(statusClass);
    } else if (condition.value === 'jsonPathEquals') {
      const path = document.createElement('input');
      path.className = 'flow-branch-path';
      path.value = step.condition?.path || '$.ok';
      path.setAttribute('aria-label', `Response JSONPath for Flow step ${index + 1}`);
      path.placeholder = '$.property or $.items[0].value';
      const value = document.createElement('input');
      value.className = 'flow-branch-value';
      value.value = JSON.stringify(step.condition?.value ?? true);
      value.setAttribute('aria-label', `Expected JSON value for Flow step ${index + 1}`);
      value.placeholder = 'JSON scalar, for example true';
      const saveJsonCondition = () => {
        let expected;
        try { expected = JSON.parse(value.value); }
        catch { showError(new Error('Flow condition value must be valid JSON.')); return; }
        if (expected !== null && typeof expected === 'object') { showError(new Error('Flow condition value must be a JSON scalar.')); return; }
        app.flows.updateFlowBranch(flow, index, 'condition', { kind: 'jsonPathEquals', path: path.value, value: expected });
      };
      path.addEventListener('change', saveJsonCondition);
      value.addEventListener('change', saveJsonCondition);
      branch.append(path, value);
    } else {
      const expression = document.createElement('input');
      expression.className = 'flow-branch-expression';
      expression.value = step.condition?.expression || 'response.status >= 200 && response.status < 300';
      expression.setAttribute('aria-label', `Response expression for Flow step ${index + 1}`);
      expression.placeholder = 'response.status >= 200 && test("response is valid")';
      expression.addEventListener('change', () => app.flows.updateFlowBranch(flow, index, 'condition', { kind: 'expression', expression: expression.value }));
      branch.append(expression);
    }
    const conditionLabel = flowConditionText(step.condition);
    branch.append(
      flowBranchRequestSelect(step.then, `Request when ${conditionLabel} matches`, (reference) => app.flows.updateFlowBranch(flow, index, 'then', reference)),
      flowBranchRequestSelect(step.else, 'Request for any other response', (reference) => app.flows.updateFlowBranch(flow, index, 'else', reference)));
    item.append(branch);
  }

  function renderStepList(entry, flow) {
    const steps = document.createElement('ol');
    steps.className = 'flow-steps';
    flow.steps.forEach((step, index) => {
      const item = document.createElement('li'); item.className = 'flow-step';
      if (step.type === 'branch') {
        renderBranchEditor(flow, step, index, item);
      } else if (step.type === 'transform') {
        const label = document.createElement('span');
        label.textContent = `${index + 1}. Set ${step.scope} variable`;
        item.append(label, renderFlowTransformEditor(flow, index, step));
      } else {
        const collection = flowsCollection(step.collectionId);
        const request = allRequests(collection).find((candidate) => candidate.id === step.requestId);
        const label = document.createElement('span');
        label.textContent = `${index + 1}. ${request ? `${request.method} ${request.name}` : 'Missing request'}`;
        label.title = label.textContent; item.append(label);
      }
      item.append(stepActions(flow, index, 'flow-step-actions'));
      steps.append(item);
    });
    if (!flow.steps.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Add a saved request to build this Flow.'; entry.append(empty); }
    else entry.append(steps);
  }

  function renderFlows() {
    const root = $('#flowList'); root.replaceChildren();
    const flows = state.data?.flows || [];
    if (!flows.some((flow) => flow.id === state.selectedFlowId)) state.selectedFlowId = null;
    for (const flow of flows) {
      const entry = document.createElement('section');
      entry.className = 'flow-entry';
      const row = document.createElement('button');
      row.className = `flow-item${flow.id === state.selectedFlowId ? ' selected' : ''}`;
      row.textContent = `◇ ${flow.name} · ${flowGraphNodeCount(flow)}`;
      row.setAttribute('aria-pressed', String(flow.id === state.selectedFlowId));
      row.addEventListener('click', () => { state.selectedFlowId = flow.id; renderFlows(); updateFlowActions(); });
      entry.append(row);
      if (flow.id === state.selectedFlowId) {
        const controls = document.createElement('div');
        controls.className = 'flow-controls';
        controls.append(flowAction('Rename', 'rename', () => app.flows.renameFlow(flow)), flowAction('Delete', 'delete', () => app.flows.deleteFlow(flow)));
        if (!flow.graph) {
          const addBranchButton = flowAction('＋ Conditional branch', 'add-branch', () => app.flows.addFlowBranch(flow), !flow.steps.length || !state.selectedRequestId);
          addBranchButton.id = 'addFlowBranchButton';
          const addTransformButton = flowAction('＋ Set variable', 'add-transform', () => app.flows.addFlowTransform(flow), !flow.steps.length || !flowsCollection(state.selectedCollectionId));
          addTransformButton.id = 'addFlowTransformButton';
          controls.append(addBranchButton, addTransformButton);
        }
        controls.append(flowAction(flow.graph ? 'Edit graph' : 'Open canvas', 'canvas', () => openFlowCanvas(flow)));
        entry.append(controls);
        if (flow.graph) {
          const summary = document.createElement('div');
          summary.className = 'flow-graph-summary';
          summary.textContent = `${flowGraphNodeCount(flow)} graph node(s). Open the editor to change connections and node settings.`;
          entry.append(summary);
        } else {
          renderStepList(entry, flow);
        }
      }
      root.append(entry);
    }
    if (!flows.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'No flows yet.'; root.append(empty); }
    renderFlowCanvas();
    updateFlowActions();
  }

  function flowConditionText(condition) {
    if (condition?.kind === 'statusClass') return condition.value;
    if (condition?.kind === 'expression') return condition.expression;
    return `${condition?.path || '$.ok'} == ${JSON.stringify(condition?.value ?? true)}`;
  }

  function renderFlowTransformEditor(flow, index, step) {
    const editor = document.createElement('div');
    editor.className = 'flow-transform-editor';
    const scope = document.createElement('select');
    scope.className = 'flow-transform-scope';
    scope.setAttribute('aria-label', `Variable scope for Flow step ${index + 1}`);
    for (const [value, label] of [['flow', 'Flow variable'], ['collection', 'Collection variable'], ['environment', 'Environment variable']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      scope.append(option);
    }
    scope.value = step.scope || 'collection';
    scope.addEventListener('change', () => app.flows.updateFlowTransform(flow, index, 'scope', scope.value));
    const collection = document.createElement('select');
    collection.className = 'flow-transform-collection';
    collection.setAttribute('aria-label', `Target Collection for Flow step ${index + 1}`);
    for (const item of state.data?.collections || []) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name;
      collection.append(option);
    }
    collection.value = step.collectionId || state.selectedCollectionId || '';
    collection.classList.toggle('hidden', scope.value !== 'collection');
    collection.addEventListener('change', () => app.flows.updateFlowTransform(flow, index, 'collectionId', collection.value));
    const key = document.createElement('input');
    key.className = 'flow-transform-key';
    key.value = step.key || 'flowValue';
    key.setAttribute('aria-label', `Variable name for Flow step ${index + 1}`);
    key.placeholder = 'Variable name';
    key.addEventListener('change', () => app.flows.updateFlowTransform(flow, index, 'key', key.value));
    const expression = document.createElement('input');
    expression.className = 'flow-transform-expression';
    expression.value = step.expression || 'jsonPath("$.id")';
    expression.setAttribute('aria-label', `Value expression for Flow step ${index + 1}`);
    expression.placeholder = 'jsonPath("$.id")';
    expression.addEventListener('change', () => app.flows.updateFlowTransform(flow, index, 'expression', expression.value));
    editor.append(scope, collection, key, expression);
    return editor;
  }

  function flowRequestName(reference) {
    const collection = flowsCollection(reference?.collectionId);
    const request = allRequests(collection).find((item) => item.id === reference?.requestId);
    return request ? `${request.method} ${request.name}` : 'Missing saved request';
  }

  function renderBranchNode(flow, step, index, node) {
    const branch = document.createElement('div');
    branch.className = 'flow-canvas-branch';
    const condition = document.createElement('div');
    condition.className = 'flow-canvas-condition';
    const badge = document.createElement('span'); badge.textContent = 'IF';
    const expression = document.createElement('code');
    expression.textContent = flowConditionText(step.condition);
    condition.append(badge, expression);
    const routes = document.createElement('div');
    routes.className = 'flow-canvas-routes';
    for (const [routeName, reference, routeClass] of [['Then', step.then, 'then'], ['Else', step.else, 'else']]) {
      const route = document.createElement('div');
      route.className = `flow-canvas-route ${routeClass}`;
      const label = document.createElement('span');
      label.className = 'flow-canvas-route-label';
      label.textContent = `${routeName} route`;
      const request = document.createElement('strong');
      request.textContent = flowRequestName(reference);
      const collection = document.createElement('small');
      collection.textContent = flowsCollection(reference?.collectionId)?.name || 'Unknown collection';
      route.append(label, request, collection); routes.append(route);
    }
    branch.append(condition, routes); node.append(branch);
    if (index < flow.steps.length - 1) { const join = document.createElement('div'); join.className = 'flow-canvas-join'; join.setAttribute('aria-label', 'Branch routes join before the next Flow step'); node.append(join); }
  }

  function stepActions(flow, index, className) {
    const actions = document.createElement('div');
    actions.className = className;
    actions.append(
      flowAction('↑', 'move-up', () => app.flows.moveFlowStep(flow, index, -1), index === 0, `Move step ${index + 1} up`),
      flowAction('↓', 'move-down', () => app.flows.moveFlowStep(flow, index, 1), index === flow.steps.length - 1, `Move step ${index + 1} down`),
      flowAction('×', 'remove-step', () => app.flows.removeFlowStep(flow, index), false, `Remove step ${index + 1}`)
    );
    return actions;
  }

  function stepCard(flow, step, index) {
    const card = document.createElement('div');
    const number = document.createElement('span');
    number.className = 'flow-canvas-number';
    number.textContent = `STEP ${index + 1}`;
    const details = document.createElement('div');
    const title = document.createElement('strong');
    const transform = step.type === 'transform';
    const description = document.createElement(transform ? 'code' : 'small');
    if (transform) {
      card.className = 'flow-canvas-transform';
      title.textContent = `Set ${step.scope} variable · ${step.key}`;
      description.textContent = step.expression;
    } else {
      card.className = 'flow-canvas-request';
      title.textContent = flowRequestName(step);
      description.textContent = flowsCollection(step.collectionId)?.name || 'Unknown collection';
    }
    details.append(title, description);
    card.append(number, details, stepActions(flow, index, 'flow-canvas-step-actions'));
    return card;
  }

  function renderFlowCanvas() {
    const backdrop = $('#flowCanvasBackdrop');
    const flow = (state.data?.flows || []).find((item) => item.id === state.selectedFlowId);
    if (!flow) {
      backdrop.classList.add('hidden'); state.flowCanvasOpen = false;
      $('#flowCanvas').replaceChildren(); return;
    }
    $('#flowCanvasTitle').textContent = flow.name;
    $('#flowCanvasSubtitle').textContent = `${flowGraphNodeCount(flow)} node(s) · each connection selects the next node`;
    $('#flowCanvasAddRequest').disabled = !state.selectedRequestId || !flowsCollection(state.selectedCollectionId);
    $('#flowCanvasAddBranch').disabled = false;
    $('#flowCanvasAddTransform').disabled = false;
    $('#flowCanvasAddGetVariable').disabled = false;
    $('#flowCanvasAddOutput').disabled = false;
    $('#flowCanvasRun').disabled = flow.graph ? flow.graph.nodes.length < 2 : !flow.steps.length;
    const canvas = $('#flowCanvas'); canvas.replaceChildren();
    if (flow.graph) {
      if (flow.graph.nodes.length === 1) {
        const empty = document.createElement('div');
        empty.className = 'flow-canvas-empty';
        const title = document.createElement('strong');
        title.textContent = 'Start from the entry node';
        const description = document.createElement('span');
        description.textContent = 'Add nodes, choose their settings, then connect output ports to input nodes. Conditions expose separate true and false ports.';
        empty.append(title, description); canvas.append(empty);
      }
      app.flowGraph.renderFlowGraphCanvas(flow, canvas); return;
    }
    if (!flow.steps.length) {
      const empty = document.createElement('div');
      empty.className = 'flow-canvas-empty';
      const title = document.createElement('strong');
      title.textContent = 'Start with a saved request';
      const description = document.createElement('span');
      description.textContent = 'Select a request in the workspace, then add it to this Flow. Add conditional branches or capture scalar response values in Collection or Environment variables.';
      empty.append(title, description); canvas.append(empty); return;
    }
    const sequence = document.createElement('div');
    sequence.className = 'flow-canvas-sequence';
    flow.steps.forEach((step, index) => {
      const node = document.createElement('section');
      node.className = 'flow-canvas-step';
      if (index > 0) { const connector = document.createElement('div'); connector.className = 'flow-canvas-connector'; connector.setAttribute('aria-hidden', 'true'); node.append(connector); }
      if (step.type === 'branch') {
        renderBranchNode(flow, step, index, node);
      } else {
        node.append(stepCard(flow, step, index));
      }
      sequence.append(node);
    });
    canvas.append(sequence);
  }

  async function openFlowCanvas(flow) {
    state.selectedFlowId = flow.id;
    try {
      if (!flow.graph) {
        const graph = app.flows.flowGraphFromSteps(flow.steps || []);
        await api(`/flows/${flow.id}`, { graph }, 'PUT');
        await app.refresh();
        flow = state.data.flows.find((item) => item.id === flow.id);
      }
      renderFlows(); state.flowCanvasOpen = true;
      $('#flowCanvasBackdrop').classList.remove('hidden');
      $('#flowCanvasClose').focus();
    } catch (error) { showError(error); }
  }

  function closeFlowCanvas() {
    state.flowCanvasOpen = false;
    $('#flowCanvasBackdrop').classList.add('hidden');
  }

  function flowsCollection(collectionId) {
    return (state.data?.collections || []).find((collection) => collection.id === collectionId);
  }

  function flowAction(label, action, callback, disabled = false, title = label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'flow-mini';
    button.textContent = label;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.dataset.flowAction = action;
    button.disabled = disabled;
    button.addEventListener('click', (event) => { event.stopPropagation(); callback(); });
    return button;
  }

  function flowReferenceKey(reference) {
    return reference ? `${encodeURIComponent(reference.collectionId)}:${encodeURIComponent(reference.requestId)}` : '';
  }

  function flowBranchRequestSelect(reference, label, onChange) {
    const select = document.createElement('select');
    select.className = 'flow-branch-request';
    select.setAttribute('aria-label', label);
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = 'Choose a saved request';
    select.append(empty);
    for (const collection of state.data?.collections || []) {
      for (const request of allRequests(collection)) {
        const option = document.createElement('option');
        option.value = flowReferenceKey({ collectionId: collection.id, requestId: request.id });
        option.textContent = `${collection.name} / ${request.method} ${request.name}`;
        select.append(option);
      }
    }
    select.value = flowReferenceKey(reference);
    select.addEventListener('change', () => {
      if (!select.value) return;
      const [collectionId, requestId] = select.value.split(':').map(decodeURIComponent);
      onChange({ collectionId, requestId });
    });
    return select;
  }

  function updateFlowActions() {
    const flow = (state.data?.flows || []).find((item) => item.id === state.selectedFlowId);
    $('#addToFlowButton').disabled = !flow || !state.selectedRequestId || !flowsCollection(state.selectedCollectionId);
    const branchButton = $('#addFlowBranchButton');
    if (branchButton) branchButton.disabled = !flow || !flow.steps?.length || !state.selectedRequestId || !flowsCollection(state.selectedCollectionId);
    const transformButton = $('#addFlowTransformButton');
    if (transformButton) transformButton.disabled = !flow || !flow.steps?.length || !flowsCollection(state.selectedCollectionId);
    $('#runFlowButton').disabled = !flow;
  }

  app.flowCanvas = { renderFlows, closeFlowCanvas, flowsCollection, flowAction, flowReferenceKey, updateFlowActions };
}
