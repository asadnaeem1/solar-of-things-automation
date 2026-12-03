
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBotManager } from '../bots.js';
import { startDashboard } from '../dashboard.js';
import { openStore } from '../store.js';
import { buildSummary, localCalendar, previousDay } from '../summary.js';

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
  const summary = buildSummary(yesterday, data, 12.6, timeFor);
  assert.match(summary, /Station generation: 12\.6 kWh \(Siseli\)/);
  assert.match(summary, /Peak observed solar: 4 kW at 23:55/);
  assert.match(summary, /23:55  Grid off/);
  assert.doesNotMatch(summary, /Grid on/);
  assert.match(buildSummary(yesterday, data, null, timeFor), /Estimated generation: 0\.25 kWh/);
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
  assert.doesNotMatch(raw, /key-one|key-two|user:|a-test-dashboard-password/);
  assert.equal((await request('/api/bots/' + list.bots[0].id + '/test', 'POST')).status, 202);
  await bots.dispatch();
  assert.deepEqual(delivered.map(message => message.recipient), ['user:key-one']);
  assert.match(delivered[0].message, /Solar Max test/);
  assert.equal((await (await request('/api/siseli/check', 'POST')).json()).voltage, 235);
  assert.equal((await request('/api/logout', 'POST')).status, 200);
  assert.equal((await request('/api/bots')).status, 401);
});
