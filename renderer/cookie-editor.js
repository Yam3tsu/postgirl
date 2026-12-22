'use strict';

{
  const app = window.Postgirl;
  const { $, state, api, toast, showError } = app;

  function clearCookieForm() {
    $('#cookieForm').reset();
    $('#cookieEditKey').value = '';
    $('#cookiePath').value = '/';
    $('#cookieHostOnly').checked = true;
    $('#cookieName').disabled = false;
    $('#cookieUrl').disabled = false;
    $('#cookieDomain').disabled = false;
    $('#cookiePath').disabled = false;
    $('#cookieCancelEdit').classList.add('hidden');
  }

  function renderCookieList(cookies) {
    const list = $('#cookieList'); list.replaceChildren();
    if (!cookies.length) {
      const empty = document.createElement('p');
      empty.className = 'cookie-empty';
      empty.textContent = 'No Cookies available';
      list.append(empty);
      return;
    }
    cookies.forEach((cookie, index) => {
      const row = document.createElement('article');
      row.className = 'cookie-row';
      const details = document.createElement('div');
      details.className = 'cookie-details';
      const title = document.createElement('strong');
      title.textContent = `${cookie.key} = ${cookie.value}`;
      const attrs = document.createElement('small');
      attrs.textContent = `${cookie.hostOnly ? '' : '.'}${cookie.domain}${cookie.path} · ${[cookie.secure && 'Secure', cookie.httpOnly && 'HttpOnly', cookie.sameSite && `SameSite=${cookie.sameSite}`].filter(Boolean).join(' · ') || 'Session cookie'}`;
      details.append(title, attrs);
      const actions = document.createElement('div');
      actions.className = 'cookie-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'quiet';
      edit.textContent = 'Edit';
      edit.dataset.cookieAction = 'edit';
      edit.dataset.cookieIndex = String(index);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'quiet';
      remove.textContent = 'Delete';
      remove.dataset.cookieAction = 'delete';
      remove.dataset.cookieIndex = String(index);
      actions.append(edit, remove);
      row.append(details, actions);
      list.append(row);
    });
  }

  async function refreshCookieList() {
    const result = await api('/cookies');
    state.cookies = result.cookies || [];
    renderCookieList(state.cookies);
    $('#cookieStatus').textContent = `${state.cookies.length} cookie(s) stored locally.`;
  }

  function editCookie(cookie) {
    $('#cookieEditKey').value = JSON.stringify({ domain: cookie.domain, path: cookie.path, key: cookie.key });
    $('#cookieUrl').value = `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path}`;
    $('#cookieName').value = cookie.key;
    $('#cookieValue').value = cookie.value;
    $('#cookieDomain').value = cookie.hostOnly ? '' : cookie.domain;
    $('#cookiePath').value = cookie.path;
    const expiration = cookie.expires ? new Date(cookie.expires) : null;
    if (expiration && Number.isFinite(expiration.getTime())) {
      expiration.setMinutes(expiration.getMinutes() - expiration.getTimezoneOffset());
      $('#cookieExpires').value = expiration.toISOString().slice(0, 16);
    } else $('#cookieExpires').value = '';
    $('#cookieSameSite').value = cookie.sameSite || '';
    $('#cookieHostOnly').checked = cookie.hostOnly;
    $('#cookieSecure').checked = cookie.secure;
    $('#cookieHttpOnly').checked = cookie.httpOnly;
    $('#cookieCancelEdit').classList.remove('hidden');
    $('#cookieName').disabled = true;
    $('#cookieUrl').disabled = true;
    $('#cookieDomain').disabled = true;
    $('#cookiePath').disabled = true;
    $('#cookieValue').focus();
  }

  async function openCookieManager() {
    clearCookieForm();
    $('#cookieUrl').value = $('#url').value.startsWith('http') ? $('#url').value : '';
    $('#cookieBackdrop').classList.remove('hidden');
    try { await refreshCookieList(); }
    catch (error) { $('#cookieStatus').textContent = error.message; }
    $('#cookieUrl').focus();
  }

  async function saveCookie(event) {
    event.preventDefault();
    let previous;
    try { previous = $('#cookieEditKey').value ? JSON.parse($('#cookieEditKey').value) : null; }
    catch { return showError(new Error('The cookie being edited has an invalid identifier.')); }
    const expirationInput = $('#cookieExpires').value;
    const cookie = {
      url: $('#cookieUrl').value,
      key: $('#cookieName').value,
      value: $('#cookieValue').value,
      domain: $('#cookieDomain').value.trim(),
      hostOnly: $('#cookieHostOnly').checked,
      path: $('#cookiePath').value,
      secure: $('#cookieSecure').checked,
      httpOnly: $('#cookieHttpOnly').checked,
      sameSite: $('#cookieSameSite').value,
      expires: expirationInput ? new Date(expirationInput).toISOString() : null
    };
    try {
      const updated = previous ? await api('/cookies', { previous, cookie }, 'PUT') : await api('/cookies', cookie);
      state.cookies = updated.cookies || [];
      renderCookieList(state.cookies);
      $('#cookieStatus').textContent = `${state.cookies.length} cookie(s) stored locally.`;
      clearCookieForm();
      toast(previous ? 'Cookie updated' : 'Cookie saved locally');
    } catch (error) { showError(error); }
  }

  function bindCookies() {
    $('#manageCookiesButton').addEventListener('click', openCookieManager);
    $('#cookieForm').addEventListener('submit', saveCookie);
    $('#cookieCancelEdit').addEventListener('click', clearCookieForm);
    $('#cookieClose').addEventListener('click', () => $('#cookieBackdrop').classList.add('hidden'));
    $('#cookieBackdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) $('#cookieBackdrop').classList.add('hidden');
    });
    $('#cookieList').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-cookie-action]');
      if (!button) return;
      const cookie = state.cookies[Number(button.dataset.cookieIndex)];
      if (!cookie) return;
      if (button.dataset.cookieAction === 'edit') return editCookie(cookie);
      try {
        await api('/cookies/delete', { domain: cookie.domain, path: cookie.path, key: cookie.key });
        await refreshCookieList();
        toast('Cookie deleted');
      } catch (error) { showError(error); }
    });
  }

  app.cookieEditor = { bindCookies };
}
