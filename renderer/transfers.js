'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, ask, variableScope, showError, downloadJson } = app;

  async function exportLocalBackup() {
    const passphrase = await ask('Encrypt local backup', '', 'The backup contains all workspaces and local settings. Use at least 12 characters; keep the passphrase separately.', { inputType: 'password', submitLabel: 'Create backup' });
    if (passphrase == null) return;
    try {
      const backup = await api('/backup/export', { passphrase });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      downloadJson(`postgirl-backup-${stamp}.json`, backup);
      toast('Encrypted local backup exported');
    } catch (error) { showError(error); }
  }

  async function restoreLocalBackupFile(file) {
    if (!file) return;
    if (file.size > 48 * 1024 * 1024) return showError(new Error('Backup files are limited to 48 MiB.'));
    try {
      const envelope = JSON.parse(await file.text());
      const passphrase = await ask('Decrypt local backup', '', 'Enter the passphrase used when this backup was created.', { inputType: 'password', submitLabel: 'Unlock backup' });
      if (passphrase == null) return;
      if (!await ask('Replace local data?', '', 'Restoring replaces every saved workspace, Collection, Flow, environment, API spec, history entry and Performance report on this device.', { noInput: true, submitLabel: 'Replace local data' })) return;
      await api('/backup/import', { backup: envelope, passphrase });
      await app.resetWorkspaceView(true);
      toast('Local backup restored');
    } catch (error) { showError(error); }
  }

  function exportCollection(collection) {
    api(`/export/collection/${collection.id}`).then((data) => {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${collection.name.replace(/[^\w.-]+/g, '_')}.postgirl_collection.json`;
      link.click();
      URL.revokeObjectURL(link.href);
    }).catch(showError);
  }

  async function importJson(content, file) {
    const document = JSON.parse(content);
    if (isGraphqlIntrospectionDocument(document)) {
      await importGraphqlSchema(document);
    } else if (document?.version === 1 && Array.isArray(document.collections)) {
      await importDataBackup(document);
    } else if ((document.openapi || document.swagger) && document.paths) {
      await importOpenApiDocument(document);
    } else if (document.log && Array.isArray(document.log.entries)) {
      const imported = await api('/import/har', { source: document, name: file.name });
      await app.refresh(); app.openCollection(imported.collection.id);
      const warning = imported.warnings?.length ? ` · ${imported.warnings.length} warning(s): ${imported.warnings[0]}` : '';
      toast(`Imported ${imported.collection.name}${warning}`);
    } else if (variableScope(document) === 'globals'
      || Array.isArray(document) && document.every((item) => item && typeof item === 'object'
        && !Array.isArray(item) && Object.hasOwn(item, 'key') && Object.hasOwn(item, 'value'))) {
      const imported = await api('/import/globals', document);
      await app.refresh();
      toast(imported.imported ? `Imported ${imported.imported} Global variable${imported.imported === 1 ? '' : 's'}` : 'No Global variables to import');
    } else if (variableScope(document) === 'environment' || Array.isArray(document.values) && !document.item) {
      const environment = await api('/import/environment', document);
      await app.refresh(); $('#environmentSelect').value = environment.id;
      await api('/environment/active', { environmentId: environment.id });
      await app.refresh();
      toast(`Imported environment ${environment.name}`);
    } else {
      const collection = await api('/import/collection', document);
      await app.refresh();
      app.openCollection(collection.id);
      toast(`Imported ${collection.name}`);
    }
  }

  async function importCollection(file) {
    try {
      if (/\.har$/i.test(file.name || '') && file.size > 25 * 1024 * 1024) throw new Error('HAR file exceeds the 25 MiB import limit.');
      if (/\.(?:graphql|gql)$/i.test(file.name || '') && file.size > 10 * 1024 * 1024) throw new Error('GraphQL schema exceeds the 10 MiB import limit.');
      const content = await file.text();
      if (/\.(?:graphql|gql)$/i.test(file.name || '')) {
        await importGraphqlSchema(content); return;
      } else if (/\.(?:yaml|yml)$/i.test(file.name || '')) {
        await importOpenApiDocument(content); return;
      }
      await importJson(content, file);
    } catch (error) { showError(error); }
  }

  function isGraphqlIntrospectionDocument(document) {
    const schema = document?.__schema || document?.data?.__schema;
    return Boolean(schema && typeof schema === 'object' && Array.isArray(schema.types));
  }

  async function importGraphqlSchema(source) {
    state.graphqlImportContent = source;
    $('#graphqlImportDepth').value = '1';
    $('#graphqlIncludeDeprecated').checked = false;
    $('#graphqlOptimizeConversion').checked = false;
    $('#graphqlImportBackdrop').classList.remove('hidden');
    $('#graphqlImportDepth').focus();
  }

  async function submitGraphqlImport() {
    if (state.graphqlImportContent === null) return;
    const depth = Number($('#graphqlImportDepth').value);
    if (!Number.isInteger(depth) || depth < 1 || depth > 4) throw new Error('GraphQL selection depth must be an integer from 1 to 4.');
    const collection = await api('/import/graphql-schema', {
      source: state.graphqlImportContent,
      options: {
        depth,
        includeDeprecatedFields: $('#graphqlIncludeDeprecated').checked,
        optimizeConversion: $('#graphqlOptimizeConversion').checked
      }
    });
    state.graphqlImportContent = null;
    $('#graphqlImportBackdrop').classList.add('hidden');
    await app.refresh(); app.openCollection(collection.id);
    toast(`Imported ${collection.name}`);
  }

  async function importDataBackup(document) {
    const summary = await api('/import/data-backup/inspect', { source: document });
    const omitted = (summary.unsupported || []).filter((section) => section.count > 0);
    if (omitted.length) {
      const details = omitted.map((section) => `${section.label}: ${section.count}`).join('\n');
      const confirmed = await ask('Import data backup?', '', `These sections are not supported and will be skipped:\n${details}\n\nValid collections, environments, globals and header presets will be merged into the active workspace.`, { noInput: true, submitLabel: 'Import' });
      if (!confirmed) return;
    }
    const imported = await api('/import/data-backup', { source: document });
    await app.refresh();
    if (imported.collectionIds?.length) app.openCollection(imported.collectionIds[0]);
    const { collections, environments, globals } = imported.imported;
    const summaryText = `Imported ${collections} collection(s), ${environments} environment(s), ${globals} Global variable(s)${imported.imported.headerPresets ? ', ' + imported.imported.headerPresets + ' header preset(s)' : ''}`;
    const skipped = imported.unsupported?.reduce((sum, section) => sum + section.count, 0) || 0;
    toast(skipped ? `${summaryText}; skipped ${skipped} unsupported item(s)` : summaryText);
  }

  async function importOpenApiDocument(content) {
    const inspection = await api('/import/openapi/media-types', { source: content });
    const contentTypes = inspection.contentTypes || [];
    if (contentTypes.length > 1) {
      state.openApiImportContent = content;
      const select = $('#openapiContentTypeSelect'); select.replaceChildren();
      for (const type of contentTypes) { const option = document.createElement('option'); option.value = type; option.textContent = type; select.append(option); }
      $('#openapiImportBackdrop').classList.remove('hidden');
      select.focus();
      return;
    }
    await submitOpenApiImport(content, contentTypes[0] || null);
  }

  async function submitOpenApiImport(content, preferredContentType) {
    const collection = await api('/import/openapi', { source: content, preferredContentType });
    state.openApiImportContent = null;
    $('#openapiImportBackdrop').classList.add('hidden');
    await app.refresh();
    app.openCollection(collection.id);
    toast(`Imported API ${collection.name}`);
  }

  async function renderApiSpecs() {
    const list = $('#apiSpecList'); const status = $('#apiSpecStatus');
    list.replaceChildren();
    status.textContent = 'Loading local API specifications…';
    try {
      const { specs } = await api('/specs');
      status.textContent = specs.length ? `${specs.length} specification${specs.length === 1 ? '' : 's'} in this workspace.` : 'No API specifications in this workspace.';
      for (const spec of specs) {
        const row = document.createElement('article');
        row.className = 'api-spec-row';
        const details = document.createElement('div');
        details.className = 'api-spec-details';
        const title = document.createElement('strong');
        title.textContent = spec.name;
        const version = document.createElement('small');
        const linked = spec.collections?.length || 0;
        version.textContent = `${spec.format.toUpperCase()}${spec.version ? ` · OpenAPI/Swagger ${spec.version}` : ''} · ${linked} linked Collection${linked === 1 ? '' : 's'}`;
        details.append(title, version);
        const actions = document.createElement('div');
        actions.className = 'api-spec-actions';
        const inspect = document.createElement('button');
        inspect.type = 'button';
        inspect.textContent = 'Inspect source';
        inspect.addEventListener('click', async () => {
          try {
            const full = await api(`/specs/${encodeURIComponent(spec.id)}`);
            $('#apiSpecBackdrop').classList.add('hidden');
            $('#responseSummary').textContent = `API specification · ${full.name} · ${full.version || full.format.toUpperCase()}`;
            $('#responseMeta').textContent = 'Local specification source';
            app.response.showResponseText(full.source);
            $('#testResults').replaceChildren();
          } catch (error) { showError(error); }
        });
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Edit source';
        edit.addEventListener('click', async () => {
          try {
            const full = await api(`/specs/${encodeURIComponent(spec.id)}`);
            $('#apiSpecBackdrop').classList.add('hidden');
            const source = await ask('Edit API specification', full.source, 'The document is validated locally before it is saved.', { multiline: true, submitLabel: 'Save' });
            if (source === null) return void openApiSpecs();
            await api(`/specs/${encodeURIComponent(spec.id)}`, { source }, 'PUT');
            toast('API specification saved locally'); await openApiSpecs();
          } catch (error) { showError(error); await openApiSpecs(); }
        });
        const generate = document.createElement('button');
        generate.type = 'button';
        generate.textContent = 'Generate Collection';
        generate.addEventListener('click', async () => {
          try {
            const collection = await api(`/specs/${encodeURIComponent(spec.id)}/collections`, {});
            $('#apiSpecBackdrop').classList.add('hidden');
            await app.refresh();
            app.openCollection(collection.id);
            toast(`Generated ${collection.name} from ${spec.name}`);
          } catch (error) { showError(error); }
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'quiet';
        remove.textContent = 'Delete';
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try { await api(`/specs/${encodeURIComponent(spec.id)}`, undefined, 'DELETE'); await renderApiSpecs(); toast('API specification deleted'); }
          catch (error) { remove.disabled = false; showError(error); }
        });
        actions.append(inspect, edit, generate, remove);
        row.append(details, actions);
        list.append(row);
      }
    } catch (error) {
      list.replaceChildren();
      status.textContent = 'Could not load local API specifications.';
      showError(error);
    }
  }

  async function openApiSpecs() {
    $('#apiSpecBackdrop').classList.remove('hidden');
    $('#apiSpecClose').focus();
    await renderApiSpecs();
  }

  async function importApiSpecFile(file) {
    if (file.size > 10 * 1024 * 1024) return showError(new Error('API specification files are limited to 10 MiB.'));
    try {
      const source = await file.text();
      const spec = await api('/specs', { source });
      toast(`Imported API specification ${spec.name}`); await renderApiSpecs();
    } catch (error) { showError(error); }
  }

  async function importCurl() {
    const source = await ask('Import cURL command', '', 'Paste one curl command. It is parsed locally; the command is never executed.', { multiline: true, submitLabel: 'Import' });
    if (source == null || !source.trim()) return;
    try {
      const imported = await api('/import/curl', { source });
      await app.refresh();
      const request = imported.collection.items[0];
      if (request) app.setRequest(request, imported.collection.id);
      if (imported.warnings?.length) {
        $('#responseSummary').textContent = `Imported ${imported.collection.name} · file references need selection`;
        app.response.showResponseText(imported.warnings.join('\n'));
        toast(`Imported with ${imported.warnings.length} file warning(s)`);
      }
      else toast(`Imported ${imported.collection.name}`);
    } catch (error) { showError(error); }
  }

  async function exportEnvironment() {
    const environment = state.data.environments.find((item) => item.id === $('#environmentSelect').value);
    if (!environment || environment.builtIn) return toast('Choose an environment first');
    try {
      const data = await api(`/export/environment/${environment.id}`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${environment.name.replace(/[^\w.-]+/g, '_')}.postgirl_environment.json`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) { showError(error); }
  }

  async function exportGlobals() {
    try {
      const data = await api('/export/globals');
      const workspace = state.data?.workspaces.find((item) => item.id === state.data.activeWorkspaceId);
      const name = workspace?.name || 'Workspace';
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${name.replace(/[^\w.-]+/g, '_')}.postgirl_globals.json`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) { showError(error); }
  }

  async function scanLocalSecrets() {
    try {
      const result = await api('/secret-scan', {});
      $('#responseSummary').textContent = `Local secret scan · ${result.findings.length} finding(s)`;
      $('#responseMeta').textContent = 'Scanned on this device';
      app.response.showResponseText(result.findings.length
        ? result.findings.map((item) => `${item.rule} · ${item.location} · ${item.preview}`).join('\n')
        : 'No matching secrets found.');
      $('#testResults').replaceChildren();
    } catch (error) { showError(error); }
  }

  function bindImportsAndExports() {
    $('#apiSpecsButton').addEventListener('click', openApiSpecs);
    $('#apiSpecImportButton').addEventListener('click', () => $('#apiSpecFile').click());
    $('#apiSpecFile').addEventListener('change', (event) => {
      const file = event.currentTarget.files?.[0];
      if (file) void importApiSpecFile(file);
      event.currentTarget.value = '';
    });
    $('#apiSpecClose').addEventListener('click', () => $('#apiSpecBackdrop').classList.add('hidden'));
    $('#apiSpecBackdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) $('#apiSpecBackdrop').classList.add('hidden');
    });
    $('#importButton').addEventListener('click', () => $('#importFile').click());
    $('#exportBackupButton').addEventListener('click', exportLocalBackup);
    $('#importBackupButton').addEventListener('click', () => { $('#backupFile').value = ''; $('#backupFile').click(); });
    $('#backupFile').addEventListener('change', (event) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) void restoreLocalBackupFile(file);
    });
    $('#importCurlButton').addEventListener('click', importCurl);
    $('#importFile').addEventListener('change', (event) => { if (event.target.files[0]) importCollection(event.target.files[0]); event.target.value = ''; });
    $('#openapiImportCancel').addEventListener('click', () => { state.openApiImportContent = null; $('#openapiImportBackdrop').classList.add('hidden'); });
    $('#openapiImportBackdrop').addEventListener('click', (event) => { if (event.target === event.currentTarget) $('#openapiImportCancel').click(); });
    $('#openapiImportConfirm').addEventListener('click', () => {
      if (state.openApiImportContent === null) return;
      void submitOpenApiImport(state.openApiImportContent, $('#openapiContentTypeSelect').value).catch(showError);
    });
    $('#graphqlImportCancel').addEventListener('click', () => {
      state.graphqlImportContent = null;
      $('#graphqlImportBackdrop').classList.add('hidden');
    });
    $('#graphqlImportBackdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) $('#graphqlImportCancel').click();
    });
    $('#graphqlImportConfirm').addEventListener('click', () => { void submitGraphqlImport().catch(showError); });
    $('#secretScanButton').addEventListener('click', scanLocalSecrets);
  }

  app.transfers = { exportCollection, importCollection, exportEnvironment, exportGlobals, bindImportsAndExports };
}
