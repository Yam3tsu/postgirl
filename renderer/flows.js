'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, ask, allRequests, showError } = app;

  async function createFlow() {
    const name = await ask('New local Flow', 'New Flow');
    if (!name?.trim()) return;
    try {
      const flow = await api('/flows', { name: name.trim() });
      state.selectedFlowId = flow.id;
      await app.refresh();
      toast('Flow created locally');
    } catch (error) { showError(error); }
  }

  async function addCurrentRequestToFlow() {
    const flow = state.data.flows.find((item) => item.id === state.selectedFlowId);
    if (!flow || !state.selectedRequestId || !state.selectedCollectionId) return;
    if (flow.graph) return addFlowGraphNode(flow, 'request');
    try {
      const steps = [...flow.steps, { collectionId: state.selectedCollectionId, requestId: state.selectedRequestId }];
      await api(`/flows/${flow.id}`, { steps }, 'PUT');
      await app.refresh();
      toast(`Added request to ${flow.name}`);
    } catch (error) { showError(error); }
  }

  function flowGraphNodeId(nodes) {
    let candidate;
    do { candidate = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
    while (nodes.some((node) => node.id === candidate));
    return candidate;
  }

  function flowGraphPorts(type) {
    return ({ start: ['out'], request: ['out'], condition: ['true', 'false'], forEach: ['each', 'done'], repeat: ['each', 'done'], collect: ['out'], createVariable: ['out'], getVariable: ['out'], output: [] })[type] || [];
  }

  function flowGraphFromSteps(steps) {
    const nodes = [{ id: 'start', type: 'start' }];
    const connections = [];
    let previous = [{ nodeId: 'start', port: 'out' }];
    const connect = (sources, targetId) => {
      for (const source of sources) connections.push({ from: { ...source }, to: { nodeId: targetId, port: 'in' } });
    };
    for (const step of steps || []) {
      if (step.type === 'branch') {
        const conditionId = flowGraphNodeId(nodes);
        nodes.push({ id: conditionId, type: 'condition', condition: structuredClone(step.condition) });
        connect(previous, conditionId);
        const thenId = flowGraphNodeId(nodes);
        const elseId = flowGraphNodeId(nodes);
        nodes.push({ id: thenId, type: 'request', ...structuredClone(step.then) }, { id: elseId, type: 'request', ...structuredClone(step.else) });
        connections.push({ from: { nodeId: conditionId, port: 'true' }, to: { nodeId: thenId, port: 'in' } });
        connections.push({ from: { nodeId: conditionId, port: 'false' }, to: { nodeId: elseId, port: 'in' } });
        previous = [{ nodeId: thenId, port: 'out' }, { nodeId: elseId, port: 'out' }];
      } else if (step.type === 'transform') {
        const nodeId = flowGraphNodeId(nodes);
        nodes.push({ id: nodeId, type: 'createVariable', scope: step.scope, collectionId: step.collectionId, key: step.key, expression: step.expression });
        connect(previous, nodeId); previous = [{ nodeId, port: 'out' }];
      } else {
        const nodeId = flowGraphNodeId(nodes);
        nodes.push({ id: nodeId, type: 'request', collectionId: step.collectionId, requestId: step.requestId });
        connect(previous, nodeId); previous = [{ nodeId, port: 'out' }];
      }
    }
    return { nodes, connections };
  }

  async function addFlowGraphNode(flow, type) {
    const graph = structuredClone(flow.graph);
    let node;
    if (type === 'request') {
      const collection = app.flowCanvas.flowsCollection(state.selectedCollectionId);
      if (!collection) return;
      const request = allRequests(collection).find((item) => item.id === state.selectedRequestId);
      if (!request) return;
      node = { id: flowGraphNodeId(graph.nodes), type, collectionId: collection.id, requestId: request.id };
    } else if (type === 'condition') node = { id: flowGraphNodeId(graph.nodes), type, condition: { kind: 'statusClass', value: '2xx' } };
    else if (type === 'forEach') node = { id: flowGraphNodeId(graph.nodes), type, expression: 'jsonPath("$.items")' };
    else if (type === 'repeat') node = { id: flowGraphNodeId(graph.nodes), type, count: 3 };
    else if (type === 'collect') {
      const loop = [...graph.nodes].reverse().find((item) => ['forEach', 'repeat'].includes(item.type));
      if (!loop) { showError(new Error('Add a For Each or Repeat node before Collect.')); return; }
      node = { id: flowGraphNodeId(graph.nodes), type, forNodeId: loop.id };
      graph.nodes.push(node);
      if (!graph.connections.some((connection) => connection.from.nodeId === loop.id && connection.from.port === 'each')) {
        graph.connections.push({ from: { nodeId: loop.id, port: 'each' }, to: { nodeId: node.id, port: 'in' } });
      }
      graph.connections.push({ from: { nodeId: loop.id, port: 'done' }, to: { nodeId: node.id, port: 'in' } });
      try { await api(`/flows/${flow.id}`, { graph }, 'PUT'); await app.refresh(); toast('collect node added'); }
      catch (error) { showError(error); }
      return;
    }
    else if (type === 'createVariable') node = { id: flowGraphNodeId(graph.nodes), type, scope: 'flow', key: 'flowValue', expression: 'jsonPath("$.id")' };
    else if (type === 'getVariable') node = { id: flowGraphNodeId(graph.nodes), type, scope: 'flow', key: 'flowValue' };
    else if (type === 'output') node = { id: flowGraphNodeId(graph.nodes), type };
    else return;

    const connectedPorts = new Set(graph.connections.map((connection) => `${connection.from.nodeId}:${connection.from.port}`));
    let source;
    for (const candidate of [...graph.nodes].reverse()) {
      source = flowGraphPorts(candidate.type).find((port) => !connectedPorts.has(`${candidate.id}:${port}`));
      if (source) { source = { nodeId: candidate.id, port: source }; break; }
    }
    if (!source) { showError(new Error('No unconnected output port is available. Connect or remove a node first.')); return; }
    graph.nodes.push(node);
    graph.connections.push({ from: source, to: { nodeId: node.id, port: 'in' } });
    try { await api(`/flows/${flow.id}`, { graph }, 'PUT'); await app.refresh(); toast(`${type} node added`); }
    catch (error) { showError(error); }
  }

  async function saveFlowGraph(flow, graph, message = 'Flow graph updated') {
    try { await api(`/flows/${flow.id}`, { graph }, 'PUT'); await app.refresh(); toast(message); }
    catch (error) { showError(error); }
  }

  function updateFlowGraphNode(flow, nodeId, key, value) {
    const graph = structuredClone(flow.graph);
    const node = graph.nodes.find((item) => item.id === nodeId);
    if (!node) return;
    node[key] = value;
    return saveFlowGraph(flow, graph, 'Flow node updated');
  }

  function updateFlowGraphCondition(flow, nodeId, condition) {
    return updateFlowGraphNode(flow, nodeId, 'condition', condition);
  }

  function connectFlowGraphPort(flow, nodeId, port, targetId) {
    const graph = structuredClone(flow.graph);
    graph.connections = graph.connections.filter((connection) => connection.from.nodeId !== nodeId || connection.from.port !== port);
    if (targetId) graph.connections.push({ from: { nodeId, port }, to: { nodeId: targetId, port: 'in' } });
    return saveFlowGraph(flow, graph, 'Flow connection updated');
  }

  function removeFlowGraphNode(flow, nodeId) {
    if (flow.graph.nodes.find((node) => node.id === nodeId)?.type === 'start') return;
    const graph = structuredClone(flow.graph);
    graph.nodes = graph.nodes.filter((node) => node.id !== nodeId);
    graph.connections = graph.connections.filter((connection) => connection.from.nodeId !== nodeId && connection.to.nodeId !== nodeId);
    return saveFlowGraph(flow, graph, 'Flow node removed');
  }

  async function saveFlowSteps(flow, steps, message) {
    try {
      await api(`/flows/${flow.id}`, { steps }, 'PUT');
      await app.refresh();
      toast(message);
    } catch (error) { showError(error); }
  }

  function updateFlowBranch(flow, index, key, value) {
    const steps = structuredClone(flow.steps);
    if (steps[index]?.type !== 'branch') return;
    steps[index] = { ...steps[index], [key]: value };
    return saveFlowSteps(flow, steps, 'Flow branch updated');
  }

  function updateFlowTransform(flow, index, key, value) {
    const steps = structuredClone(flow.steps);
    if (steps[index]?.type !== 'transform') return;
    steps[index] = { ...steps[index], [key]: value };
    return saveFlowSteps(flow, steps, 'Flow variable step updated');
  }

  function addFlowTransform(flow) {
    const collection = app.flowCanvas.flowsCollection(state.selectedCollectionId) || state.data?.collections?.[0];
    if (!collection || !flow.steps.length) return;
    return saveFlowSteps(flow, [...flow.steps, {
      type: 'transform', operation: 'setVariable', scope: 'collection', collectionId: collection.id,
      key: 'flowValue', expression: 'jsonPath("$.id")'
    }], 'Variable step added');
  }

  function addFlowBranch(flow) {
    const collection = app.flowCanvas.flowsCollection(state.selectedCollectionId);
    const request = allRequests(collection).find((item) => item.id === state.selectedRequestId);
    if (!request || !flow.steps.length) return;
    const reference = { collectionId: collection.id, requestId: request.id };
    const branch = { type: 'branch', condition: { kind: 'statusClass', value: '2xx' }, then: reference, else: reference };
    return saveFlowSteps(flow, [...flow.steps, branch], 'Status branch added');
  }

  function moveFlowStep(flow, index, offset) {
    const target = index + offset;
    if (target < 0 || target >= flow.steps.length) return;
    const steps = [...flow.steps];
    [steps[index], steps[target]] = [steps[target], steps[index]];
    return saveFlowSteps(flow, steps, 'Flow order updated');
  }

  function removeFlowStep(flow, index) {
    if (index < 0 || index >= flow.steps.length) return;
    return saveFlowSteps(flow, flow.steps.filter((_, stepIndex) => stepIndex !== index), 'Flow step removed');
  }

  async function renameFlow(flow) {
    const name = await ask('Rename Flow', flow.name);
    if (!name?.trim() || name.trim() === flow.name) return;
    try { await api(`/flows/${flow.id}`, { name: name.trim() }, 'PUT'); await app.refresh(); toast('Flow renamed'); }
    catch (error) { showError(error); }
  }

  async function deleteFlow(flow) {
    if (!await ask('Delete Flow?', '', `Delete “${flow.name}” and its ordered steps?`, { noInput: true, submitLabel: 'Delete' })) return;
    try {
      await api(`/flows/${flow.id}`, null, 'DELETE');
      state.selectedFlowId = null;
      await app.refresh();
      toast('Flow deleted');
    } catch (error) { showError(error); }
  }

  function formatFlowResponse(index, item) {
    return `${index + 1}. ${item.error ? `ERROR: ${item.error}` : item.skipped ? 'SKIP' : `${item.code} · ${item.responseTime} ms`} · ${item.name || item.requestId}${(item.tests || []).length ? `\n${item.tests.map((test) => `  ${test.skipped ? 'SKIP' : test.passed ? 'PASS' : 'FAIL'} ${test.name}${test.error ? `: ${test.error}` : ''}`).join('\n')}` : ''}`;
  }

  async function runFlow() {
    const flow = state.data.flows.find((item) => item.id === state.selectedFlowId);
    if (!flow) return;
    try {
      const report = await api(`/flows/${flow.id}/run`, { environmentId: $('#environmentSelect').value });
      $('#responseSummary').textContent = `Flow complete · ${report.results.length} step(s)`;
      $('#responseMeta').textContent = report.flow;
      app.response.showResponseText(report.results.map((item, index) => {
        if (item.type === 'branch') return `${index + 1}. IF ${item.condition} → ${item.matched ? 'match' : 'else'} · ${item.requestId}`;
        if (item.type === 'condition') return `${index + 1}. ${item.nodeId} · IF ${item.condition} → ${item.matched ? 'true' : 'false'}`;
        if (item.type === 'forEach' || item.type === 'repeat') return `${index + 1}. ${item.nodeId} · ${item.type === 'repeat' ? 'Repeat' : 'For Each'} ${item.count} item(s)`;
        if (item.type === 'collect') return `${index + 1}. ${item.nodeId} · Collected ${item.count} item(s)`;
        if (item.type === 'transform' || item.type === 'createVariable') return `${index + 1}. ${item.error ? `ERROR: ${item.error}` : `Set ${item.scope} variable ${item.key}`}`;
        if (item.type === 'getVariable') return `${index + 1}. ${item.error ? `ERROR: ${item.error}` : `Read ${item.scope} variable ${item.key}`}`;
        if (item.type === 'output') return `${index + 1}. Output · ${JSON.stringify(item.value)}`;
        if (item.type === 'runtime-limit') return `${index + 1}. ERROR: ${item.error}`;
        if (item.nodeId && item.error) return `${index + 1}. ${item.nodeId} · ERROR: ${item.error}`;
        return formatFlowResponse(index, item);
      }).join('\n\n') || 'Flow has no nodes.');
      $('#testResults').replaceChildren(); await app.refresh();
    } catch (error) { showError(error); }
  }

  function bindFlows() {
    $('#newFlowButton').addEventListener('click', createFlow);
    $('#flowCanvasClose').addEventListener('click', app.flowCanvas.closeFlowCanvas);
    $('#flowCanvasBackdrop').addEventListener('click', (event) => { if (event.target === event.currentTarget) app.flowCanvas.closeFlowCanvas(); });
    $('#flowCanvasAddRequest').addEventListener('click', addCurrentRequestToFlow);
    const nodeButtons = [
      ['Branch', 'condition', addFlowBranch],
      ['For', 'forEach'],
      ['Repeat', 'repeat'],
      ['Collect', 'collect'],
      ['Transform', 'createVariable', addFlowTransform],
      ['GetVariable', 'getVariable'],
      ['Output', 'output']
    ];
    for (const [button, type, addStep] of nodeButtons) {
      $('#flowCanvasAdd' + button).addEventListener('click', () => {
        const flow = state.data?.flows?.find((item) => item.id === state.selectedFlowId);
        if (flow?.graph) addFlowGraphNode(flow, type);
        else if (flow) addStep?.(flow);
      });
    }
    $('#flowCanvasRun').addEventListener('click', runFlow);
    $('#addToFlowButton').addEventListener('click', addCurrentRequestToFlow);
    $('#runFlowButton').addEventListener('click', runFlow);
  }

  app.flows = {
    flowGraphPorts, flowGraphFromSteps, saveFlowGraph, updateFlowGraphNode, updateFlowGraphCondition,
    connectFlowGraphPort, removeFlowGraphNode, updateFlowBranch, updateFlowTransform,
    addFlowTransform, addFlowBranch, moveFlowStep, removeFlowStep, renameFlow, deleteFlow, bindFlows
  };
}
