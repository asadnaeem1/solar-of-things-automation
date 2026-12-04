
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createWhatsAppAgent, isAgentRecipient } from './whatsapp-agent.js';
import { createWhatsAppSender } from './whatsapp.js';
import { TEST_MESSAGE } from './notification-text.js';

const keyHash = key => createHash('sha256').update(key).digest('hex');
const LEGACY_ID = 'env';

export function importEnvBot(store, env, link) {
  if (store.getSetting('importedEnvBot')) return;
  const provider = env.WHATSAPP_PROVIDER || 'agent';
  const key = env.WHATSAPP_API_KEY?.trim();
  let bot;
  if (provider === 'agent') {
    if (key && isAgentRecipient(link?.recipient) && link.keyHash === keyHash(key)) {
      bot = { id: LEGACY_ID, name: 'Solar Alerts', provider, apiKey: key, keyHash: keyHash(key), recipient: link.recipient };
    }
  } else if (key) {
    createWhatsAppSender(env);
    bot = { id: LEGACY_ID, name: 'Configured WhatsApp sender', provider: 'env' };
  }
  if (bot) store.atomic(() => {
    if (!store.getBot(LEGACY_ID) && (!bot.keyHash || !store.hasKey(bot.keyHash))) store.addBot(bot);
    store.setSetting('importedEnvBot', '1');
  });
}

export async function pairEnvBot(store, env, showCode) {
  if ((env.WHATSAPP_PROVIDER || 'agent') !== 'agent') throw new Error('Set WHATSAPP_PROVIDER=agent for personal agent pairing.');
  const apiKey = env.WHATSAPP_API_KEY?.trim();
  const agent = createWhatsAppAgent(apiKey);
  const code = 'solar ' + randomInt(100000, 1000000);
  showCode(code);
  const recipient = await agent.findRecipient(code);
  store.atomic(() => {
    store.upsertEnvBot({ id: LEGACY_ID, name: 'Solar Alerts', provider: 'agent', apiKey, keyHash: keyHash(apiKey), recipient });
    store.setSetting('importedEnvBot', '1');
  });
}

export function createBotManager(store, env, { createAgent = createWhatsAppAgent } = {}) {
  const pairings = new Map();
  const activeSends = new Set();

  function send(bot, text) {
    if (bot.provider === 'env') return createWhatsAppSender(env)(text);
    return createAgent(bot.apiKey).sendMessage(bot.recipient, text);
  }

  function startPairing(name, apiKey) {
    const hash = keyHash(apiKey);
    if (store.hasKey(hash) || [...pairings.values()].some(pair => pair.hash === hash && pair.status === 'pairing')) {
      throw new Error('This agent key is already linked or being paired.');
    }
    if (store.botCount() + [...pairings.values()].filter(pair => pair.status === 'pairing').length >= 20) {
      throw new Error('This dashboard supports up to 20 linked agents.');
    }
    const id = randomUUID();
    const code = 'solar ' + randomInt(100000, 1000000);
    const pair = { id, name, code, hash, status: 'pairing', expires: Date.now() + 5 * 60000 };
    pairings.set(id, pair);
    const agent = createAgent(apiKey);
    void (async () => {
      try {
        const recipient = await agent.findRecipient(code);
        store.addBot({ id, name, provider: 'agent', apiKey, keyHash: hash, recipient });
        pairings.delete(id);
      } catch (error) {
        pair.code = null;
        pair.status = 'failed';
        pair.error = error.message;
      }
    })();
    return { id, code };
  }

  function list() {
    for (const [id, pair] of pairings) {
      if (pair.expires <= Date.now() && pair.status !== 'pairing') pairings.delete(id);
    }
    return {
      bots: store.listBots(),
      pairings: [...pairings.values()].map(({ id, name, code, status, error }) => ({ id, name, code, status, error })),
    };
  }

  async function dispatch() {
    await Promise.all(store.dueJobs(Date.now()).map(async job => {
      if (activeSends.has(job.botId)) return;
      const bot = store.getBot(job.botId);
      if (!bot) return;
      activeSends.add(job.botId);
      try {
        let failure = null;
        try {
          await send(bot, job.message);
        } catch (error) {
          failure = error.message;
          console.warn('WhatsApp delivery to ' + bot.name + ' failed: ' + failure);
        }
        const delay = Math.min(3600000, 30000 * 2 ** Math.min(job.attempts, 7));
        store.finishJob(job, failure, Date.now() + delay);
      } finally {
        activeSends.delete(job.botId);
      }
    }));
  }

  async function testAll() {
    const bots = store.listBots();
    if (!bots.length) throw new Error('Link a WhatsApp agent in the dashboard or run npm run setup:whatsapp.');
    let failed = false;
    for (const { id, name } of bots) {
      try {
        await send(store.getBot(id), TEST_MESSAGE);
        console.log('WhatsApp accepted the test for ' + name + '.');
      } catch (error) {
        failed = true;
        console.warn(name + ': ' + error.message);
      }
    }
    if (failed) throw new Error('One or more test messages failed.');
  }

  return {
    list, startPairing, dispatch, testAll,
    remove: id => store.removeBot(id),
    setNotificationMode: (id, mode) => store.setNotificationMode(id, mode),
    queueTest: id => store.queueTest(id, TEST_MESSAGE),
  };
}
