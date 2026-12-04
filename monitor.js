
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createSiseliClient } from './siseli.js';
import { createBotManager, importEnvBot, pairEnvBot } from './bots.js';
import { localCalendar, previousDay, observedDowntime, buildSummary } from './summary.js';
import { formatGridAlert, formatLowBatteryAlert } from './notification-text.js';
import { openStore } from './store.js';
import { startDashboard } from './dashboard.js';

function seconds(env, name, fallback, min) {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > 86400) {
    throw new Error('Set ' + name + ' to a whole number between ' + min + ' and 86400');
  }
  return value * 1000;
}

async function optionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Could not read legacy state at ' + path);
  }
}

async function repeat(task, interval, signal) {
  while (!signal.aborted) {
    await task();
    await sleep(interval, undefined, { signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

async function main(env, command) {
  if (command && !['--check-siseli', '--setup-whatsapp', '--test-whatsapp'].includes(command)) {
    throw new Error('Unknown command');
  }
  const { SISELI_ACCOUNT: account, SISELI_PASSWORD: password, SISELI_DEVICE_ID: deviceId } = env;
  if (!/^\d+$/.test(deviceId ?? '')) throw new Error('Set SISELI_DEVICE_ID to your numeric inverter ID.');
  if ((!command || command === '--check-siseli') && (!account || !password)) {
    throw new Error('Fill SISELI_ACCOUNT and SISELI_PASSWORD.');
  }
  const timeZone = env.TIME_ZONE || 'Asia/Karachi';
  const { dayFor, timeFor } = localCalendar(timeZone);
  const timeFormat = new Intl.DateTimeFormat('en-PK', { timeZone, dateStyle: 'medium', timeStyle: 'short' });
  const maxAgeMs = seconds(env, 'MAX_SAMPLE_AGE_SECONDS', 900, 60);
  const siseli = createSiseliClient({ account, password, deviceId, timeZone, maxAgeMs });
  let liveRequest;
  const latest = () => liveRequest ??= siseli.latestReading().finally(() => { liveRequest = null; });
  const alertFor = reading => formatGridAlert(reading, timeFormat.format);

  if (command === '--check-siseli') {
    const reading = await latest();
    console.log('Siseli AC input: ' + reading.voltage + ' V at ' + timeFormat.format(reading.timestamp));
    const stationKwh = await siseli.stationGeneration(dayFor(reading.timestamp)).catch(() => null);
    if (reading.pvKw !== null) console.log('Live solar power is available.');
    if (reading.batteryPct !== null) console.log('Battery percentage is available.');
    if (stationKwh !== null) console.log('Siseli station daily generation is available.');
    return;
  }

  const lowBatteryThreshold = Number(env.LOW_BATTERY_THRESHOLD?.trim() || 20);
  if (!Number.isInteger(lowBatteryThreshold) || lowBatteryThreshold < 0 || lowBatteryThreshold > 100) {
    throw new Error('Set LOW_BATTERY_THRESHOLD to a whole number from 0 to 100.');
  }
  const batteryAlertFor = data => formatLowBatteryAlert(data, timeFormat.format);
  const oldState = resolve(env.STATE_PATH || 'data/grid-state.json');
  const store = openStore(resolve(env.DB_PATH || 'data/solar.sqlite'), {
    deviceId, timeZone, firstDay: dayFor(Date.now()), maxGapMs: maxAgeMs, lowBatteryThreshold,
  });
  const stop = new AbortController();
  let dashboard;
  const tasks = [];

  try {
    if (!store.getSetting('importedEnvBot')) {
      importEnvBot(store, env, await optionalJson(resolve(dirname(oldState), 'whatsapp-agent.json')));
    }
    const bots = createBotManager(store, env);
    if (command === '--setup-whatsapp') {
      await pairEnvBot(store, env, code => console.log("Open your agent's chat in WhatsApp and send: " + code));
      console.log('WhatsApp agent linked. Run npm run test:whatsapp to check delivery.');
      return;
    }
    if (command === '--test-whatsapp') {
      await bots.testAll();
      return;
    }
    if (!store.getSetting('legacyGrid')) {
      store.importLegacyGrid(await optionalJson(oldState), alertFor);
    }
    if (env.DASHBOARD_PASSWORD) {
      dashboard = await startDashboard(env, bots, latest);
    }

    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    const interval = seconds(env, 'POLL_SECONDS', 60, 30);
    console.log('Monitoring Solar of Things inverter.');
    async function poll() {
      const reading = await latest().catch(error => {
        console.warn(error.message);
        return null;
      });
      if (reading) store.recordReading(reading, dayFor(reading.timestamp), alertFor, batteryAlertFor);
    }
    async function summarize() {
      const day = store.daysToSummarize(previousDay(dayFor(Date.now())));
      if (!day) return;
      const stationKwh = await siseli.stationGeneration(day).catch(error => {
        console.warn('Station generation unavailable for ' + day + ': ' + error.message);
        return null;
      });
      const data = store.readDay(day);
      const downtime = observedDowntime(day, data, dayFor, maxAgeMs);
      const message = buildSummary(day, data, stationKwh, timeFor, downtime);
      if (store.queueSummary(day, message)) console.log('Queued solar summary for ' + day + '.');
    }
    tasks.push(repeat(poll, interval, stop.signal), repeat(summarize, 10000, stop.signal), repeat(bots.dispatch, 2000, stop.signal));
    await Promise.all(tasks);
  } finally {
    stop.abort();
    await dashboard?.close();
    await Promise.allSettled(tasks);
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env, process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
