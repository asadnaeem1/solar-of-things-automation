
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const SESSION_MS = 8 * 3600000;
const hash = text => createHash('sha256').update(text).digest();

async function readJson(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Expected JSON.');
  let body = '';
  for await (const chunk of request.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 8192) throw new Error('Request is too large.');
  }
  const value = JSON.parse(body);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
  return value;
}

export async function startDashboard(env, bots, latestReading) {
  if (env.DASHBOARD_PASSWORD.length < 12) throw new Error('Use at least 12 characters for DASHBOARD_PASSWORD.');
  const port = Number(env.DASHBOARD_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set DASHBOARD_PORT to a valid port.');
  const allowed = new Map([
    ['127.0.0.1:' + port, 'http://127.0.0.1:' + port],
    ['localhost:' + port, 'http://localhost:' + port],
  ]);
  if (env.DASHBOARD_ORIGIN) {
    let url;
    try { url = new URL(env.DASHBOARD_ORIGIN); } catch { /* invalid URL */ }
    if (!url || url.protocol !== 'https:' || url.href !== url.origin + '/') {
      throw new Error('Set DASHBOARD_ORIGIN to your https:// hostname without a path.');
    }
    allowed.set(url.host, url.origin);
  }
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/style.css', 'style.css', 'text/css; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ].map(async ([path, file, type]) => [path, { type, bytes: await readFile(new URL('./public/' + file, import.meta.url)) }])));
  const sessions = new Map();
  const password = hash(env.DASHBOARD_PASSWORD);
  const failedLogins = [];
  let lastSiseliCheck = 0;

  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const origin = allowed.get(req.headers.host?.toLowerCase());
    if (!origin) return reply(421, { error: 'Unexpected dashboard host.' });
    if (origin.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const path = (req.url || '/').split('?')[0];
    const method = req.method;
    const token = req.headers.cookie?.match(/(?:^|;\s*)solar_session=([0-9a-f]{64})(?:;|$)/)?.[1];
    const cookie = (value, maxAge) => 'solar_session=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age='
      + maxAge + (origin.startsWith('https:') ? '; Secure' : '');

    if (method === 'GET' && assets.has(path)) {
      const asset = assets.get(path);
      res.writeHead(200, { 'Content-Type': asset.type });
      res.end(asset.bytes);
      return;
    }
    if (!path.startsWith('/api/')) return reply(404, { error: 'Unknown page.' });
    if (method !== 'GET' && (req.headers.origin !== origin || req.headers['x-solar-request'] !== '1')) {
      return reply(403, { error: 'Open the dashboard directly to use its controls.' });
    }

    try {
      if (method === 'POST' && path === '/api/login') {
        const { password: entered } = await readJson(req);
        const now = Date.now();
        while (failedLogins.length && failedLogins[0] <= now - 60000) failedLogins.shift();
        if (failedLogins.length >= 10) return reply(429, { error: 'Too many attempts. Try again in a minute.' });
        if (typeof entered !== 'string' || !timingSafeEqual(password, hash(entered))) {
          failedLogins.push(now);
          return reply(401, { error: 'Incorrect password.' });
        }
        for (const [id, expiry] of sessions) if (expiry <= now) sessions.delete(id);
        if (sessions.size >= 50) sessions.delete(sessions.keys().next().value);
        if (token) sessions.delete(token);
        const next = randomBytes(32).toString('hex');
        sessions.set(next, now + SESSION_MS);
        res.setHeader('Set-Cookie', cookie(next, SESSION_MS / 1000));
        return reply(200, { signedIn: true });
      }
      if ((sessions.get(token) ?? 0) <= Date.now()) {
        sessions.delete(token);
        return reply(401, { error: 'Sign in to continue.' });
      }
      if (method === 'POST' && path === '/api/logout') {
        sessions.delete(token);
        res.setHeader('Set-Cookie', cookie('', 0));
        return reply(200, { signedIn: false });
      }
      if (method === 'GET' && path === '/api/bots') return reply(200, bots.list());
      if (method === 'POST' && path === '/api/bots') {
        const input = await readJson(req);
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const key = typeof input.key === 'string' ? input.key.trim() : '';
        if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)
            || !key || key.length > 2048 || /\s/.test(key)) {
          return reply(400, { error: 'Enter an agent name and a valid API key.' });
        }
        return reply(202, bots.startPairing(name, key));
      }
      if (method === 'POST' && path === '/api/siseli/check') {
        if (Date.now() - lastSiseliCheck < 5000) return reply(429, { error: 'Wait a few seconds before checking again.' });
        lastSiseliCheck = Date.now();
        const { timestamp, voltage, pvKw } = await latestReading();
        return reply(200, { timestamp, voltage, pvAvailable: pvKw !== null });
      }
      const botAction = path.match(/^\/api\/bots\/([a-f0-9-]{36}|env)(\/test)?$/);
      if (botAction && method === 'POST' && botAction[2]) {
        if (!bots.queueTest(botAction[1])) return reply(409, { error: 'This agent has a test queued or was removed.' });
        return reply(202, { queued: true });
      }
      if (botAction && method === 'PATCH' && !botAction[2]) {
        const { notificationMode } = await readJson(req);
        if (!['all', 'alerts', 'summary'].includes(notificationMode)) {
          return reply(400, { error: 'Choose grid and battery alerts, the midnight summary, or both.' });
        }
        if (!bots.setNotificationMode(botAction[1], notificationMode)) {
          return reply(404, { error: 'Agent was already removed.' });
        }
        return reply(200, { notificationMode });
      }

      if (botAction && method === 'DELETE' && !botAction[2]) {
        return bots.remove(botAction[1]) ? reply(200, { removed: true }) : reply(404, { error: 'Agent was already removed.' });
      }
      return reply(404, { error: 'Unknown action.' });
    } catch (error) {
      const message = error instanceof SyntaxError ? 'Invalid request.' : error.message;
      if (/^(This (agent key|dashboard)|Siseli |WhatsApp |Expected |Request is too large|Invalid request)/.test(message)) {
        return reply(400, { error: message });
      }
      console.error('Dashboard request failed.');
      return reply(500, { error: 'Could not complete the request.' });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 8000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  console.log('Setup dashboard: http://127.0.0.1:' + port);
  if (env.DASHBOARD_ORIGIN) console.log('Dashboard HTTPS origin: ' + env.DASHBOARD_ORIGIN);
  return { close: () => new Promise(resolve => server.close(resolve)) };
}
