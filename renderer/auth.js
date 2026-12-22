'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, ask, pause, showError } = app;

  function renderHeaderPresets(selected = $('#headerPreset').value) {
    const select = $('#headerPreset');
    select.replaceChildren(new window.Option('Header presets', ''));
    for (const preset of state.data.headerPresets || []) select.add(new window.Option(preset.name + ' (' + preset.count + ')', preset.id));
    select.value = selected;
    if (select.selectedIndex < 0) select.selectedIndex = 0;
    $('#applyPreset').disabled = $('#editPreset').disabled = $('#removePreset').disabled = !select.value;
  }

  function readHeaders() {
    let headers;
    try { headers = JSON.parse($('#headers').value || '{}'); }
    catch { throw new Error('Headers must be a JSON object.'); }
    if (!headers || Array.isArray(headers) || typeof headers !== 'object') throw new Error('Headers must be a JSON object.');
    return headers;
  }

  async function applyHeaderPreset() {
    try {
      const { headers } = await api('/header-presets/' + $('#headerPreset').value);
      const current = readHeaders();
      const names = new Set(Object.keys(current).map((key) => key.toLowerCase()));
      let added = 0, conflicts = 0;
      for (const entry of headers) {
        if (!entry.enabled) continue;
        const name = entry.key.toLowerCase();
        if (names.has(name)) { conflicts++; continue; }
        Object.defineProperty(current, entry.key, { value: entry.value, enumerable: true });
        names.add(name); added++;
      }
      $('#headers').value = JSON.stringify(current, null, 2);
      app.workbench.change();
      toast(`Added ${added} header(s)${conflicts ? ' · kept existing values for ' + conflicts + ' duplicate(s)' : ''}`);
    } catch (error) { showError(error); }
  }

  async function editHeaderPreset(id) {
    try {
      const preset = id ? await api('/header-presets/' + id) : {
        name: '', headers: Object.entries(readHeaders()).map(([key, value]) => ({ key, value: String(value), enabled: true }))
      };
      $('#presetName').value = preset.name;
      $('#presetHeaders').value = JSON.stringify(preset.headers, null, 2);
      $('#presetBackdrop').classList.remove('hidden');
      $('#presetName').focus();
      $('#presetForm').onsubmit = async (event) => {
        event.preventDefault();
        try {
          const saved = await api('/header-presets' + (id ? '/' + id : ''), {
            name: $('#presetName').value, headers: JSON.parse($('#presetHeaders').value)
          }, id ? 'PUT' : 'POST');
          closeHeaderPreset();
          await app.refresh(); renderHeaderPresets(saved.id);
          toast('Header preset saved');
        } catch (error) { showError(error); }
      };
    } catch (error) { showError(error); }
  }

  function closeHeaderPreset() {
    $('#presetBackdrop').classList.add('hidden');
    $('#presetHeaders').value = ''; $('#presetName').value = '';
  }

  async function removeHeaderPreset() {
    const id = $('#headerPreset').value;
    if (!id || !await ask('Delete header preset?', '', 'Saved requests keep their current headers.', { noInput: true, submitLabel: 'Delete' })) return;
    try { await api('/header-presets/' + id, undefined, 'DELETE'); await app.refresh(); toast('Header preset deleted'); }
    catch (error) { showError(error); }
  }

  const booleanOptions = [['false', 'Disabled'], ['true', 'Enabled']];
  const namedOptions = (...names) => names.map(name => [name, name]);
  const selectOptions = {
    clientAuth: [['basic', 'Send credentials as Basic Auth'], ['body', 'Send credentials in request body']],
    addTokenTo: [['header', 'Authorization header'], ['queryParam', 'Query parameter']],
    qop: [['', 'Choose from challenge'], ['auth', 'auth'], ['auth-int', 'auth-int']],
    addAuthDataToQuery: [['false', 'Authorization header'], ['true', 'Query parameters']],
    addParamsToHeader: [['false', 'URL or form parameters'], ['true', 'Authorization header']],
    signatureMethod: namedOptions('HMAC-SHA1', 'HMAC-SHA256', 'HMAC-SHA512', 'RSA-SHA1', 'RSA-SHA256', 'RSA-SHA512', 'PLAINTEXT'),
    includePayloadHash: booleanOptions,
    includeBodyHash: booleanOptions,
    addEmptyParamsToSign: booleanOptions,
    disableHeaderEncoding: booleanOptions,
    isSecretBase64Encoded: booleanOptions,
    disableRetryRequest: booleanOptions
  };
  const secretFields = new Set([
    'password', 'token', 'secret', 'clientSecret', 'clientToken', 'authKey', 'consumerSecret',
    'tokenSecret', 'accessToken', 'refreshToken', 'clientPassphrase', 'secretKey', 'sessionToken'
  ]);

  function authSelect(type, key, value) {
    let options = selectOptions[key];
    let fallback = ['clientAuth', 'signatureMethod', 'addTokenTo'].includes(key) ? options[0][0] : '';
    if (key === 'algorithm') {
      if (type === 'digest') {
        options = namedOptions('MD5', 'MD5-sess', 'SHA-256', 'SHA-256-sess', 'SHA-512-256', 'SHA-512-256-sess');
        fallback = 'MD5';
      } else if (type === 'jwt') {
        options = namedOptions('HS256', 'HS384', 'HS512', 'RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512');
        fallback = 'HS256';
      } else {
        options = [['sha1', 'HMAC-SHA1'], ['sha256', 'HMAC-SHA256']];
        fallback = 'sha256';
      }
    }
    const select = document.createElement('select');
    for (const [id, label] of options) select.add(new window.Option(label, id));
    select.value = value == null || value === '' ? fallback : String(value);
    return select;
  }

  function authControl(type, key, placeholder, value) {
    let input;
    if (key === 'algorithm' || Object.hasOwn(selectOptions, key)) {
      input = authSelect(type, key, value);
    } else if (['clientCertificate', 'clientPrivateKey', 'certificateAuthority', 'privateKey', 'header', 'payload'].includes(key)) {
      input = document.createElement('textarea');
      const json = ['header', 'payload'].includes(key);
      input.rows = json ? 3 : 4;
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.placeholder = placeholder;
      if (value == null || value === '') input.value = type === 'jwt' && json ? '{}' : '';
      else input.value = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
    } else {
      input = document.createElement('input');
      input.placeholder = placeholder;
      input.value = value || '';
      if (secretFields.has(key)) input.type = 'password';
    }
    input.dataset.key = key;
    return input;
  }

  function renderAuthFields(auth) {
    const type = $('#authType').value;
    const authFields = {
      bearer: [['token', 'Token']],
      basic: [['username', 'Username'], ['password', 'Password']],
      digest: [['username', 'Username'], ['password', 'Password'], ['realm', 'Realm (optional challenge override)'], ['nonce', 'Nonce (optional challenge override)'], ['algorithm', 'Digest algorithm'], ['qop', 'Quality of protection'], ['nonceCount', 'Nonce count (hex, optional)'], ['clientNonce', 'Client nonce (optional)'], ['opaque', 'Opaque (optional challenge override)'], ['disableRetryRequest', 'Disable challenge retry']],
      jwt: [['algorithm', 'Signing algorithm'], ['secret', 'Secret (HMAC)'], ['privateKey', 'Private key PEM (RSA / EC)'], ['isSecretBase64Encoded', 'Secret is Base64 encoded'], ['header', 'Protected header JSON'], ['payload', 'Payload JSON'], ['addTokenTo', 'Add token to'], ['headerPrefix', 'Authorization prefix (optional)'], ['queryParamKey', 'Query parameter name']],
      apikey: [['key', 'Key'], ['value', 'Value'], ['addTo', 'Add to (header or query)']],
      awsv4: [['accessKey', 'Access Key'], ['secretKey', 'Secret Key'], ['sessionToken', 'Session Token (optional)'], ['region', 'Region'], ['service', 'Service'], ['addAuthDataToQuery', 'Signing mode']],
      edgegrid: [['accessToken', 'Access Token'], ['clientToken', 'Client Token'], ['clientSecret', 'Client Secret'], ['nonce', 'Nonce (optional)'], ['timestamp', 'Timestamp (optional)'], ['baseURL', 'Base URL (optional)'], ['headersToSign', 'Headers to sign (CSV, optional)'], ['maxBodySize', 'Maximum body bytes to hash (default 131072)']],
      hawk: [['authId', 'Hawk ID'], ['authKey', 'Hawk Key'], ['algorithm', 'Algorithm'], ['timestamp', 'Timestamp (Unix seconds, optional)'], ['nonce', 'Nonce (optional)'], ['includePayloadHash', 'Include payload hash'], ['extraData', 'Extra data (optional)'], ['app', 'Application (optional)'], ['delegation', 'Delegation (optional)'], ['user', 'User (optional)']],
      oauth1: [['consumerKey', 'Consumer Key'], ['consumerSecret', 'Consumer Secret'], ['token', 'Token (optional)'], ['tokenSecret', 'Token Secret (optional)'], ['signatureMethod', 'Signature Method'], ['timestamp', 'Timestamp (optional)'], ['nonce', 'Nonce (optional)'], ['version', 'Version'], ['realm', 'Realm (optional)'], ['callback', 'Callback (optional)'], ['verifier', 'Verifier (optional)'], ['privateKey', 'Private Key PEM (RSA only)'], ['includeBodyHash', 'Include body hash'], ['addParamsToHeader', 'Place OAuth parameters in Authorization'], ['addEmptyParamsToSign', 'Sign empty parameters'], ['disableHeaderEncoding', 'Disable Authorization header encoding']],
      oauth2: [['tokenUrl', 'Token URL'], ['clientId', 'Client ID'], ['clientSecret', 'Client Secret'], ['scope', 'Scope (optional)'], ['audience', 'Audience (optional)'], ['clientAuth', 'Client authentication']],
      oauth2code: [['authorizeUrl', 'Authorization URL'], ['tokenUrl', 'Token URL'], ['clientId', 'Client ID'], ['clientSecret', 'Client Secret (optional for public clients)'], ['scope', 'Scope (optional)'], ['clientAuth', 'Client authentication'], ['accessToken', 'Access Token'], ['refreshToken', 'Refresh Token'], ['tokenType', 'Token Type'], ['expiresAt', 'Expiry (timestamp)']],
      mtls: [['clientCertificate', 'Client certificate (PEM)'], ['clientPrivateKey', 'Client private key (PEM)'], ['clientPassphrase', 'Private key passphrase (optional)'], ['certificateAuthority', 'Trusted server CA (PEM, optional)']]
    };
    const fields = authFields[type] || [];
    const values = Object.fromEntries((auth?.values || []).map((item) => [item.key, item.value]));
    $('#authFields').replaceChildren(...fields.map(([key, placeholder]) =>
      authControl(type, key, placeholder, values[key])));
    if (type === 'oauth2code') {
      const note = document.createElement('div');
      note.id = 'oauthStatus';
      note.className = 'hint-block';
      note.textContent = 'Authorization opens the system browser and listens on a temporary loopback redirect. The provider must allow this redirect URI.';
      const button = document.createElement('button');
      button.id = 'oauthAuthorizeButton';
      button.type = 'button';
      button.className = 'quiet';
      button.textContent = 'Authorize with browser';
      button.addEventListener('click', authorizeOAuthCode);
      const refreshButton = document.createElement('button');
      refreshButton.id = 'oauthRefreshButton';
      refreshButton.type = 'button';
      refreshButton.className = 'quiet';
      refreshButton.textContent = 'Refresh access token';
      refreshButton.addEventListener('click', refreshOAuthToken);
      $('#authFields').append(note, button, refreshButton);
    }
    if (type === 'mtls') {
      const note = document.createElement('div'); note.className = 'hint-block';
      note.textContent = 'Client certificate material is encrypted in local storage. mTLS requests require HTTPS and do not follow redirects.';
      $('#authFields').append(note);
    }
  }

  async function authorizeOAuthCode(event) {
    const button = event.currentTarget;
    const note = $('#oauthStatus');
    button.disabled = true;
    button.textContent = 'Waiting for browser…';
    try {
      const values = Object.fromEntries([...$('#authFields').querySelectorAll('[data-key]')].map((input) => [input.dataset.key, input.value]));
      const started = await api('/oauth/authorize', values);
      note.textContent = `Waiting for the configured provider to redirect to ${started.redirectUri}`;
      window.open(started.authorizeUrl, '_blank');
      const stopAt = Date.now() + 5 * 60 * 1000;
      while (Date.now() < stopAt) {
        const status = await api(`/oauth/sessions/${started.id}`);
        if (!button.isConnected) return;
        if (status.status === 'complete') {
          const set = (key, value) => { const field = $(`#authFields [data-key="${key}"]`); if (field) field.value = value ?? ''; };
          set('accessToken', status.result.accessToken);
          set('refreshToken', status.result.refreshToken || '');
          set('tokenType', status.result.tokenType);
          set('expiresAt', status.result.expiresAt || '');
          note.textContent = status.result.expiresAt ? `Authorized · expires ${new Date(status.result.expiresAt).toLocaleString()}` : 'Authorized · token expiry was not provided';
          toast('OAuth authorization complete; save the request to store its token');
          return;
        }
        if (status.status === 'error') throw new Error(status.error || 'OAuth authorization failed.');
        await pause(350);
      }
      throw new Error('OAuth authorization timed out.');
    } catch (error) { note.textContent = error.message; showError(error); }
    finally { button.disabled = false; button.textContent = 'Authorize with browser'; }
  }

  async function refreshOAuthToken(event) {
    const button = event.currentTarget;
    const note = $('#oauthStatus');
    button.disabled = true;
    button.textContent = 'Refreshing…';
    try {
      const values = Object.fromEntries([...$('#authFields').querySelectorAll('[data-key]')].map((input) => [input.dataset.key, input.value]));
      const result = await api('/oauth/refresh', values);
      if (!button.isConnected) return;
      const set = (key, value) => { const field = $(`#authFields [data-key="${key}"]`); if (field) field.value = value ?? ''; };
      set('accessToken', result.accessToken);
      set('refreshToken', result.refreshToken || values.refreshToken);
      set('tokenType', result.tokenType);
      set('expiresAt', result.expiresAt || '');
      note.textContent = result.expiresAt ? `Access token refreshed · expires ${new Date(result.expiresAt).toLocaleString()}` : 'Access token refreshed · token expiry was not provided';
      toast('OAuth token refreshed; save the request to store it');
    } catch (error) { note.textContent = error.message; showError(error); }
    finally { button.disabled = false; button.textContent = 'Refresh access token'; }
  }

  function applyOAuthTokenUpdate(tokens) {
    for (const [key, value] of Object.entries({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, tokenType: tokens.tokenType, expiresAt: tokens.expiresAt })) {
      const field = $(`#authFields [data-key="${key}"]`);
      if (field) field.value = value == null ? '' : String(value);
    }
  }

  app.auth = {
    renderHeaderPresets, readHeaders, applyHeaderPreset, editHeaderPreset, closeHeaderPreset,
    removeHeaderPreset, renderAuthFields, applyOAuthTokenUpdate
  };
}
