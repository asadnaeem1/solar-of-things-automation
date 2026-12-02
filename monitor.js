import { createHash, randomInt } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createSiseliClient } from './siseli.js';
import { createWhatsAppSender } from './whatsapp.js';
import { createWhatsAppAgent, isAgentRecipient } from './whatsapp-agent.js';

const gridStates = ['on', 'off'];

export function recordReading(state, { voltage, timestamp }) {
  if (timestamp <= state.timestamp) return state;
  const grid = voltage === 0 ? 'off' : 'on';
  const pending = state.grid && grid !== state.grid
    ? [...state.pending, { grid, voltage, timestamp }]
    : state.pending;
  return { ...state, grid, timestamp, pending };
}

async function readState(path, deviceId) {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (state.deviceId !== deviceId || !gridStates.includes(state.grid)
        || !Number.isFinite(state.timestamp) || !Array.isArray(state.pending)
        || !state.pending.every(item => gridStates.includes(item?.grid)
          && Number.isFinite(item.voltage) && Number.isFinite(item.timestamp))) {
      throw new Error('invalid state');
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { deviceId, grid: null, timestamp: 0, pending: [] };
    throw new Error('Cannot read saved grid state. Check STATE_PATH and that it belongs to this device.');
  }
}

async function saveState(path, state) {
  await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

function seconds(env, name, fallback, min) {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > 86400) {
    throw new Error(`Set ${name} to a whole number between ${min} and 86400`);
  }
  return value * 1000;
}

function formatAlert({ grid, voltage, timestamp }, formatTime) {
  const title = grid === 'off' ? 'Grid went off' : 'Grid is back';
  return `${title}\nInverter AC input: ${voltage} V\nReading time: ${formatTime.format(timestamp)}`;
}

function agentLinkPath(statePath) {
  return resolve(dirname(statePath), 'whatsapp-agent.json');
}

function agentKeyHash(env) {
  return createHash('sha256').update(env.WHATSAPP_API_KEY.trim()).digest('hex');
}

async function setupWhatsApp(env, statePath) {
  if ((env.WHATSAPP_PROVIDER || 'agent') !== 'agent') {
    throw new Error('Set WHATSAPP_PROVIDER=agent to link a personal WhatsApp agent');
  }
  const agent = createWhatsAppAgent(env.WHATSAPP_API_KEY);
  const pairingText = `solar ${randomInt(100000, 1000000)}`;
  console.log(`Open your agent's chat in WhatsApp and send: ${pairingText}`);
  const recipient = await agent.findRecipient(pairingText);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  await saveState(agentLinkPath(statePath), { recipient, keyHash: agentKeyHash(env) });
  console.log('WhatsApp agent linked. Run npm run test:whatsapp to check delivery.');
}

async function configuredWhatsAppSender(env, statePath) {
  if ((env.WHATSAPP_PROVIDER || 'agent') !== 'agent') return createWhatsAppSender(env);

  const agent = createWhatsAppAgent(env.WHATSAPP_API_KEY);
  const link = await readFile(agentLinkPath(statePath), 'utf8').then(JSON.parse).catch(() => null);
  if (!isAgentRecipient(link?.recipient) || link.keyHash !== agentKeyHash(env)) {
    throw new Error('No chat is linked to this WhatsApp agent key. Run npm run setup:whatsapp');
  }
  return message => agent.sendMessage(link.recipient, message);
}

async function main(env, command) {
  const statePath = resolve(env.STATE_PATH || 'data/grid-state.json');
  if (command === '--setup-whatsapp') {
    await setupWhatsApp(env, statePath);
    return;
  }
  if (command === '--test-whatsapp') {
    const sendWhatsApp = await configuredWhatsAppSender(env, statePath);
    await sendWhatsApp('Solar Max test: WhatsApp alerts are connected.');
    console.log('WhatsApp provider accepted the test message.');
    return;
  }
  if (command && command !== '--check-siseli') throw new Error('Unknown command');

  const { SISELI_ACCOUNT: account, SISELI_PASSWORD: password, SISELI_DEVICE_ID: deviceId } = env;
  if (!account || !password || !/^\d+$/.test(deviceId ?? '')) {
    throw new Error('Fill SISELI_ACCOUNT, SISELI_PASSWORD, and numeric SISELI_DEVICE_ID');
  }
  const timeZone = env.TIME_ZONE || 'Asia/Karachi';
  const formatTime = new Intl.DateTimeFormat('en-PK', {
    timeZone, dateStyle: 'medium', timeStyle: 'short',
  });
  const latestReading = createSiseliClient({
    account, password, deviceId, timeZone,
    maxAgeMs: seconds(env, 'MAX_SAMPLE_AGE_SECONDS', 900, 60),
  });
  if (command === '--check-siseli') {
    const { voltage, timestamp } = await latestReading();
    console.log(`Siseli AC input: ${voltage} V at ${formatTime.format(timestamp)}`);
    return;
  }

  const sendWhatsApp = await configuredWhatsAppSender(env, statePath);
  const pollInterval = seconds(env, 'POLL_SECONDS', 60, 30);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  let state = await readState(statePath, deviceId);
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());

  console.log('Monitoring Solar Max grid voltage.');
  while (!stop.signal.aborted) {
    const reading = await latestReading().catch(error => {
      console.warn(error.message);
      return null;
    });
    if (reading) {
      const next = recordReading(state, reading);
      if (next !== state) {
        await saveState(statePath, next);
        if (next.grid !== state.grid) {
          console.log(`Grid ${next.grid} at ${formatTime.format(reading.timestamp)}`);
        }
        state = next;
      }
    }

    if (!stop.signal.aborted && state.pending.length) {
      const alert = state.pending[0];
      const sent = await sendWhatsApp(formatAlert(alert, formatTime)).then(() => true, error => {
        console.warn(`${error.message}. Will retry the pending alert.`);
        return false;
      });
      if (sent) {
        const updated = { ...state, pending: state.pending.slice(1) };
        await saveState(statePath, updated);
        state = updated;
        console.log(`WhatsApp provider accepted grid ${alert.grid} alert.`);
      }
    }
    await sleep(pollInterval, undefined, { signal: stop.signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env, process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
