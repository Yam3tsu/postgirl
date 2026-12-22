class WorkspaceGit {
  constructor({ state, api, refresh, resetWorkspaceView, toast }) {
    Object.assign(this, {
      state, api, refresh, resetWorkspaceView, toast
    });
    this.$ = selector => document.querySelector(selector);
    this.hidden = (selector, value) => this.$(selector).classList.toggle('hidden', Boolean(value));
    this.setup = this.$('#workspaceGitBackdrop');
    this.compare = this.$('#workspaceConflictBackdrop');
    this.form = this.$('#workspaceGitForm');
    this.modeButtons = [...this.form.querySelectorAll('[data-repo-mode]')];
    this.mode = 'current';
    this.processing = false;
    this.polling = false;
    this.link = () => this.state.data?.workspaceGit;
    this.activeId = () => this.state.data?.activeWorkspaceId;
    this.visible = node => !node.classList.contains('hidden');
    this.element = (tag, className = '', text = '') => {
      const node = document.createElement(tag);
      node.className = className; node.textContent = text;
      return node;
    };
    this.text = value => value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value, (key, item) =>
      ['binaryBase64', 'fileBase64'].includes(key) && item ? '[attached file · ' + item.length + ' encoded characters]' : item, 2);
    this.poll = this.poll.bind(this);
    this.updateSubmit = this.updateSubmit.bind(this);
    this.open = this.open.bind(this);
    this.review = this.review.bind(this);
    this.closeComparison = this.closeComparison.bind(this);
    this.bindEvents();
  }

  syncStatus(item) {
    if (!item) return { kind: 'ready', status: 'Local workspace' };
    if (item.conflictCount) {
      const suffix = item.conflictCount === 1 ? ' Git conflict' : ' Git conflicts';
      return { kind: 'conflict', status: item.conflictCount + suffix };
    }
    if (item.error) return { kind: 'error', status: 'Git sync failed' };
    if (item.busy) return { kind: 'busy', status: 'Syncing…' };
    return { kind: 'ready', status: item.remote ? 'Shared via Git' : 'Local Git repository' };
  }

  renderDetails(status, item) {
    this.$('#repoCurrentStatus').textContent = status + ' · ' + item.branch;
    this.$('#repoLocation').textContent = item.directory;
    this.$('#repoLastSync').textContent = (item.lastSync ? 'Last sync ' + new Date(item.lastSync).toLocaleString() : 'No successful sync yet')
      + (item.remote ? ' · origin/' + item.remoteBranch : '');
    this.hidden('#reviewWorkspaceConflicts', !item.conflictCount);
    this.$('#reviewWorkspaceConflicts').textContent = 'Review conflicts (' + item.conflictCount + ')';
    this.$('#syncWorkspace').disabled = this.processing || item.busy;
    if (item.error && !this.processing) this.$('#workspaceGitError').textContent = item.error;
  }

  render() {
    const item = this.link();
    const { kind, status } = this.syncStatus(item);
    this.$('#workspaceSyncStatus').dataset.state = this.$('#gitWorkspaceButton').dataset.state = kind;
    this.$('#gitWorkspaceLabel').textContent = item?.conflictCount ? 'Conflicts' : item ? 'Sync' : 'Share';
    this.$('#workspaceSyncText').textContent = status + (item ? ' · ' + item.branch : '');
    this.$('#workspaceSyncStatus').title = item?.error || 'Manage Git workspaces';
    if (item && this.visible(this.setup) && this.mode === 'current') {
      this.renderDetails(status, item);
    }
    if (!item && this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (item && !this.pollTimer) this.pollTimer = setInterval(this.poll, 3000);
  }

  async poll() {
    if (this.processing || this.polling || !this.link()) return;
    this.polling = true;
    try {
      const current = await this.api('/workspace-git');
      if (this.processing || !this.link() || current.workspaceId !== this.activeId()) return;
      if (current.revision !== this.link().revision) await this.refresh();
      else { this.state.data.workspaceGit = current; this.render(); }
    } catch { /* The next status check retries after a backend interruption. */ }
    finally { this.polling = false; }
  }

  selectMode(next) {
    this.mode = next;
    const connected = this.mode === 'current' && this.link();
    const importing = this.mode === 'import';
    const workspace = this.state.data.workspaces.find(item => item.id === this.activeId());
    this.modeButtons[0].textContent = this.link() ? 'Connection' : 'Share current';
    for (const button of this.modeButtons) button.setAttribute('aria-pressed', String(this.mode === button.dataset.repoMode));
    this.hidden('#repoNameRow', this.mode !== 'create');
    this.hidden('#repoDirectoryRow', connected);
    this.hidden('#repoCurrent', !connected);
    this.hidden('#repoRemoteRow', importing);
    this.hidden('#disconnectWorkspaceRemote', !connected?.remote);
    this.hidden('#browseRepository', !window.localApp?.chooseWorkspaceFolder);
    this.$('#repoName').value = this.$('#repoDirectory').value = '';
    this.$('#repoDirectory').placeholder = importing ? 'Absolute path to the cloned repository' : 'Empty folder · leave blank to create one automatically';
    this.$('#repoRemote').value = connected?.remote || '';
    this.$('#repoIntro').textContent = importing ? 'Open the root of a repository you already cloned. Its Git origin will be used for automatic sync.'
      : connected ? 'Manage sync for “' + workspace.name + '”. Changes are committed locally even when offline.'
      : this.mode === 'create' ? 'Create a new workspace in a dedicated Git repository. You can connect a remote later.'
      : 'Keep working in “' + workspace.name + '” and store its saved data in a dedicated Git repository.';
    this.$('#repoDisclosure').textContent = importing ? 'Only open trusted workspaces. Review shared scripts before sending requests. Changes sync automatically with origin.'
      : 'Anyone with repository access can read saved requests, scripts, files, variables, history and reports. Recognized credentials stay local. Review other sensitive content before sharing. With a remote, saved changes are pushed automatically.';
    this.$('#submitWorkspaceGit').textContent = importing ? 'Add clone' : connected ? (connected.remote ? 'Update remote' : 'Connect remote')
      : this.mode === 'create' ? 'Create workspace' : 'Share workspace';
    this.$('#workspaceGitError').textContent = '';
    this.updateSubmit();
    this.render();
  }

  updateSubmit() {
    const input = this.$('#repoRemote').value.trim();
    this.$('#submitWorkspaceGit').disabled = this.processing || Boolean(this.mode === 'current' && this.link() && (!input || input === this.link().remote));
  }

  open() {
    if (!this.state.data) return;
    this.setup.classList.remove('hidden');
    this.selectMode('current');
    if (this.link()?.conflictCount) this.review();
  }

  busy(value) {
    this.processing = value;
    for (const node of document.querySelectorAll('#workspaceGitForm button, #workspaceGitForm input, .repo-comparison button, #conflictList')) node.disabled = value;
    this.updateSubmit();
    if (this.visible(this.compare) && this.diff) this.updateDecisions();
  }

  async perform(action, body = {}) {
    if (this.processing) return;
    const workspaceId = this.activeId();
    const errorNode = this.visible(this.compare) ? this.$('#conflictError') : this.$('#workspaceGitError');
    errorNode.textContent = '';
    this.busy(true);
    this.$('#submitWorkspaceGit').textContent = 'Working…';
    try {
      const result = await this.api('/workspace-git/' + action, { workspaceId, ...body });
      if (workspaceId !== this.activeId()) return;
      if (result.workspaceId !== workspaceId) await this.resetWorkspaceView();
      else await this.refresh();
      this.closeComparison();
      this.selectMode('current');
      if (result.conflictCount) this.display(result);
      else if (result.error) this.$('#workspaceGitError').textContent = result.error;
      else {
        this.setup.classList.add('hidden');
        this.toast(result.remote ? 'Workspace synchronized' : 'Git workspace saved locally');
      }
    } catch (error) {
      const inputs = ['repoRemote', 'repoDirectory', 'repoName'].map(id => this.$('#' + id).value);
      if (action === 'resolve') {
        await this.refresh().catch(() => {});
        await this.review();
      } else {
        this.selectMode(this.mode);
        ['repoRemote', 'repoDirectory', 'repoName'].forEach((id, i) => { this.$('#' + id).value = inputs[i]; });
      }
      (this.visible(this.compare) ? this.$('#conflictError') : this.$('#workspaceGitError')).textContent = error.message;
    } finally { this.busy(false); this.render(); }
  }

  async review() {
    try {
      const result = await this.api('/workspace-git?details=1');
      if (result.workspaceId !== this.activeId() || !this.visible(this.setup)) return;
      if (!result.conflicts?.length) { this.closeComparison(); await this.refresh(); return; }
      this.display(result);
    } catch (error) { this.$('#workspaceGitError').textContent = error.message; }
  }

  closeComparison() {
    this.compare.classList.add('hidden');
    this.$('#conflictPanes').replaceChildren();
    this.diff = null;
  }

  parts(doc) {
    const req = doc?.request || {};
    const { id, updatedAt, name, method, url, query, headers, bodyMode, body, bodyData, binaryBase64, binaryFilename,
      binaryContentType, graphql, auth, preRequest, tests, ...settings } = req;
    const groups = {
      Params: { 'Query parameters': query?.length ? query : [...new URLSearchParams((url || '').split('#')[0].split('?').slice(1).join('?'))].map(([key, value]) => ({ key, value })) },
      Headers: headers || {},
      Body: { Format: bodyMode || 'raw', Body: body, Fields: bodyData?.length ? bodyData : undefined,
        GraphQL: graphql || undefined, File: binaryFilename || undefined, 'Content type': binaryContentType || undefined,
        'File data': binaryBase64 || undefined },
      Auth: { Authorization: auth },
      Scripts: { 'Pre-request': preRequest, 'Post-response tests': tests },
      Settings: { ...settings, 'Parent folder': doc?.parentId, Position: doc?.position }
    };
    return groups;
  }

  highlightLine(node, a, b) {
    if (a === b) { node.append(a); return; }
    let left = 0, right = 0;
    while (left < a.length && left < b.length && a[left] === b[left]) left++;
    while (right < Math.min(a.length, b.length) - left && a[a.length - right - 1] === b[b.length - right - 1]) right++;
    // Include a complete word when common leading/trailing letters would
    // otherwise make a changed value hard to read.
    while (left && /\w/.test(a[left - 1]) && /\w/.test(a[left] || b[left] || '')) left--;
    while (right && /\w/.test(a[a.length - right]) && /\w/.test(a[a.length - right - 1] || b[b.length - right - 1] || '')) right--;
    node.append(a.slice(0, left), this.element('mark', '', a.slice(left, a.length - right) || '—'), a.slice(a.length - right));
  }

  highlight(node, current, other) {
    const a = this.text(current), b = this.text(other);
    if (a === b) {
      if ((current === undefined) !== (other === undefined)) node.append(this.element('mark', '', current === undefined ? 'Missing' : 'Empty'));
      else node.textContent = a || '—';
      return;
    }
    if (a.includes('\n') && a.length + b.length < 200000) {
      const lines = a.split('\n'), others = b.split('\n');
      if (lines.length === others.length && lines.length <= 2000) {
        lines.forEach((line, i) => { if (i) node.append('\n'); this.highlightLine(node, line, others[i]); });
        return;
      }
    }
    this.highlightLine(node, a, b);
  }

  initialSection(conflict, groups, changes) {
    const relevant = conflict.fields.map(path => path.split('.')[1]);
    return groups.find(key => changes.includes(key) && ({
      Params: ['query'], Headers: ['headers'], Body: ['body', 'bodyMode', 'bodyData', 'graphql', 'binaryBase64'],
      Auth: ['auth'], Scripts: ['tests', 'preRequest']
    }[key] || []).some(field => relevant.includes(field))) || changes[0] || groups[0];
  }

  requestBar(doc, other) {
    const item = doc?.request;
    const bar = this.element('div', 'diff-url');
    const method = this.element('span', 'method-tag ' + String(item?.method || 'GET').toLowerCase(), doc ? item?.method || 'GET' : '—');
    method.classList.toggle('changed', item?.method !== other?.method);
    const url = this.element('span');
    this.highlight(url, item?.url, other?.url);
    bar.append(method, url);
    return bar;
  }

  renderPanes({ conflict, request, groups, changes, showGroup, contents, panes }) {
    for (const side of ['local', 'remote']) {
      const doc = conflict[side];
      const other = conflict[side === 'remote' ? 'local' : 'remote']?.request;
      const item = doc?.request;
      const pane = this.element('section', 'diff-pane ' + side);
      const head = this.element('div', 'repo-row');
      const heading = this.element('strong');
      const title = this.element('span');
      this.highlight(title, doc ? item?.name || conflict.name : 'Deleted', other?.name || conflict.name);
      heading.append(this.element('small', '', side === 'local' ? 'LOCAL · ' + this.diff.branch : 'INCOMING · ' + (this.diff.remoteBranch || this.diff.branch)), title);
      const choose = this.element('button', '', side === 'local' ? 'Use local' : 'Use incoming');
      choose.dataset.choice = side;
      choose.onclick = () => { this.choices[conflict.file] = side; this.updateDecisions(); };
      head.append(heading, choose); pane.append(head);
      if (request) pane.append(this.requestBar(doc, other));
      const tabs = this.element('div', 'diff-tabs');
      for (const key of groups) {
        const button = this.element('button', changes.includes(key) ? 'changed' : '', key);
        button.dataset.section = key;
        button.onclick = () => showGroup(key);
        tabs.append(button);
      }
      const root = this.element('div', 'diff-content');
      contents.push(root);
      pane.append(tabs, root); panes.append(pane);
    }
  }

  changeItem(position) {
    this.index = position;
    const conflict = this.diff.conflicts[this.index];
    const request = conflict.kind === 'request';
    const data = ['local', 'remote'].map(key => request ? this.parts(conflict[key]) : { Details: { Record: conflict[key] } });
    const groups = Object.keys(data[0]);
    const changes = groups.filter(key => JSON.stringify(data[0][key]) !== JSON.stringify(data[1][key]));
    this.section = this.initialSection(conflict, groups, changes);
    this.$('#conflictList').value = String(this.index);
    const fields = conflict.fields.map(path => path.replace(/^request\./, '').replace(/^./, c => c.toUpperCase()));
    this.$('#conflictSummary').textContent = 'Conflicting fields · ' + fields.join(', ') + '    —    Independent edits from both versions are kept.';
    const panes = this.$('#conflictPanes');
    panes.replaceChildren();
    const contents = [];
    const showGroup = key => {
      this.section = key;
      for (const button of panes.querySelectorAll('[data-section]')) button.setAttribute('aria-pressed', String(button.dataset.section === this.section));
      const fields = new Set([...Object.keys(data[0][key]), ...Object.keys(data[1][key])]);
      contents.forEach((root, n) => {
        root.replaceChildren();
        const doc = conflict[n ? 'remote' : 'local'];
        if (!doc) { root.append(this.element('p', 'deleted', 'Deleted in this version')); return; }
        for (const field of fields) {
          const value = data[n][key][field], other = data[1 - n][key][field];
          if (value === undefined && other === undefined) continue;
          const block = this.element('pre', 'diff-value');
          if (field === 'File data') {
            block.append(this.element(value !== other ? 'mark' : 'span', '', value ? 'Attachment · ' + value.length + ' encoded characters' : 'No file'));
          } else this.highlight(block, value, other);
          root.append(this.element('h3', '', field), block);
        }
        if (!root.childElementCount) root.append(this.element('p', 'muted', 'No entries'));
        root.scrollTop = 0;
      });
    };
    this.renderPanes({ conflict, request, groups, changes, showGroup, contents, panes });
    showGroup(this.section);
    this.updateDecisions();
  }

  updateDecisions() {
    const count = Object.keys(this.choices).length;
    const total = this.diff.conflicts.length;
    this.$('#conflictProgress').textContent = `${count} of ${total} resolved`;
    this.$('#conflictPrevious').disabled = this.processing || this.index === 0;
    this.$('#conflictNext').disabled = this.processing || this.index === total - 1;
    this.$('#resolveWorkspaceConflicts').disabled = this.processing || count !== total;
    for (const button of this.compare.querySelectorAll('[data-choice]')) {
      const chosen = this.choices[this.diff.conflicts[this.index].file] === button.dataset.choice;
      button.setAttribute('aria-pressed', String(chosen));
      button.closest('.diff-pane').classList.toggle('selected', chosen);
    }
    this.diff.conflicts.forEach((entry, n) => {
      this.$('#conflictList').options[n].textContent = (this.choices[entry.file] ? '✓ ' : '') + (n + 1) + '. ' + entry.name;
    });
  }

  display(result) {
    this.diff = result;
    this.choices = {};
    this.$('#conflictError').textContent = '';
    this.$('#conflictList').replaceChildren(...this.diff.conflicts.map((item, n) => new window.Option(item.name, String(n))));
    this.compare.classList.remove('hidden');
    this.changeItem(0);
  }

  bindEvents() {
    this.$('#gitWorkspaceButton').onclick = this.$('#workspaceSyncStatus').onclick = this.open;
    this.modeButtons.forEach(button => { button.onclick = () => this.selectMode(button.dataset.repoMode); });
    this.$('#closeWorkspaceGit').onclick = () => this.setup.classList.add('hidden');
    this.$('#closeComparison').onclick = this.closeComparison;
    this.$('#browseRepository').onclick = async () => {
      const folder = await window.localApp.chooseWorkspaceFolder();
      if (folder) this.$('#repoDirectory').value = folder;
    };
    this.$('#repoRemote').oninput = this.updateSubmit;
    this.form.onsubmit = event => {
      event.preventDefault();
      const action = this.mode === 'current' ? this.link() ? 'remote' : 'share' : this.mode;
      const directory = this.$('#repoDirectory').value.trim();
      if (action === 'import' && !directory) { this.$('#workspaceGitError').textContent = 'Choose a cloned repository.'; return; }
      this.perform(action, { directory, name: this.$('#repoName').value, remote: this.$('#repoRemote').value.trim() });
    };
    this.$('#syncWorkspace').onclick = () => this.perform('sync');
    this.$('#disconnectWorkspaceRemote').onclick = () => this.perform('remote', { remote: '' });
    this.$('#reviewWorkspaceConflicts').onclick = this.review;
    this.$('#conflictPrevious').onclick = () => this.changeItem(this.index - 1);
    this.$('#conflictNext').onclick = () => this.changeItem(this.index + 1);
    this.$('#conflictList').onchange = event => this.changeItem(Number(event.target.value));
    this.$('#resolveWorkspaceConflicts').onclick = () => this.perform('resolve', { token: this.diff.token, choices: this.choices });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || this.processing) return;
      if (this.visible(this.compare)) this.closeComparison();
      else this.setup.classList.add('hidden');
    });
  }
}

window.PostgirlWorkspaceGit = function createWorkspaceGit(dependencies) {
  const view = new WorkspaceGit(dependencies);
  return {
    render: view.render.bind(view),
    poll: view.poll.bind(view)
  };
};
