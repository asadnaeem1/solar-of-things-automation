
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createBotManager } from '../bots.js';
import { startDashboard } from '../dashboard.js';
import { openStore } from '../store.js';
import { buildSummary, localCalendar, observedDowntime, previousDay } from '../summary.js';
import { formatGridAlert, formatLowBatteryAlert } from '../notification-text.js';

const { dayFor, timeFor } = localCalendar('Asia/Karachi');
const boot = { deviceId: '123', timeZone: 'Asia/Karachi', firstDay: '2026-12-02' };
const alert = ({ grid }) => 'Grid ' + grid;
const reading = (timestamp, voltage, pvKw) => ({ timestamp, voltage, pvKw, dailyPvKwh: null, loadKw: 0.6, batteryPct: 88 });

function temporaryStore() {
  const dir = mkdtempSync(join(tmpdir(), 'solar-monitor-test-'));
  return { path: join(dir, 'solar.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('calendar boundary closes the previous local day and summary survives a restart', t => {
  const { path, cleanup } = temporaryStore();
  const midnight = Date.parse('2026-12-02T19:00:00Z');
  const previous = midnight - 5 * 60000;
  assert.equal(dayFor(previous), '2026-12-02');
  assert.equal(dayFor(midnight), '2026-12-03');
  const db = openStore(path, boot);
  db.addBot({ id: 'a', provider: 'agent', name: 'Bot A' });
  db.recordReading(reading(previous - 300000, 220, 2), dayFor(previous), alert);
  db.recordReading(reading(previous, 0, 4), dayFor(previous), alert);
  assert.equal(db.recordReading(reading(previous, 240, 9), dayFor(previous), alert), false);
  db.recordReading(reading(midnight, 230, 0), dayFor(midnight), alert);
  const yesterday = previousDay(dayFor(midnight));
  assert.equal(db.daysToSummarize(yesterday), yesterday);
  const data = db.readDay(yesterday);
  const downtime = observedDowntime(yesterday, data, dayFor, 15 * 60000);
  const summary = buildSummary(yesterday, data, 12.6, timeFor, downtime);
  assert.match(summary, /^☀️ \*Daily solar summary\*/u);
  assert.match(summary, /Station generation · \*12\.6 kWh\* \(Siseli\)/);
  assert.match(summary, /Peak observed solar · \*4 kW\* at 23:55/);
  assert.match(summary, /Observed downtime · \*5 min\* \(10 min covered\)/);
  assert.match(summary, /Observed outages · \*1\*/);
  assert.match(summary, /Longest observed outage · \*5 min\*/);
  assert.match(summary, /🔴 23:55 · Grid off/u);
  assert.doesNotMatch(summary, /Grid on/);
  assert.match(buildSummary(yesterday, data, null, timeFor, downtime), /Estimated generation · \*0\.25 kWh\*/);
  assert.equal(db.queueSummary(yesterday, summary), true);
  db.close();

  const reloaded = openStore(path, boot);
  assert.equal(reloaded.daysToSummarize(yesterday), undefined);
  assert.equal(reloaded.queueSummary(yesterday, summary), false);
  assert.equal(reloaded.readDay(yesterday).readings.length, 2);
  assert.equal(reloaded.dueJobs(Date.now())[0].message, 'Grid off');
  reloaded.close();
  cleanup();
});

test('outage timing survives restart, splits at midnight, and excludes long telemetry gaps', () => {
  const { path, cleanup } = temporaryStore();
  const midnight = Date.parse('2026-12-02T19:00:00Z');
  const minute = 60000;
  const maxGap = 15 * minute;
  const formatAlert = data => formatGridAlert(data, timeFor);
  let store = openStore(path, boot);
  try {
    store.addBot({ id: 'a', provider: 'agent', name: 'Bot A' });
    const sample = (offset, voltage) => {
      const timestamp = midnight + offset * minute;
      store.recordReading(reading(timestamp, voltage, 0), dayFor(timestamp), formatAlert);
    };
    const nextMessage = () => {
      const [job] = store.dueJobs(Date.now());
      store.finishJob(job, null);
      return job.message;
    };
    sample(-10, 230);
    sample(-5, 0);
    store.close();
    store = openStore(path, boot);
    sample(2, 0);
    sample(5, 230);
    assert.match(nextMessage(), /^🔴 \*Grid went off\*/u);
    assert.match(nextMessage(), /^🟢 \*Grid is back\*[\s\S]*Observed outage · \*10 min\*/u);

    assert.deepEqual(observedDowntime('2026-12-02', store.readDay('2026-12-02'), dayFor, maxGap), {
      offMs: 5 * minute, coveredMs: 10 * minute, outageCount: 1, longestMs: 5 * minute,
    });
    assert.deepEqual(observedDowntime('2026-12-03', store.readDay('2026-12-03'), dayFor, maxGap), {
      offMs: 5 * minute, coveredMs: 5 * minute, outageCount: 1, longestMs: 5 * minute,
    });
    sample(10, 0);
    sample(40, 230);
    nextMessage();
    assert.match(nextMessage(), /Time between off and on readings · \*30 min\*[\s\S]*actual duration uncertain/u);
    assert.deepEqual(observedDowntime('2026-12-03', store.readDay('2026-12-03'), dayFor, maxGap), {
      offMs: 5 * minute, coveredMs: 10 * minute, outageCount: 2, longestMs: 5 * minute,
    });
    sample(48, 0);
    sample(60, 230);
    assert.deepEqual(observedDowntime('2026-12-03', store.readDay('2026-12-03'), dayFor, maxGap), {
      offMs: 17 * minute, coveredMs: 30 * minute, outageCount: 3, longestMs: 12 * minute,
    });
    assert.match(formatAlert({ grid: 'on', voltage: 230, timestamp: midnight }), /duration unavailable/);
  } finally {
    store.close();
    cleanup();
  }
});

test('a short daylight saving day clips downtime at both local boundaries', () => {
  const clock = localCalendar('America/New_York');
  const day = '2026-03-08';
  const sample = iso => reading(Date.parse(iso), 0, 0);
  const data = {
    before: sample('2026-03-08T04:56:00Z'),
    readings: [sample('2026-03-08T05:04:00Z'), sample('2026-03-09T03:56:00Z')],
    after: sample('2026-03-09T04:04:00Z'),
  };
  assert.deepEqual(observedDowntime(day, data, clock.dayFor, 15 * 60000), {
    offMs: 8 * 60000, coveredMs: 8 * 60000, outageCount: 1, longestMs: 8 * 60000,
  });
  const missing = { readings: [], events: [] };
  const downtime = observedDowntime(day, missing, clock.dayFor, 15 * 60000);
  assert.match(buildSummary(day, missing, null, clock.timeFor, downtime), /Observed downtime unavailable/);
});


test('battery warning is sent once per observed outage and respects each agent preference', async () => {
  const { path, cleanup } = temporaryStore();
  const threshold = 20;
  let store = openStore(path, { ...boot, lowBatteryThreshold: threshold });
  const delivered = [];
  const start = Date.parse('2026-12-02T15:00:00+05:00');
  const sample = (minutes, voltage, batteryPct) => {
    const timestamp = start + minutes * 60000;
    store.recordReading({ ...reading(timestamp, voltage, 0), batteryPct }, dayFor(timestamp),
      alert, data => formatLowBatteryAlert(data, timeFor));
  };
  try {
    for (const id of ['both', 'daily', 'alerts']) {
      store.addBot({ id, name: id, provider: 'agent', apiKey: id, recipient: 'user:' + id });
    }
    assert.equal(store.setNotificationMode('daily', 'summary'), true);
    assert.equal(store.setNotificationMode('alerts', 'alerts'), true);
    sample(0, 230, 18);
    sample(5, 0, null);
    sample(10, 0, threshold);
    sample(15, 0, 19);
    store.close();
    store = openStore(path, { ...boot, lowBatteryThreshold: threshold });
    sample(20, 0, 18);
    sample(25, 0, 25);
    sample(30, 0, 17);
    sample(35, 230, 17);
    sample(40, 0, 16);
    store.queueSummary(boot.firstDay, 'Midnight recap');

    const bots = createBotManager(store, {}, { createAgent: () => ({
      async sendMessage(to, message) { delivered.push({ to, message }); },
    }) });
    const forAgent = id => delivered.filter(entry => entry.to === 'user:' + id).map(entry => entry.message);
    while (store.dueJobs(Date.now()).length) await bots.dispatch();
    const warnings = forAgent('both').filter(message => message.startsWith('🪫'));
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Battery · \*19%\*/);
    assert.match(warnings[1], /Battery · \*16%\*/);
    assert.deepEqual(forAgent('daily'), ['Midnight recap']);
    assert.ok(forAgent('both').includes('Midnight recap'));
    assert.deepEqual(forAgent('alerts'), forAgent('both').filter(message => message !== 'Midnight recap'));

    // Changing preferences also removes queued messages of the disabled type.
    sample(45, 230, 15);
    assert.ok(store.dueJobs(Date.now()).some(job => job.botId === 'alerts' && job.kind === 'grid'));
    assert.ok(store.setNotificationMode('alerts', 'summary'));
    assert.ok(!store.dueJobs(Date.now()).some(job => job.botId === 'alerts'));
    assert.ok(bots.queueTest('alerts'));
    await bots.dispatch();
    assert.match(forAgent('alerts').at(-1), /Solar Max test/);
  } finally {
    store.close();
    cleanup();
  }
});

