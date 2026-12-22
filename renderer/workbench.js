// The session stores only saved request IDs. Keep drafts and responses in this window.
class Workbench {
  constructor({ state, api, ask, showError, allRequests, requestDefaults, loadEditor, readPairRows,
    renderPairRows, renderAuthFields, renderBodyMode, closeSocket, closeMqtt, showResult }) {
    Object.assign(this, {
      state, api, ask, showError, allRequests, requestDefaults, loadEditor, readPairRows,
      renderPairRows, renderAuthFields, renderBodyMode, closeSocket, closeMqtt, showResult
    });
    this.$ = (selector) => document.querySelector(selector);
    this.sessions = new Map();
    this.writing = Promise.resolve();
    this.collection = (id) => this.state.data.collections.find((item) => item.id === id);
    this.requests = new WeakMap();
    this.reference = (tab) => ({ collectionId: tab.collectionId, requestId: tab.model.id });
    this.create = (model, collectionId) => ({ model, collectionId, revision: 0 });
    this.fresh = () => this.create(this.requestDefaults(), this.state.selectedCollectionId);
    this.panels = this.$('#panels');
    this.splitter = this.$('#splitter');
    this.bindEvents();
  }

  saved(ref) {
    const owner = this.collection(ref.collectionId);
    if (!owner) return null;
    // Each refresh loads new collection objects. Index each at most once.
    if (!this.requests.has(owner)) this.requests.set(owner, new Map(this.allRequests(owner).map((item) => [item.id, item])));
    return this.requests.get(owner).get(ref.requestId);
  }

  persist() {
    const savedTabs = this.session.tabs.filter((tab) => tab.model.id);
    const input = {
      workspaceId: this.session.id, layout: this.session.layout, tabs: savedTabs.map(this.reference),
      activeIndex: Math.max(0, savedTabs.indexOf(this.active))
    };
    const next = JSON.stringify(input);
    if (this.session.last === next) return;
    this.session.last = next;
    const owner = this.session;
    this.writing = this.writing.then(async () => {
      if (owner !== this.session || owner.last !== next) return;
      await this.api('/editor-session', input, 'PUT');
    }).catch((error) => {
      if (this.session === owner) { owner.last = null; this.showError(error); }
    });
  }

  // Snapshot the controls directly so unfinished JSON or script edits don't
  // have to pass request validation just to switch tabs.
  capture() {
    if (!this.active) return;
    this.active.panel = this.$('[data-tab].active')?.dataset.tab;
    this.active.model = this.state.currentRequest;
    this.active.model.folderId = this.state.selectedFolderId;
    if (!this.active.dirty) return;
    const fields = {};
    for (const field of document.querySelectorAll('.editor-card :is(input,textarea,select)[id], #method, #url, #requestNameInput')) {
      if (field.type === 'file' || field.id === 'requestFolder') continue;
      fields[field.id] = field.type === 'checkbox' ? field.checked : field.value;
    }
    this.active.draft = {
      fields, linkedQuery: this.state.linkedQuery, lastUrl: this.state.lastUrl,
      query: this.readPairRows('#queryRows', false), body: this.readPairRows('#bodyRows', true),
      auth: Array.from(document.querySelectorAll('#authFields [data-key]'), (input) => ({ key: input.dataset.key, value: input.value })),
      binary: { ...this.$('#binaryFile').dataset }, binaryName: this.$('#binaryFileName').textContent,
      dependencies: this.$('#grpcProtoDependencies').dataset.protoFiles,
      dependencyStatus: this.$('#grpcProtoDependenciesStatus').textContent
    };
  }

