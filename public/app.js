
const $ = id => document.getElementById(id);
let refreshTimer;
let previousList;
let waitingFor;
let signedIn = false;

function feedback(id, text, isError = false) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle('error', isError);
}

function showLogin(text = '') {
  signedIn = false;
  clearInterval(refreshTimer);
  previousList = null;
  waitingFor = null;
  $('agent-list').replaceChildren();
  $('pairings').replaceChildren();
  $('agent-form').reset();
  for (const id of ['agent-feedback', 'pair-feedback', 'siseli-feedback']) feedback(id, '');
  $('dashboard').hidden = true;
  $('loading').hidden = true;
  $('logout').hidden = true;
  $('login').hidden = false;
  feedback('login-feedback', text, Boolean(text));
  $('password').focus();
}

async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Solar-Request': '1' },
    body: data ? JSON.stringify(data) : undefined,
  });
  const json = await response.json();
  if (response.status === 401 && path !== '/api/login') showLogin(signedIn ? 'Your session ended. Sign in again.' : '');
  if (!response.ok) throw new Error(json.error || 'Could not complete the request.');
  return json;
}

function create(tag, content, className) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content) element.textContent = content;
  return element;
}

function button(label, style, action) {
  const element = create('button', label, style);
  element.type = 'button';
  element.addEventListener('click', () => action(element));
  return element;
}

function rowFor(name, status, style = '') {
  const row = create('div', '', 'row');
  const header = create('div', '', 'row-head');
  header.append(create('strong', name), create('span', status, 'status ' + style));
  row.append(header);
  return row;
}

function notificationPreference(bot) {
  const field = create('label', '', 'notification-preference');
  field.append(create('span', 'Notifications'));
  const select = create('select');
  select.setAttribute('aria-label', 'Notifications for ' + bot.name);
  for (const [mode, text] of [
    ['all', 'All alerts and midnight summary'],
    ['alerts', 'Grid and battery alerts only'],
    ['summary', 'Midnight summary only'],
  ]) {
    const option = create('option', text);
    option.value = mode;
    select.append(option);
  }
  select.value = bot.notificationMode;
  select.addEventListener('change', async () => {
    select.disabled = true;
    try {
      await api('/api/bots/' + bot.id, 'PATCH', { notificationMode: select.value });
      feedback('agent-feedback', 'Notifications updated for ' + bot.name + '.');
      await refresh();
    } catch (error) {
      select.value = bot.notificationMode;
      feedback('agent-feedback', error.message, true);
    } finally {
      select.disabled = false;
    }
  });
  field.append(select);
  return field;
}

function showAgents({ bots, pairings }) {
  if (waitingFor && bots.some(bot => bot.id === waitingFor)) {
    feedback('pair-feedback', 'Agent linked. Use Send test to verify delivery.');
    waitingFor = null;
  } else if (waitingFor && pairings.some(pair => pair.id === waitingFor && pair.status === 'failed')) {
    feedback('pair-feedback', 'Pairing did not finish. Request another code to retry.', true);
    waitingFor = null;
  }
  const snapshot = JSON.stringify({ bots, pairings });
  if (snapshot === previousList) return;
  previousList = snapshot;
  $('agent-count').textContent = bots.length + ' linked';
  $('agent-empty').hidden = bots.length > 0 || pairings.length > 0;
  $('pairings').replaceChildren(...pairings.map(pair => {
    const failed = pair.status === 'failed';
    const row = rowFor(pair.name, failed ? 'Pairing failed' : 'Waiting for code', failed ? 'issue' : 'pending');
    if (failed) row.append(create('p', pair.error));
    else {
      row.append(create('p', 'Send this code in the agent’s WhatsApp chat:'), create('code', pair.code, 'pair-code'));
    }
    return row;
  }));
  $('agent-list').replaceChildren(...bots.map(bot => {
    const row = rowFor(bot.name, bot.lastError ? 'Delivery issue' : 'Linked', bot.lastError ? 'issue' : '');
    if (bot.testPending) row.append(create('p', 'Test message queued.'));
    else if (bot.lastError) row.append(create('p', bot.lastError));
    else if (bot.lastSent) row.append(create('p', 'Last accepted ' + new Date(bot.lastSent).toLocaleString()));
    else row.append(create('p', 'Ready to receive notifications.'));
    row.append(notificationPreference(bot));
    const actions = create('div', '', 'row-actions');
    const test = button('Send test', 'secondary', async element => {
      element.disabled = true;
      try {
        await api('/api/bots/' + bot.id + '/test', 'POST');
        feedback('agent-feedback', 'Test requested for ' + bot.name + '. Check its WhatsApp chat.');
        await refresh();
      } catch (error) {
        feedback('agent-feedback', error.message, true);
      } finally {
        element.disabled = false;
      }
    });
    test.disabled = Boolean(bot.testPending);
    const remove = button('Remove', 'remove', async element => {
      if (!confirm('Remove ' + bot.name + ' from solar alerts?')) return;
      element.disabled = true;
      try {
        await api('/api/bots/' + bot.id, 'DELETE');
        feedback('agent-feedback', bot.name + ' removed.');
        await refresh();
      } catch (error) {
        feedback('agent-feedback', error.message, true);
      } finally {
        element.disabled = false;
      }
    });
    actions.append(test, remove);
    row.append(actions);
    return row;
  }));
}

async function refresh() {
  try {
    const payload = await api('/api/bots');
    if (signedIn) showAgents(payload);
    return payload;
  } catch (error) {
    if (signedIn) feedback('agent-feedback', error.message, true);
    return null;
  }
}

async function openDashboard(payload) {
  signedIn = true;
  $('dashboard').hidden = false;
  $('logout').hidden = false;
  $('login').hidden = true;
  $('loading').hidden = true;
  clearInterval(refreshTimer);
  refreshTimer = setInterval(refresh, 2500);
  if (payload) showAgents(payload);
  else await refresh();
}

function handleForm(id, feedbackId, action) {
  const form = $(id);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
    feedback(feedbackId, '');
    try {
      await action(form);
    } catch (error) {
      feedback(feedbackId, error.message, true);
    } finally {
      submit.disabled = false;
    }
  });
}

handleForm('login-form', 'login-feedback', async () => {
  const password = $('password').value;
  $('password').value = '';
  await api('/api/login', 'POST', { password });
  await openDashboard();
});

handleForm('agent-form', 'pair-feedback', async form => {
  const name = $('agent-name').value;
  const key = $('agent-key').value;
  $('agent-key').value = '';
  const { id } = await api('/api/bots', 'POST', { name, key });
  waitingFor = id;
  form.reset();
  await refresh();
});

$('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', 'POST');
    showLogin();
  } catch (error) {
    if (signedIn) feedback('agent-feedback', error.message, true);
  }
});

$('siseli-check').addEventListener('click', async event => {
  const control = event.currentTarget;
  control.disabled = true;
  feedback('siseli-feedback', 'Checking…');
  try {
    const { voltage, timestamp, pvAvailable } = await api('/api/siseli/check', 'POST');
    const label = 'Connected · ' + voltage + ' V AC at ' + new Date(timestamp).toLocaleString() + '.';
    feedback('siseli-feedback', label + (pvAvailable ? ' Solar power is available.' : ' This sample has no solar power field.'));
  } catch (error) {
    feedback('siseli-feedback', error.message, true);
  } finally {
    control.disabled = false;
  }
});

try {
  await openDashboard(await api('/api/bots'));
} catch (error) {
  if ($('login').hidden) showLogin('Could not connect. Try signing in again.');
}