test('a previously linked bot keeps all notifications after the database upgrade', () => {
  const { path, cleanup } = temporaryStore();
  const old = new DatabaseSync(path);
  old.exec(
    'CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, apiKey TEXT,' +
    'keyHash TEXT UNIQUE, recipient TEXT, addedAt INTEGER NOT NULL, lastSent INTEGER, lastError TEXT);' +
    "INSERT INTO bots (id, name, provider, addedAt) VALUES ('env', 'Existing agent', 'agent', 1);",
  );
  old.close();
  const upgraded = openStore(path, boot);
  try {
    assert.equal(upgraded.listBots()[0].notificationMode, 'all');
    assert.ok(upgraded.setNotificationMode('env', 'summary'));
    upgraded.upsertEnvBot({ id: 'env', name: 'Existing agent', provider: 'agent', apiKey: 'replacement' });
    assert.equal(upgraded.listBots()[0].notificationMode, 'summary');
  } finally {
    upgraded.close();
    cleanup();
  }
});


test('an unavailable bot retries independently and removal clears its queued alerts', async t => {
  const { path, cleanup } = temporaryStore();
  const db = openStore(path, boot);
  t.after(() => { db.close(); cleanup(); });
  for (const id of ['a', 'b']) db.addBot({ id, name: id, provider: 'agent', apiKey: id, recipient: 'user:' + id });
  const calls = [];
  const manager = createBotManager(db, {}, { createAgent: key => ({
    async sendMessage(to, text) {
      calls.push({ to, text });
      if (key === 'a') throw new Error('Temporary provider error');
    },
  }) });
  db.recordReading(reading(1, 230, 0), boot.firstDay, alert);
  db.recordReading(reading(2, 0, 0), boot.firstDay, alert);
  db.recordReading(reading(3, 230, 0), boot.firstDay, alert);
  db.queueSummary(boot.firstDay, 'Daily summary');
  await manager.dispatch();
  await manager.dispatch();
  await manager.dispatch();
  assert.deepEqual(calls.filter(call => call.to === 'user:b').map(call => call.text), ['Grid off', 'Grid on', 'Daily summary']);
  assert.equal(calls.filter(call => call.to === 'user:a').length, 1);
  assert.equal(db.dueJobs(Date.now() + 60000).length, 1);
  assert.equal(manager.remove('a'), true);
  assert.equal(db.dueJobs(Date.now() + 60000).length, 0);
});

