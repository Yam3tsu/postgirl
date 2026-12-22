'use strict';

{
  const app = window.Postgirl;
  const { $, state, requestDefaults, api, toast, ask, allRequests, findCollectionItem, showError } = app;

  function renderCollections() {
    const root = $('#collectionList'); root.replaceChildren();
    const search = $('#collectionSearch').value.trim().toLowerCase();
    for (const collection of state.data?.collections || []) {
      const matches = (item) => [collection.name, item.displayPath, item.url, item.method].join(' ').toLowerCase().includes(search);
      if (search && !matches({}) && !allRequests(collection).some(matches)) continue;
      const group = document.createElement('section');
      group.className = 'collection';
      group.addEventListener('dragover', (event) => event.preventDefault());
      group.addEventListener('drop', (event) => {
        event.preventDefault();
        if (event.target !== group) return;
        dropCollectionItem(event, collection.id, null, null);
      });
      const head = document.createElement('div');
      head.className = 'collection-head';
      const caret = document.createElement('span');
      caret.textContent = '▾';
      caret.className = 'muted';
      const title = document.createElement('span');
      title.className = 'collection-name';
      title.textContent = collection.name;
      const menu = document.createElement('button');
      menu.className = 'collection-menu';
      menu.textContent = '⋯';
      menu.title = 'Collection options';
      menu.addEventListener('click', (event) => { event.stopPropagation(); collectionMenu(collection); });
      head.append(caret, title, menu); head.addEventListener('click', () => {
        if (state.selectedCollectionId !== collection.id) return app.openCollection(collection.id);
        state.selectedFolderId = null;
        renderCollections();
      });
      head.addEventListener('dragover', (event) => { event.preventDefault(); head.classList.add('drag-over'); });
      head.addEventListener('dragleave', () => head.classList.remove('drag-over'));
      head.addEventListener('drop', (event) => {
        event.preventDefault();
        event.stopPropagation();
        head.classList.remove('drag-over');
        dropCollectionItem(event, collection.id, null, null);
      });
      group.append(head);
      const requestInfo = new Map(allRequests(collection).map((request) => [request.id, request]));
      const appendItems = (items, depth = 0, parentFolderId = null) => {
        for (const item of items || []) {
          if (Array.isArray(item.item)) {
            const row = document.createElement('div');
            row.className = `folder-item${item.id === state.selectedFolderId ? ' selected' : ''}`;
            row.style.paddingLeft = `${12 + depth * 14}px`;
            const label = $('#collectionFolderLabel').content.firstElementChild.cloneNode(true);
            label.querySelector('span').textContent = item.name;
            label.title = item.name;
            label.addEventListener('click', () => {
              if (state.selectedCollectionId !== collection.id) app.setRequest({ ...requestDefaults(), folderId: item.id }, collection.id);
              state.selectedFolderId = item.id;
              renderCollections();
            });
            const actions = document.createElement('button');
            actions.className = 'folder-menu';
            actions.textContent = '⋯';
            actions.title = `Folder options: ${item.name}`;
            actions.addEventListener('click', (event) => { event.stopPropagation(); folderMenu(collection, item); });
            enableItemDrag(row, collection.id, item, parentFolderId);
            label.addEventListener('dragover', (event) => { event.preventDefault(); event.stopPropagation(); label.classList.add('drag-over'); });
            label.addEventListener('dragleave', () => label.classList.remove('drag-over'));
            label.addEventListener('drop', (event) => {
              event.preventDefault();
              event.stopPropagation();
              label.classList.remove('drag-over');
              dropCollectionItem(event, collection.id, item.id, null);
            });
            row.append(label, actions);
            group.append(row);
            appendItems(item.item, depth + 1, item.id);
          } else {
            const request = requestInfo.get(item.id) || item;
            if (!matches(request)) continue;
            const row = document.createElement('div');
            row.className = `request-item${request.id === state.selectedRequestId ? ' selected' : ''}`;
            row.style.paddingLeft = `${24 + depth * 14}px`;
            const method = document.createElement('span');
            method.className = `method-tag ${(request.method || 'GET').toLowerCase()}`;
            method.textContent = request.method || 'GET';
            const name = document.createElement('span');
            name.textContent = request.name || request.url || 'Request';
            name.title = request.displayPath;
            row.append(method, name);
            row.addEventListener('click', () => app.setRequest(request, collection.id));
            enableItemDrag(row, collection.id, item, parentFolderId);
            group.append(row);
          }
        }
      };
      appendItems(collection.items);
      root.append(group);
    }
    if (!state.data?.collections?.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Create a collection to save requests.';
      root.append(empty);
    }
    const editVariables = $('#editCollectionVariablesButton');
    if (editVariables) editVariables.disabled = !state.data?.collections?.some((item) => item.id === state.selectedCollectionId);
    renderRequestFolders(state.selectedFolderId);
    renderScriptParents();
  }

  function enableItemDrag(row, collectionId, item, parentFolderId) {
    row.draggable = true;
    row.dataset.collectionId = collectionId;
    row.dataset.itemId = item.id;
    row.dataset.parentFolderId = parentFolderId || '';
    row.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', JSON.stringify({ collectionId, itemId: item.id }));
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragover', (event) => { event.preventDefault(); row.classList.add('drag-over'); });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      row.classList.remove('drag-over');
      dropCollectionItem(event, collectionId, parentFolderId, item.id);
    });
  }

  function dropCollectionItem(event, collectionId, targetFolderId, beforeItemId) {
    try {
      const data = JSON.parse(event.dataTransfer?.getData('text/plain') || '{}');
      if (!data.itemId || !data.collectionId) return;
      const sourceCollection = state.data?.collections.find((item) => item.id === data.collectionId);
      const draggedItem = findCollectionItem(sourceCollection?.items, data.itemId);
      const carriesSelectedRequest = Boolean(state.selectedRequestId && draggedItem
        && allRequests({ items: [draggedItem] }).some((item) => item.id === state.selectedRequestId));
      api('/items/move', { sourceCollectionId: data.collectionId, targetCollectionId: collectionId, itemId: data.itemId, targetFolderId, beforeItemId })
        .then(async (result) => {
          if (carriesSelectedRequest) state.selectedCollectionId = result.targetCollectionId;
          await app.refresh();
          if (carriesSelectedRequest) {
            const target = state.data.collections.find((item) => item.id === result.targetCollectionId);
            state.selectedFolderId = allRequests(target).find((item) => item.id === state.selectedRequestId)?.folderId || result.folderId;
            renderCollections();
          }
          toast('Item moved');
        })
        .catch(showError);
    } catch (error) { showError(error); }
  }

  function renderRequestFolders(selectedFolderId = state.selectedFolderId) {
    const select = $('#requestFolder');
    if (!select) return;
    select.replaceChildren();
    const root = document.createElement('option');
    root.value = '';
    root.textContent = 'Collection root';
    select.append(root);
    const collection = state.data?.collections?.find((item) => item.id === state.selectedCollectionId);
    const appendFolders = (items, depth = 0) => {
      for (const item of items || []) {
        if (!Array.isArray(item.item)) continue;
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = `${'　'.repeat(depth)}${item.name}`;
        select.append(option);
        appendFolders(item.item, depth + 1);
      }
    };
    appendFolders(collection?.items);
    select.value = selectedFolderId || '';
    state.selectedFolderId = select.value || null;
  }

  async function createFolder(parentId = $('#requestFolder').value || null) {
    if (!state.selectedCollectionId) return toast('Select or create a collection first');
    const name = await ask('New folder', 'New folder');
    if (!name?.trim()) return;
    try {
      const folder = await api('/folders', { collectionId: state.selectedCollectionId, parentId, name: name.trim() });
      state.selectedFolderId = folder.id;
      await app.refresh(); renderCollections(); toast('Folder saved locally');
    } catch (error) { showError(error); }
  }

  function renderScriptParents() {
    const root = $('#scriptParents');
    root.replaceChildren();
    const collection = state.data?.collections.find((item) => item.id === state.selectedCollectionId);
    if (!collection) { root.textContent = 'Save in a collection to add shared scripts.'; return; }
    const parents = (items) => {
      for (const folder of items || []) {
        if (!Array.isArray(folder.item)) continue;
        if (folder.id === state.selectedFolderId) return [folder];
        const nested = parents(folder.item);
        if (nested) return [folder, ...nested];
      }
    };
    const chain = [collection, ...(state.selectedFolderId ? parents(collection.items) || [] : [])];
    for (const item of chain) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'quiet';
      button.textContent = item.name + (item.preRequest || item.tests ? ' · Edit' : ' · Add');
      button.addEventListener('click', () => editSharedScripts(collection, item));
      root.append(button);
    }
  }

  function editSharedScripts(collection, owner) {
    const backdrop = $('#sharedScriptsBackdrop');
    const folder = owner !== collection;
    $('#sharedScriptsTitle').textContent = (folder ? 'Folder' : 'Collection') + ' scripts · ' + owner.name;
    $('#sharedPreRequest').value = owner.preRequest || '';
    $('#sharedTests').value = owner.tests || '';
    backdrop.classList.remove('hidden');
    $('#sharedPreRequest').focus();
    $('#sharedScriptsForm').onsubmit = async (event) => {
      event.preventDefault();
      try {
        const route = folder ? `/folders/${collection.id}/${owner.id}` : `/collections/${collection.id}`;
        await api(route, { preRequest: $('#sharedPreRequest').value, tests: $('#sharedTests').value }, 'PATCH');
        backdrop.classList.add('hidden');
        await app.refresh();
        toast('Shared scripts saved');
      } catch (error) { showError(error); }
    };
  }

  async function folderMenu(collection, folder) {
    if (state.selectedCollectionId !== collection.id) app.openCollection(collection.id);
    const action = await ask(`Folder: ${folder.name}`, 'rename', 'Type rename, add, scripts, or delete.');
    if (action === 'rename') {
      const name = await ask('Rename folder', folder.name);
      if (!name?.trim()) return;
      try { await api(`/folders/${collection.id}/${folder.id}`, { name: name.trim() }, 'PATCH'); await app.refresh(); toast('Folder renamed'); }
      catch (error) { showError(error); }
    } else if (action === 'scripts') editSharedScripts(collection, folder);
    else if (action === 'add') await createFolder(folder.id);
    else if (action === 'delete' && await ask('Delete folder?', '', `Delete “${folder.name}” and all nested requests?`, { noInput: true, submitLabel: 'Delete' })) {
      try {
        await api(`/folders/${collection.id}/${folder.id}`, null, 'DELETE');
        if (state.selectedFolderId === folder.id) state.selectedFolderId = null;
        await app.refresh(); toast('Folder deleted');
      } catch (error) { showError(error); }
    }
  }

  async function collectionMenu(collection) {
    const action = await ask(`Collection: ${collection.name}`, 'rename', 'Type rename, export, scripts, or delete.');
    if (action === 'rename') {
      const name = await ask('Rename collection', collection.name);
      if (name?.trim()) api(`/collections/${collection.id}`, { name: name.trim() }, 'PATCH').then(app.refresh).catch(showError);
    } else if (action === 'scripts') editSharedScripts(collection, collection);
    else if (action === 'export') app.transfers.exportCollection(collection);
    else if (action === 'delete' && await ask('Delete collection?', '', `Delete “${collection.name}” and its saved requests?`, { noInput: true, submitLabel: 'Delete' })) api(`/collections/${collection.id}`, null, 'DELETE').then(app.refresh).catch(showError);
  }

  function renderEnvironments() {
    const select = $('#environmentSelect'); select.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = 'No Environment';
    select.append(none);
    for (const env of state.data?.environments || []) {
      if (env.builtIn) continue;
      const option = document.createElement('option');
      option.value = env.id;
      option.textContent = env.name;
      select.append(option);
    }
    select.value = state.data?.activeEnvironmentId || '';
  }

  function renderWorkspaces() {
    const select = $('#workspaceSelect');
    if (!select) return;
    select.replaceChildren();
    for (const workspace of state.data?.workspaces || []) {
      const option = document.createElement('option');
      option.value = workspace.id;
      option.textContent = workspace.name + (state.data.gitWorkspaceIds?.includes(workspace.id) ? ' · Git' : '');
      select.append(option);
    }
    select.value = state.data?.activeWorkspaceId || '';
  }

  function renderHistory() {
    const root = $('#historyList'); root.replaceChildren();
    const search = $('#historySearch').value.trim().toLowerCase();
    const history = state.data?.history || [];
    $('#clearHistory').disabled = !history.length;
    for (const entry of history) {
      if (!`${entry.method} ${entry.url}`.toLowerCase().includes(search)) continue;
      const row = document.createElement('div'); row.className = 'history-row';
      const button = document.createElement('button');
      button.className = 'history-entry';
      const method = document.createElement('b');
      method.className = 'method-tag ' + entry.method.toLowerCase();
      method.textContent = entry.method;
      const url = document.createElement('span');
      url.textContent = entry.url;
      url.title = entry.url;
      button.append(method, url);
      button.addEventListener('click', () => {
        const request = { ...entry.request, id: null, folderId: null };
        if (entry.method === 'gRPC') { request.method = 'GRPC'; request.url = request.grpc.target; }
        const collection = state.data.collections.find((item) => item.id === request.collectionId);
        app.setRequest(request, collection?.id || state.selectedCollectionId);
      });
      const remove = document.createElement('button');
      remove.className = 'remove-history';
      remove.textContent = '×'; remove.title = 'Delete history entry';
      remove.onclick = () => deleteHistory(entry.id);
      row.append(button, remove); root.append(row);
    }
    if (!root.children.length) {
      const message = document.createElement('span');
      message.className = 'empty';
      message.textContent = history.length ? 'No matching history.' : 'Requests you send will appear here.';
      root.append(message);
    }
  }

  async function deleteHistory(id) {
    if (!id && !await ask('Clear history?', '', 'Delete the history of this workspace?', { noInput: true, submitLabel: 'Clear' })) return;
    try { await api(id ? '/history/' + id : '/history', undefined, 'DELETE'); await app.refresh(); }
    catch (error) { showError(error); }
  }

  async function editEnvironment(environment) {
    if (!environment) return;
    const suggested = JSON.stringify(Object.fromEntries((environment.values || []).map((item) => [item.key, item.value])), null, 2);
    const text = await ask('Edit environment values', suggested, 'Enter key-value pairs as a JSON object.');
    if (text == null) return;
    let values;
    try { values = JSON.parse(text); if (!values || Array.isArray(values) || typeof values !== 'object') throw new Error(); }
    catch { return showError(new Error('Enter a valid JSON object.')); }
    await api(`/environments/${environment.id}`, { name: environment.name, values: Object.entries(values).map(([key, raw]) => {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
      return { key, value: String(item.value ?? ''), enabled: item.enabled !== false, secret: item.secret === true };
    }) }, 'PUT');
    await app.refresh(); toast('Environment saved locally');
  }

  async function editCollectionVariables(collection) {
    if (!collection) return toast('Select a collection first');
    const suggested = JSON.stringify(Object.fromEntries((collection.variables || []).map((item) => [item.key, {
      value: item.value ?? '', enabled: item.enabled !== false, ...(item.secret ? { secret: true } : {}),
      ...(item.description ? { description: item.description } : {})
    }])), null, 2);
    const text = await ask('Edit Collection variables', suggested,
      'Enter a JSON object. Use {"value":"…","secret":true} to store a variable as a secret.', { multiline: true, submitLabel: 'Save' });
    if (text == null) return;
    let values;
    try {
      values = JSON.parse(text);
      if (!values || Array.isArray(values) || typeof values !== 'object') throw new Error();
    } catch { return showError(new Error('Enter a valid JSON object.')); }
    const variables = Object.entries(values).map(([key, raw]) => {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
      return { key, value: String(item.value ?? ''), enabled: item.enabled !== false, secret: item.secret === true,
        ...(item.description !== undefined ? { description: String(item.description) } : {}) };
    });
    await api(`/collections/${collection.id}`, { name: collection.name, variables }, 'PATCH');
    await app.refresh(); toast('Collection variables saved locally');
  }

  async function editGlobals() {
    const workspaceId = state.data?.activeWorkspaceId;
    const record = (state.data?.globals || []).find((item) => item.workspaceId === workspaceId);
    const suggested = JSON.stringify(Object.fromEntries((record?.values || []).map((item) => [item.key, {
      value: item.value ?? '', enabled: item.enabled !== false, type: item.type || (item.secret ? 'secret' : 'default'),
      ...(item.contentType !== undefined ? { contentType: item.contentType } : {}),
      ...(item.description !== undefined ? { description: item.description } : {})
    }])), null, 2);
    const text = await ask('Edit Globals', suggested,
      'Enter workspace-wide variables as a JSON object. Use {"value":"…","type":"secret"} for a secret.', { multiline: true, submitLabel: 'Save' });
    if (text == null) return;
    let values;
    try {
      values = JSON.parse(text);
      if (!values || Array.isArray(values) || typeof values !== 'object') throw new Error();
    } catch { return showError(new Error('Enter a valid JSON object.')); }
    const entries = Object.entries(values).map(([key, raw]) => {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
      return {
        key, value: String(item.value ?? ''), enabled: item.enabled !== false,
        type: String(item.type || (item.secret === true ? 'secret' : 'default')),
        secret: item.secret === true || item.type === 'secret',
        ...(item.contentType !== undefined ? { contentType: String(item.contentType) } : {}),
        ...(item.description !== undefined ? { description: String(item.description) } : {})
      };
    });
    await api('/globals', { values: entries }, 'PUT');
    await app.refresh(); toast('Globals saved locally');
  }

  function bindCollections() {
    $('#newCollectionButton').addEventListener('click', async () => {
      const name = await ask('New collection', 'New Collection');
      if (!name?.trim()) return;
      const collection = await api('/collections', { name: name.trim() });
      await app.refresh(); app.setRequest(requestDefaults(), collection.id);
    });
    $('#newFolderButton').addEventListener('click', () => createFolder());
    $('#newRequestButton').addEventListener('click', () => {
      app.setRequest({ ...requestDefaults(), folderId: state.selectedFolderId }, state.selectedCollectionId);
      $('#url').focus();
    });
    $('#collectionSearch').oninput = renderCollections;
    $('#historySearch').oninput = renderHistory;
    $('#clearHistory').onclick = () => deleteHistory();
    $('#duplicateRequestButton').addEventListener('click', app.editor.duplicateRequest);
    $('#requestFolder').addEventListener('change', (event) => { state.selectedFolderId = event.target.value || null; renderScriptParents(); });
    $('#sharedScriptsCancel').addEventListener('click', () => $('#sharedScriptsBackdrop').classList.add('hidden'));
    $('#deleteRequestButton').addEventListener('click', async () => {
      if (!state.selectedRequestId || !state.selectedCollectionId) return;
      if (!await ask('Delete request?', '', 'Delete this saved request?', { noInput: true, submitLabel: 'Delete' })) return;
      try { await api(`/requests/${state.selectedCollectionId}/${state.selectedRequestId}`, null, 'DELETE'); app.workbench.deleted(); await app.refresh(); }
      catch (error) { showError(error); }
    });
  }

  app.collections = {
    renderCollections, renderEnvironments, renderWorkspaces, renderHistory, editEnvironment,
    editCollectionVariables, editGlobals, bindCollections
  };
}
