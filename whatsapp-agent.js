const BASE_URL = 'https://api.whatsapp.com/agent/v1';
const PRODUCT = 'whatsapp';

export function isAgentRecipient(value) {
  return typeof value === 'string' && /^user:\S+$/.test(value);
}

export function createWhatsAppAgent(apiKey, request = fetch) {
  const key = apiKey?.trim();
  if (!key) throw new Error('Set WHATSAPP_API_KEY to the key from your WhatsApp agent chat');

  async function call(path, body) {
    const headers = { Authorization: `Bearer ${key}` };
    if (body) headers['Content-Type'] = 'application/json';

    let response;
    try {
      response = await request(BASE_URL + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(45000),
      });
    } catch {
      throw new Error('WhatsApp Agent Platform request failed or timed out');
    }

    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const code = payload?.error?.code;
      if (response.status === 401 || code === 190 || (response.status === 400 && code === 100 && !body)) {
        throw new Error('WhatsApp rejected the agent key. Check WHATSAPP_API_KEY in .env');
      }
      if (response.status === 403 && body) {
        throw new Error('WhatsApp rejected the linked recipient. Run npm run setup:whatsapp again');
      }
      if (response.status === 409 && !body) {
        throw new Error('Another process is polling this WhatsApp agent. Stop it and retry setup');
      }
      const apiCode = Number.isInteger(code) ? ` (code ${code})` : '';
      throw new Error(`WhatsApp Agent Platform returned HTTP ${response.status}${apiCode}`);
    }
    return response;
  }

  async function findRecipient(pairingText) {
    let offset;
    for (let attempt = 0; attempt < 5; attempt++) {
      const query = new URLSearchParams({ limit: '50', timeout: '25' });
      if (offset !== undefined) query.set('offset', offset);
      const response = await call(`/updates?${query}`);
      if (response.status === 204) continue;
      const updates = await response.text().then(body => JSON.parse(body, (name, value, context) =>
        name === 'next_offset' && typeof value === 'number' ? context.source : value,
      )).catch(() => null);
      const messages = updates?.entry?.[0]?.changes?.[0]?.value?.messages;
      if (!Array.isArray(messages) || typeof updates.next_offset !== 'string' || !/^\d+$/.test(updates.next_offset)) {
        throw new Error('WhatsApp Agent Platform returned an invalid updates response');
      }
      const matched = messages.find(item => item?.type === 'text'
        && typeof item.text?.body === 'string' && item.text.body.trim() === pairingText
        && isAgentRecipient(item.from));
      if (matched) return matched.from;
      offset = updates.next_offset;
    }
    throw new Error('No matching message arrived. Run npm run setup:whatsapp and send the new code in the agent chat');
  }

  async function sendMessage(to, message) {
    const response = await call('/messages', {
      messaging_product: PRODUCT,
      to,
      type: 'text',
      text: { body: message },
    });
    const confirmation = await response.json().catch(() => null);
    return confirmation?.messages?.[0]?.id;
  }

  return { findRecipient, sendMessage };
}
