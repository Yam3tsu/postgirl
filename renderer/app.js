'use strict';

{
  const app = window.Postgirl;
  const { $, state, requestDefaults, api, toast, ask, allRequests, showError } = app;

  async function refresh() {
    state.data = await api('/state');
    state.selectedCollectionId ||= state.data.collections[0]?.id || null;
    workbench.reconcile();
    app.collections.renderWorkspaces();
    workspaceGit.render();
    app.collections.renderCollections();
    app.collections.renderEnvironments();
    app.collections.renderHistory();
    app.flowCanvas.renderFlows();
    app.auth.renderHeaderPresets();
    app.mcp.renderMcpServers();
  }

  async function resetWorkspaceView(reset = false) {
    workbench.capture();
    state.lastRunnerReport = null;
    $('#exportRunnerReportButton').classList.add('hidden');
    state.selectedCollectionId = null;
    state.selectedFolderId = null;
    state.selectedRequestId = null;
    state.selectedFlowId = null;
    await refresh();
    $('#collectionSearch').value = $('#historySearch').value = '';
    workbench.start(reset);
    app.collections.renderHistory();
  }

  function bindWorkspace() {
    $('#workspaceSelect').addEventListener('change', async (event) => {
      try { await api('/workspace/active', { workspaceId: event.target.value }); await resetWorkspaceView(); }
      catch (error) { showError(error); await refresh(); }
    });
    $('#newWorkspaceButton').addEventListener('click', async () => {
      const name = await ask('New workspace', 'New Workspace');
      if (!name?.trim()) return;
      try { await api('/workspaces', { name: name.trim() }); await resetWorkspaceView(); }
      catch (error) { showError(error); }
    });
    $('#manageWorkspaceButton').addEventListener('click', async () => {
      const selectedWorkspaceId = $('#workspaceSelect').value || state.data?.activeWorkspaceId;
      const workspace = state.data?.workspaces.find((item) => item.id === selectedWorkspaceId);
      if (!workspace) return;
      const action = String(await ask(`Workspace: ${workspace.name}`, 'rename', 'Type rename or delete.')).trim().toLowerCase();
      if (action === 'rename') {
        const name = await ask('Rename workspace', workspace.name);
        if (!name?.trim()) return;
        try { await api(`/workspaces/${workspace.id}`, { name: name.trim() }, 'PATCH'); await refresh(); }
        catch (error) { showError(error); }
      } else if (action === 'delete' && await ask('Delete workspace?', '', `Delete “${workspace.name}” and all its local collections, flows, environments, and history?`, { noInput: true, submitLabel: 'Delete' })) {
        try { await api(`/workspaces/${workspace.id}`, null, 'DELETE'); await resetWorkspaceView(); }
        catch (error) { showError(error); }
      }
    });
    $('#exportButton').addEventListener('click', () => {
      const collection = state.data.collections.find((item) => item.id === state.selectedCollectionId);
      if (collection) app.transfers.exportCollection(collection); else toast('Select a collection first');
    });
    $('#exportEnvironmentButton').addEventListener('click', app.transfers.exportEnvironment);
    $('#exportGlobalsButton').addEventListener('click', app.transfers.exportGlobals);
    $('#editGlobalsButton').addEventListener('click', () => app.collections.editGlobals().catch(showError));
    $('#editCollectionVariablesButton').addEventListener('click', () => {
      const collection = state.data?.collections.find((item) => item.id === state.selectedCollectionId);
      app.collections.editCollectionVariables(collection).catch(showError);
    });
    $('#newEnvironmentButton').addEventListener('click', async () => {
      const name = await ask('New environment', 'New Environment');
      if (!name?.trim()) return;
      const environment = await api('/environments', { name: name.trim() });
      await refresh();
      $('#environmentSelect').value = environment.id;
      await api('/environment/active', { environmentId: environment.id });
      await refresh();
    });
    $('#editEnvironmentButton').addEventListener('click', () => {
      const environment = state.data.environments.find((item) => item.id === $('#environmentSelect').value);
      if (!environment) return toast('Choose an environment first');
      app.collections.editEnvironment(environment).catch(showError);
    });
    $('#environmentSelect').addEventListener('change', async (event) => { await api('/environment/active', { environmentId: event.target.value }); await refresh(); });
  }

  function bind() {
    app.mcp.bindMcp();
    app.editor.bindRequestFields();
    app.collections.bindCollections();
    app.mockEditor.bindMockExamples();
    app.editor.bindGrpcDependencies();
    app.flows.bindFlows();
    app.editor.bindRequestActions();
    app.runner.bindRunner();
    app.performance.bindPerformance();
    app.cookieEditor.bindCookies();
    app.transfers.bindImportsAndExports();
    bindWorkspace();
    app.response.bindResponse();
  }

  const workbench = window.PostgirlWorkbench({
    state, api, ask, showError, allRequests, requestDefaults, loadEditor: app.editor.loadEditor, readPairRows: app.editor.readPairRows,
    renderPairRows: app.editor.renderPairRows,
    renderAuthFields: app.auth.renderAuthFields,
    renderBodyMode: app.editor.renderBodyMode,
    closeSocket: app.connections.closeSocket,
    closeMqtt: app.connections.closeMqtt,
    showResult: app.response.showResult
  });
  const workspaceGit = window.PostgirlWorkspaceGit({ state, api, refresh, resetWorkspaceView, toast });
  const setRequest = workbench.open;
  function openCollection(id) {
    const collection = state.data.collections.find((item) => item.id === id);
    if (collection) setRequest(allRequests(collection)[0] || requestDefaults(), id);
  }

  Object.assign(app, { refresh, resetWorkspaceView, workbench, workspaceGit, setRequest, openCollection });
  bind();
  refresh().then(() => workbench.start()).catch(showError);
}