  restore(draft) {
    for (const [id, value] of Object.entries(draft.fields)) {
      const field = document.getElementById(id);
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    this.state.linkedQuery = draft.linkedQuery;
    this.state.lastUrl = draft.lastUrl;
    this.state.currentMockExampleId = draft.fields.mockExampleSelect;
    this.renderAuthFields({ type: draft.fields.authType, values: draft.auth });
    this.renderBodyMode();
    this.renderPairRows('#queryRows', draft.query, false);
    this.renderPairRows('#bodyRows', draft.body, true);
    Object.assign(this.$('#binaryFile').dataset, draft.binary);
    this.$('#binaryFileName').textContent = draft.binaryName;
    this.$('#grpcProtoDependencies').dataset.protoFiles = draft.dependencies;
    this.$('#grpcProtoDependenciesStatus').textContent = draft.dependencyStatus;
  }

  draw() {
    const nodes = this.session.tabs.map((tab) => {
      const current = tab === this.active;
      const name = current ? this.$('#requestNameInput').value : tab.draft?.fields.requestNameInput ?? tab.model.name;
      const method = current ? this.$('#method').value : tab.draft?.fields.method || tab.model.method;
      const item = document.createElement('div');
      item.className = 'request-sheet' + (current ? ' current' : '') + (tab.dirty ? ' dirty' : '') + (tab.controller ? ' pending' : '');
      const button = document.createElement('button');
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', String(current));
      const tag = document.createElement('span');
      tag.className = 'method-tag ' + (method || 'GET').toLowerCase();
      tag.textContent = method || 'GET';
      const label = document.createElement('span');
      label.textContent = name || 'New request';
      button.title = label.textContent;
      button.append(tag, label);
      button.onclick = () => this.activate(tab);
      const close = document.createElement('button');
      close.className = 'sheet-close';
      close.textContent = '×';
      close.setAttribute('aria-label', 'Close ' + label.textContent);
      close.onclick = () => this.closeTabs([tab]);
      item.append(button, close);
      return item;
    });
    this.$('#openRequests').replaceChildren(...nodes);
    this.$('.request-sheet.current')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    this.$('#closeOthers').disabled = nodes.length < 2;
    this.$('#reopenTab').disabled = !this.session.closed.length;
    this.$('#deleteRequestButton').disabled = !this.active.model.id;
    this.$('#requestPath').textContent = this.collection(this.active.collectionId)?.name ? this.collection(this.active.collectionId).name + ' /' : '';
    this.$('#tabHint').textContent = this.active.upstreamChanged ? 'Git updated this request · draft retained' : this.active.dirty ? 'Unsaved changes' : 'Ctrl+Enter to send';
    this.$('#sendButton').disabled = Boolean(this.active.controller);
    this.$('#sendButton').textContent = this.active.controller ? 'Sending…' : 'Send';
    this.$('#cancelSend').classList.toggle('hidden', !this.active.controller);
  }

  change() {
    if (!this.active) return;
    this.active.revision++;
    const redraw = !this.active.dirty || this.$('#requestNameInput').value !== this.active.lastName || this.$('#method').value !== this.active.lastMethod;
    this.active.dirty = true;
    if (redraw) {
      this.active.lastName = this.$('#requestNameInput').value;
      this.active.lastMethod = this.$('#method').value;
      this.draw();
    }
  }

  activate(tab, record = true) {
    this.$('[data-tool="client"]').click();
    if (this.active === tab) return;
    this.capture();
    this.closeSocket(false); this.closeMqtt(false);
    this.active = this.session.active = tab;
    this.loadEditor(tab.model, tab.collectionId);
    if (tab.draft) this.restore(tab.draft);
    this.$(`[data-tab="${tab.panel || 'query'}"]`).click();
    this.showResult(tab.result);
    this.draw();
    if (record) this.persist();
  }

  open(model, collectionId) {
    if (!this.session) return;
    const existing = model.id && this.session.tabs.find((tab) => tab.collectionId === collectionId && tab.model.id === model.id);
    if (existing) return this.activate(existing);
    if (this.session.tabs.length >= 100) return this.showError(new Error('Close a tab before opening another request.'));
    const tab = this.create(model, collectionId);
    this.session.tabs.push(tab);
    this.activate(tab);
  }

  commit(tab, model, collectionId, revision) {
    if (!this.session.tabs.includes(tab)) return;
    tab.model = this.saved({ collectionId, requestId: model.id }) || model;
    tab.upstreamChanged = false;
    tab.collectionId = collectionId;
    if (revision === tab.revision) { tab.dirty = false; tab.draft = null; }
    if (tab === this.active) {
      this.state.selectedCollectionId = collectionId;
      this.state.selectedRequestId = model.id;
      if (!tab.dirty) this.loadEditor(tab.model, collectionId);
      else this.state.currentRequest.id = model.id;
    }
    this.draw(); this.persist();
  }

  reconcileTab(tab, pulled) {
    if (!tab.model.id) {
      if (tab.collectionId && !this.collection(tab.collectionId)) {
        tab.collectionId = this.state.data.collections[0]?.id || null;
        tab.model.folderId = null;
        if (tab === this.active) { this.state.selectedCollectionId = tab.collectionId; this.state.selectedFolderId = null; }
      }
      return;
    }
    const current = this.saved(this.reference(tab));
    if (current) {
      if (pulled && JSON.stringify(current) !== JSON.stringify(tab.model)) {
        if (tab.dirty || tab.saving) tab.upstreamChanged = true;
        else {
          tab.model = current;
          if (tab === this.active) this.loadEditor(current, tab.collectionId);
        }
      }
      return;
    }
    const matches = this.state.data.collections.filter((item) => this.saved({ collectionId: item.id, requestId: tab.model.id }));
    if (matches.length === 1) {
      tab.collectionId = matches[0].id;
      tab.model.folderId = this.saved(this.reference(tab)).folderId;
    } else {
      tab.model = { ...tab.model, id: null, folderId: null };
      if (!this.collection(tab.collectionId)) tab.collectionId = this.state.data.collections[0]?.id || null;
    }
    if (tab === this.active) {
      this.state.selectedRequestId = this.state.currentRequest.id = tab.model.id;
      this.state.selectedCollectionId = tab.collectionId;
      this.state.selectedFolderId = tab.model.folderId;
      this.$('#duplicateRequestButton').disabled = !tab.model.id;
    }
  }

  reconcile() {
    if (!this.session || this.session.id !== this.state.data.activeWorkspaceId) return;
    const revision = this.state.data.workspaceGit?.revision || 0;
    const pulled = revision !== this.session.gitRevision;
    this.session.gitRevision = revision;
    for (const tab of this.session.tabs) {
      this.reconcileTab(tab, pulled);
    }
    this.draw();
  }

  async closeTabs(tabs, deleted = false) {
    if (!deleted && tabs.some((tab) => tab.dirty) && !await this.ask('Discard unsaved changes?', '', 'Unsaved edits in the selected tabs will be lost.', { noInput: true, submitLabel: 'Discard' })) return;
    const index = this.session.tabs.indexOf(this.active);
    for (const tab of tabs) {
      tab.controller?.abort();
      if (!deleted && tab.model.id) this.session.closed.push(this.reference(tab));
    }
    this.session.closed = this.session.closed.slice(-100);
    this.session.tabs = this.session.tabs.filter((item) => !tabs.includes(item));
    if (!this.session.tabs.length) this.session.tabs.push(this.fresh());
    if (tabs.includes(this.active)) {
      this.active = null;
      this.activate(this.session.tabs[Math.min(index, this.session.tabs.length - 1)]);
    } else { this.draw(); this.persist(); }
  }

  start(reset = false) {
    if (reset) this.sessions.clear();
    const id = this.state.data.activeWorkspaceId;
    for (const key of this.sessions.keys()) {
      if (!this.state.data.workspaces.some((workspace) => workspace.id === key)) this.sessions.delete(key);
    }
    this.active = null;
    if (!this.sessions.has(id)) {
      const stored = this.state.data.editorSession;
      const tabs = [];
      for (const ref of stored?.tabs || []) {
        const model = this.saved(ref);
        if (model) tabs.push(this.create(model, ref.collectionId));
      }
      if (!tabs.length) {
        const first = !stored && this.allRequests(this.state.data.collections[0])[0];
        tabs.push(first ? this.create(first, this.state.data.collections[0].id) : this.fresh());
      }
      this.sessions.set(id, { id, tabs, gitRevision: this.state.data.workspaceGit?.revision || 0, active: tabs[stored?.activeIndex] || tabs[0], layout: stored?.layout || 'split', closed: [] });
    }
    this.session = this.sessions.get(id);
    this.layout();
    this.activate(this.session.active, false);
    this.reconcile();
  }

  layout() {
    const stacked = this.session.layout === 'stacked';
    this.panels.classList.toggle('stacked', stacked);
    this.splitter.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical');
    this.$('#layoutButton').setAttribute('aria-label', (stacked ? 'Split' : 'Stack') + ' request and response');
  }

  resize(value) {
    const position = Math.min(70, Math.max(30, Math.round(value)));
    this.panels.style.setProperty('--first', position + '%');
    this.splitter.setAttribute('aria-valuenow', position);
  }

  bindViews(key, suffix) {
    const buttons = document.querySelectorAll('[data-' + key + ']');
    for (const button of buttons) button.onclick = () => {
      for (const item of buttons) {
        item.setAttribute('aria-pressed', String(item === button));
        this.$('#' + item.dataset[key] + suffix).classList.toggle('hidden', item !== button);
      }
    };
  }

  bindEvents() {
    this.$('#layoutButton').onclick = () => {
      this.session.layout = this.session.layout === 'split' ? 'stacked' : 'split';
      this.layout(); this.persist();
    };
    this.splitter.onkeydown = (event) => {
      if (!['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      this.resize(Number(this.splitter.getAttribute('aria-valuenow')) + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -5 : 5));
    };
    this.splitter.onpointerdown = (event) => {
      this.splitter.setPointerCapture(event.pointerId);
      this.splitter.classList.add('dragging');
    };
    this.splitter.onlostpointercapture = () => this.splitter.classList.remove('dragging');
    this.splitter.onpointermove = (event) => {
      if (!this.splitter.hasPointerCapture(event.pointerId)) return;
      const box = this.panels.getBoundingClientRect();
      this.resize(100 * (this.session.layout === 'stacked' ? (event.clientY - box.top) / box.height : (event.clientX - box.left) / box.width));
    };
    this.bindViews('tool', 'View');
    this.bindViews('side', 'Pane');
    document.addEventListener('click', (event) => {
      for (const menu of document.querySelectorAll('.action-menu[open]')) {
        if (!menu.contains(event.target) || event.target.closest('button')) menu.open = false;
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') for (const menu of document.querySelectorAll('.action-menu[open]')) menu.open = false;
      if (!this.session || !(event.ctrlKey || event.metaKey) || event.altKey || this.$('.dialog-backdrop:not(.hidden)')) return;
      const key = event.key.toLowerCase();
      const button = { t: event.shiftKey ? '#reopenTab' : '#openDraft', s: '#saveButton', enter: '#sendButton' }[key];
      if (key === 'k') { this.$('[data-side="collections"]').click(); this.$('#collectionSearch').focus(); }
      else if (this.$('#clientView').classList.contains('hidden')) return;
      else if (button) this.$(button).click();
      else if (key === 'w') this.closeTabs([this.active]);
      else if (key === 'tab') {
        const { tabs } = this.session;
        this.activate(tabs[(tabs.indexOf(this.active) + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length]);
      } else return;
      event.preventDefault();
    });
    for (const type of ['input', 'change']) this.$('#clientView').addEventListener(type, (event) => {
      if (event.target.closest('.editor-card, .request-bar, #requestNameInput') && event.target.id !== 'headerPreset') this.change();
    });
    this.$('#openDraft').onclick = () => this.$('#newRequestButton').click();
    this.$('#reopenTab').onclick = () => {
      while (this.session.closed.length) {
        const ref = this.session.closed.pop();
        const model = this.saved(ref);
        if (model) { this.open(model, ref.collectionId); break; }
      }
      this.draw();
    };
    this.$('#closeAll').onclick = () => this.closeTabs(this.session.tabs);
    this.$('#closeOthers').onclick = () => this.closeTabs(this.session.tabs.filter((tab) => tab !== this.active));
    this.$('#cancelSend').onclick = () => this.active.controller?.abort();
  }
}

window.PostgirlWorkbench = function createWorkbench(dependencies) {
  const view = new Workbench(dependencies);
  return {
    start: view.start.bind(view),
    capture: view.capture.bind(view),
    open: view.open.bind(view),
    change: view.change.bind(view),
    draw: view.draw.bind(view),
    commit: view.commit.bind(view),
    reconcile: view.reconcile.bind(view),
    deleted: () => view.closeTabs([view.active], true),
    get active() { return view.active; }
  };
};
