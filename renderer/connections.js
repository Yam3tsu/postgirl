'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, showError, escapeHtml } = app;

  async function sendHttp(tab, request) {
    const controller = new window.AbortController();
    tab.controller = controller;
    const revision = tab.revision;
    app.workbench.draw();
    try {
      const result = await api('/send', { ...request, folderId: state.selectedFolderId, collectionId: state.selectedCollectionId, environmentId: $('#environmentSelect').value }, 'POST', controller.signal);
      tab.result = result;
      if (app.workbench.active === tab) {
        if (result.oauthTokens && revision === tab.revision) app.auth.applyOAuthTokenUpdate(result.oauthTokens);
        app.response.showResult(result);
      }
      await app.refresh();
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      tab.result = { cancelled: true };
      if (app.workbench.active === tab) app.response.showResult(tab.result);
    } finally {
      tab.controller = null;
      app.workbench.draw();
    }
  }

  async function send() {
    const tab = app.workbench.active;
    if (!tab || tab.controller || app.editor.pasteCurl($('#url').value)) return;
    try {
      if (state.grpcProtoReadPromise) await state.grpcProtoReadPromise;
      if (app.workbench.active !== tab || tab.controller) return;
      const request = app.editor.readRequest();
      if (!request.url) throw new Error('Enter a request URL.');
      if (request.method === 'WEBSOCKET') return connectSocket(request);
      if (request.method === 'MQTT') return connectMqtt(request);
      if (request.method === 'GRPC') {
        const result = await api('/grpc', { collectionId: state.selectedCollectionId, environmentId: $('#environmentSelect').value, grpc: { ...request.grpc, target: request.url } });
        if (app.workbench.active !== tab) return;
        tab.result = null;
        $('#responseSummary').textContent = `${result.service}/${result.method} · ${result.streamMode || 'unary'} · ${result.responseTime} ms`;
        $('#responseMeta').textContent = result.target;
        app.response.showResponseText(JSON.stringify(Object.hasOwn(result, 'responses') ? result.responses : result.response, null, 2));
        $('#testResults').replaceChildren(); await app.refresh(); return;
      }
      await sendHttp(tab, request);
    } catch (error) { showError(error); }
  }

  async function connectSocket(request) {
    if (state.socket) await closeSocket(false);
    const marker = state.socketMarker = {};
    app.response.showResponseText('');
    $('#socketControls').classList.remove('hidden');
    $('#responseSummary').textContent = `Connecting to ${request.url}`;
    $('#responseMeta').textContent = 'Connecting';
    try {
      const result = await api('/websocket/connect', {
        collectionId: state.selectedCollectionId,
        environmentId: $('#environmentSelect').value,
        request
      });
      if (marker !== state.socketMarker) return await api(`/websocket/${result.id}/disconnect`, {}, 'DELETE');
      state.socket = result.id;
      $('#responseSummary').textContent = 'WebSocket connected';
      $('#responseMeta').innerHTML = '<span class="status-ok">OPEN</span>';
      clearInterval(state.socketPoll);
      state.socketPoll = setInterval(pollSocket, 150);
    } catch (error) {
      $('#socketControls').classList.add('hidden');
      showError(error);
    }
  }

  async function pollSocket() {
    const id = state.socket;
    if (!id) return;
    try {
      const result = await api(`/websocket/${id}/messages`);
      if (state.socket !== id) return;
      for (const item of result.messages || []) appendSocketMessage('←', item.binary ? '[binary message]' : item.data);
      if (result.error) $('#responseMeta').innerHTML = `<span class="status-error">${escapeHtml(result.error)}</span>`;
      if (result.status !== 'open') {
        clearInterval(state.socketPoll);
        state.socketPoll = null;
        state.socket = null;
        $('#socketControls').classList.add('hidden');
        $('#responseSummary').textContent = `WebSocket closed · code ${result.closeCode || 1006}`;
        $('#responseMeta').innerHTML = '<span class="muted">CLOSED</span>';
      }
    } catch (error) {
      if (state.socket !== id) return;
      clearInterval(state.socketPoll);
      state.socketPoll = null;
      state.socket = null;
      $('#socketControls').classList.add('hidden');
      $('#responseSummary').textContent = `WebSocket error · ${error.message}`;
      $('#responseMeta').innerHTML = '<span class="status-error">ERROR</span>';
    }
  }

  async function sendSocketMessage() {
    if (!state.socket) return toast('WebSocket is not connected');
    const message = $('#socketMessage').value;
    try {
      await api(`/websocket/${state.socket}/send`, { message });
      appendSocketMessage('→', message);
      $('#socketMessage').value = '';
    } catch (error) { showError(error); }
  }

  async function closeSocket(showStatus = true) {
    clearInterval(state.socketPoll); state.socketPoll = null;
    const id = state.socket; state.socket = null; state.socketMarker = null;
    $('#socketControls').classList.add('hidden');
    if (id) {
      try { await api(`/websocket/${id}/disconnect`, {}, 'DELETE'); } catch {}
    }
    if (showStatus) {
      $('#responseSummary').textContent = 'WebSocket closed · code 1000';
      $('#responseMeta').innerHTML = '<span class="muted">CLOSED</span>';
    }
  }

  function appendSocketMessage(direction, message) {
    const line = `[${new Date().toLocaleTimeString()}] ${direction} ${message}`;
    const body = $('#responseBody');
    app.response.showResponseText(`${body.textContent}${body.textContent ? '\n' : ''}${line}`);
    body.scrollTop = body.scrollHeight;
  }

  async function connectMqtt(request = app.editor.readRequest()) {
    if (state.mqttConnectionId) return toast('MQTT is already connected');
    try {
      const marker = state.mqttMarker = {};
      const result = await api('/mqtt/connect', { broker: request.url, ...request.mqtt, collectionId: state.selectedCollectionId, environmentId: $('#environmentSelect').value });
      if (marker !== state.mqttMarker) return await api(`/mqtt/${result.id}/disconnect`, {}, 'DELETE');
      state.mqttConnectionId = result.id;
      $('#mqttState').textContent = `Connected · ${result.broker}`;
      $('#mqttConnect').disabled = true;
      $('#mqttSubscribe').disabled = false;
      $('#mqttPublish').disabled = false;
      $('#mqttDisconnect').disabled = false;
      $('#responseSummary').textContent = `MQTT connected · ${result.broker}`;
      $('#responseMeta').innerHTML = '<span class="status-ok">CONNECTED</span>';
      app.response.showResponseText('');
      clearInterval(state.mqttPoll);
      state.mqttPoll = setInterval(pollMqtt, 700);
    } catch (error) { showError(error); }
  }

  async function pollMqtt() {
    if (!state.mqttConnectionId) return;
    try {
      const id = state.mqttConnectionId;
      const result = await api(`/mqtt/${id}/messages`);
      if (id !== state.mqttConnectionId) return;
      for (const message of result.messages || []) appendSocketMessage('←', `${message.topic}: ${message.payload}`);
      if (result.error) $('#mqttState').textContent = `Connection error · ${result.error}`;
    } catch (error) { $('#mqttState').textContent = error.message; }
  }

  async function subscribeMqtt() {
    if (!state.mqttConnectionId) return toast('Connect to a broker first');
    const topic = $('#mqttTopic').value.trim();
    if (!topic) return showError(new Error('Enter a topic.'));
    try {
      const result = await api(`/mqtt/${state.mqttConnectionId}/subscribe`, { topic, qos: Number($('#mqttQos').value) });
      $('#mqttState').textContent = `Subscribed · ${topic} · QoS ${result.grants?.[0]?.qos ?? $('#mqttQos').value}`;
    } catch (error) { showError(error); }
  }

  async function publishMqtt() {
    if (!state.mqttConnectionId) return toast('Connect to a broker first');
    const topic = $('#mqttTopic').value.trim();
    if (!topic) return showError(new Error('Enter a topic.'));
    try {
      await api(`/mqtt/${state.mqttConnectionId}/publish`, { topic, payload: $('#mqttPayload').value, qos: Number($('#mqttQos').value), retain: $('#mqttRetain').checked });
      appendSocketMessage('→', `${topic}: ${$('#mqttPayload').value}`);
    } catch (error) { showError(error); }
  }

  async function closeMqtt(showStatus = true) {
    clearInterval(state.mqttPoll); state.mqttPoll = null;
    const id = state.mqttConnectionId;
    state.mqttConnectionId = null;
    state.mqttMarker = null;
    $('#mqttConnect').disabled = false;
    $('#mqttSubscribe').disabled = true;
    $('#mqttPublish').disabled = true;
    $('#mqttDisconnect').disabled = true;
    if (showStatus || id) $('#mqttState').textContent = 'Disconnected';
    if (id) {
      try { await api(`/mqtt/${id}/disconnect`, {}, 'DELETE'); } catch {}
    }
  }

  app.connections = { send, sendSocketMessage, closeSocket, connectMqtt, subscribeMqtt, publishMqtt, closeMqtt };
}
