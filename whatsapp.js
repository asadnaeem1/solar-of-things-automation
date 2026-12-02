function interpolate(value, values) {
  return value.replace(/\{\{(apiKey|to|message)\}\}/g, (_, key) => values[key]);
}

function renderJson(value, values) {
  if (typeof value === 'string') return interpolate(value, values);
  if (Array.isArray(value)) return value.map(item => renderJson(item, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderJson(item, values)]));
  }
  return value;
}

export function createWhatsAppSender(env, request = fetch) {
  const { WHATSAPP_TO: to, WHATSAPP_API_KEY: apiKey } = env;
  if (!/^\+[1-9]\d{6,14}$/.test(to ?? '') || !apiKey) {
    throw new Error('Set WHATSAPP_TO to your international number and fill WHATSAPP_API_KEY');
  }
  const provider = env.WHATSAPP_PROVIDER || 'custom';
  if (!['custom', 'callmebot'].includes(provider)) {
    throw new Error('WHATSAPP_PROVIDER must be custom or callmebot');
  }

  const callmebot = provider === 'callmebot';
  const method = callmebot ? 'GET' : (env.WHATSAPP_METHOD || 'POST').toUpperCase();
  if (!['GET', 'POST'].includes(method)) throw new Error('WHATSAPP_METHOD must be GET or POST');
  const urlTemplate = callmebot
    ? 'https://api.callmebot.com/whatsapp.php?phone={{to}}&text={{message}}&apikey={{apiKey}}'
    : env.WHATSAPP_URL;
  let url;
  try {
    const authority = urlTemplate.split(/[/?#]/).slice(0, 3).join('/');
    if (authority.includes('{{')) throw new Error();
    url = new URL(urlTemplate);
  } catch {
    throw new Error('Set WHATSAPP_URL to the provider endpoint with a fixed HTTPS host');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('WHATSAPP_URL must be HTTPS without embedded login details or a fragment');
  }
  let json;
  let successPattern;
  try {
    if (method === 'POST') json = JSON.parse(env.WHATSAPP_JSON || '{"to":"{{to}}","text":"{{message}}"}');
    if (env.WHATSAPP_SUCCESS_PATTERN) successPattern = new RegExp(env.WHATSAPP_SUCCESS_PATTERN);
  } catch {
    throw new Error('Check WHATSAPP_JSON and WHATSAPP_SUCCESS_PATTERN');
  }
  if (!urlTemplate.includes('{{message}}') && !JSON.stringify(json)?.includes('{{message}}')) {
    throw new Error('Add {{message}} to the WhatsApp URL query or JSON body');
  }

  return async function sendWhatsApp(message) {
    const values = { to, apiKey, message };
    const encoded = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, encodeURIComponent(value)]));
    const headers = {};
    if (!callmebot && env.WHATSAPP_AUTH_HEADER) {
      headers[env.WHATSAPP_AUTH_HEADER] = interpolate(env.WHATSAPP_AUTH_VALUE || '{{apiKey}}', values);
    }
    if (method === 'POST') headers['Content-Type'] = 'application/json';

    let response;
    try {
      response = await request(interpolate(urlTemplate, encoded), {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(renderJson(json, values)) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error('WhatsApp request failed or timed out');
    }
    if (!response.ok || response.status === 203) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`WhatsApp provider returned HTTP ${response.status}`);
    }
    if (successPattern && !successPattern.test(await response.text().catch(() => ''))) {
      throw new Error('WhatsApp provider response did not match the configured success pattern');
    }
    if (!successPattern) await response.body?.cancel().catch(() => {});
  };
}