test('dashboard protects setup, links two keys, and queues test and Siseli checks', async t => {
  const { path, cleanup } = temporaryStore();
  const db = openStore(path, boot);
  const preferences = createServer();
  preferences.listen(0, '127.0.0.1');
  await once(preferences, 'listening');
  const { port } = preferences.address();
  await new Promise(resolve => preferences.close(resolve));

  const delivered = [];
  const bots = createBotManager(db, {}, { createAgent: key => ({
    async findRecipient(code) {
      assert.match(code, /^solar \d{6}$/);
      return 'user:' + key;
    },
    async sendMessage(recipient, message) {
      delivered.push({ recipient, message });
    },
  }) });
  const local = 'http://127.0.0.1:' + port;
  const dashboard = await startDashboard({
    DASHBOARD_PASSWORD: 'a-test-dashboard-password',
    DASHBOARD_PORT: String(port),
    DASHBOARD_ORIGIN: 'https://solar.test',
  }, bots, async () => reading(1, 235, 2));
  t.after(async () => { await dashboard.close(); db.close(); cleanup(); });
  let cookie;
  const request = (path, method = 'GET', body, origin = local) => fetch(local + path, {
    method, headers: { Origin: origin, 'X-Solar-Request': '1', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  assert.equal((await request('/api/bots')).status, 401);
  assert.equal((await request('/api/login', 'POST', { password: 'bad' })).status, 401);
  const login = await request('/api/login', 'POST', { password: 'a-test-dashboard-password' });
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/bots', 'POST', { name: 'Agent A', key: 'key-one' }, 'https://untrusted.test')).status, 403);
  for (const [name, key] of [['Agent A', 'key-one'], ['Agent B', 'key-two']]) {
    const response = await request('/api/bots', 'POST', { name, key });
    assert.equal(response.status, 202);
    assert.match((await response.json()).code, /^solar \d{6}$/);
  }

  const response = await request('/api/bots');
  const raw = await response.text();
  const list = JSON.parse(raw);
  assert.equal(list.bots.length, 2);
  assert.ok(list.bots.every(bot => bot.notificationMode === 'all'));
  const botPath = '/api/bots/' + list.bots[0].id;
  assert.equal((await request(botPath, 'PATCH', { notificationMode: 'summary' }, 'https://untrusted.test')).status, 403);
  assert.equal((await request(botPath, 'PATCH', { notificationMode: 'invalid' })).status, 400);
  assert.equal((await request(botPath, 'PATCH', { notificationMode: 'summary' })).status, 200);
  assert.equal((await (await request('/api/bots')).json()).bots[0].notificationMode, 'summary');
  assert.doesNotMatch(raw, /key-one|key-two|user:|a-test-dashboard-password/);
  assert.equal((await request('/api/bots/' + list.bots[0].id + '/test', 'POST')).status, 202);
  await bots.dispatch();
  assert.deepEqual(delivered.map(message => message.recipient), ['user:key-one']);
  assert.match(delivered[0].message, /^✅ \*Solar Max test\*\n/u);
  assert.equal((await (await request('/api/siseli/check', 'POST')).json()).voltage, 235);
  assert.equal((await request('/api/logout', 'POST')).status, 200);
  assert.equal((await request('/api/bots')).status, 401);
});
