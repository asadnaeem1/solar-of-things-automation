import { createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

const BASE = 'https://solar.siseli.com/apis';
const APP_ID = 'rBrTRfAPXz';
const PORTAL_SECRET_ENCRYPTED = 'I4D0KRr2339z3pQ/at91V9BpFAOe54DaTafwSm6suIQ=';
const hash = (algorithm, value) => createHash(algorithm).update(value).digest('hex');

function sign(body) {
  // Match the public portal application signature used with normal account login.
  const digest = hash('md5', APP_ID);
  const decipher = createDecipheriv('aes-128-cbc', digest.slice(0, 16), digest.slice(16));
  decipher.setAutoPadding(false);
  const secret = Buffer.concat([
    decipher.update(PORTAL_SECRET_ENCRYPTED, 'base64'),
    decipher.final(),
  ]).toString().replace(/\0+$/, '');
  const headers = {
    'IOT-Open-AppID': APP_ID,
    'IOT-Open-Body-Hash': hash('sha256', body),
    'IOT-Open-Nonce': randomBytes(16).toString('hex'),
  };
  const canonical = Object.keys(headers).sort().map(key => `${key}=${headers[key]}`).join('&');
  const mac = createHmac('sha256', secret).update(Buffer.from(canonical).toString('base64')).digest();
  return { ...headers, 'IOT-Open-Sign': hash('md5', mac) };
}

class ExpiredSession extends Error {}

export function createSiseliClient({ account, password, deviceId, timeZone, maxAgeMs, request = fetch }) {
  let session;
  let renewal;

  async function call(path, { body, token, signed = !token } = {}) {
    const headers = { 'Accept-Language': 'en', 'IOT-Time-Zone': timeZone };
    if (token) headers['IOT-Token'] = token;
    if (body) headers['Content-Type'] = 'application/json';
    if (body && signed) Object.assign(headers, sign(body));

    let response;
    try {
      response = await request(BASE + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw new Error('Siseli request failed or timed out');
    }
    if (response.status === 401 || response.status === 403) {
      throw new ExpiredSession('Siseli rejected authentication');
    }
    if (!response.ok) throw new Error(`Siseli returned HTTP ${response.status}`);
    const payload = await response.json().catch(() => null);
    if (payload?.code === 9) throw new ExpiredSession('Siseli session expired');
    if (payload?.code === 71000) throw new Error('Siseli reports the inverter offline');
    if (payload?.code !== 0) {
      const code = Number.isInteger(payload?.code) ? payload.code : 'invalid response';
      throw new Error(`Siseli request unsuccessful (${code})`);
    }
    return payload.data;
  }

  async function getSession() {
    if (session?.expiresAt > Date.now() + 60000) return session.accessToken;
    return renewal ??= renewSession().finally(() => { renewal = null; });
  }

  async function renewSession() {
    let data;
    const previous = session;
    if (previous?.refreshToken) {
      try {
        data = await call('/login/refresh/access/token', {
          token: previous.accessToken,
          signed: true,
          body: JSON.stringify({ accessToken: previous.accessToken, refreshToken: previous.refreshToken }),
        });
      } catch (error) {
        if (!(error instanceof ExpiredSession)) throw error;
      }
    }
    const refreshToken = data && previous?.refreshToken;
    data ??= await call('/login/account', {
      body: JSON.stringify({ account, password: hash('md5', password) }),
    });
    const expiresAt = Date.parse(data?.accessTokenWillExpiredAt);
    if (typeof data?.accessToken !== 'string' || !data.accessToken || !Number.isFinite(expiresAt)) {
      throw new Error('Siseli returned an invalid session');
    }
    session = { accessToken: data.accessToken, refreshToken: data.refreshToken || refreshToken, expiresAt };
    return session.accessToken;
  }

  async function authenticated(path, payload) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const token = await getSession();
    try {
      return await call(path, { token, body });
    } catch (error) {
      if (!(error instanceof ExpiredSession)) throw error;
      if (session?.accessToken === token) session.expiresAt = 0;
      return call(path, { token: await getSession(), body });
    }
  }

  function number(field, units, max = Infinity) {
    if (field?.isHidden || !Object.hasOwn(units, field?.unit)
        || !Number.isFinite(field.value) || field.value < 0) return null;
    const value = field.value * units[field.unit];
    return value <= max ? value : null;
  }

  async function latestReading() {
    const path = '/deviceState/simple/state/latest/v1?' + new URLSearchParams({ deviceId });
    const data = await authenticated(path);

    const field = data?.fields?.acInputVoltage;
    const voltage = field?.value;
    const time = data?.time;
    const timestamp = typeof time === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(time)
      ? Date.parse(time)
      : NaN;
    const age = Date.now() - timestamp;
    if (field?.isHidden || field?.unit !== 'V' || !Number.isFinite(voltage) || voltage < 0) {
      throw new Error('Siseli returned no valid AC input voltage');
    }
    if (!Number.isFinite(timestamp) || age > maxAgeMs || age < -120000) {
      throw new Error('Siseli reading is stale or has an invalid timestamp');
    }
    const fields = data.fields;
    const kilowatts = { W: 0.001, kW: 1 };
    return {
      voltage, timestamp,
      pvKw: number(fields.generationPower, kilowatts) ?? number(fields.pvInputPower, kilowatts),
      dailyPvKwh: number(fields.pvGeneratedEnergyOfDay, { Wh: 0.001, kWh: 1 }),
      loadKw: number(fields.load_power, kilowatts) ?? number(fields.acOutputActivePower, kilowatts),
      batteryPct: number(fields.batteryCapacity, { '%': 1 }, 100) ?? number(fields.batterySOC, { '%': 1 }, 100),
    };
  }

  async function* list(path, parameters = {}) {
    const count = 50;
    for (let page = 1; page <= 20; page++) {
      const data = await authenticated(path, { ...parameters, page, count });
      const items = data?.list;
      if (!Array.isArray(items)) return;
      yield* items;
      if (items.length < count || page * count >= Number(data.total)) return;
    }
  }

  let stationId;
  async function stationGeneration(day) {
    if (!stationId) {
      for await (const station of list('/station/list')) {
        if (station?.id == null) continue;
        for await (const device of list('/device/list', { stationId: String(station.id) })) {
          if (String(device?.id) === deviceId) {
            stationId = String(station.id);
            break;
          }
        }
        if (stationId) break;
      }
    }
    if (!stationId) return null;

    const query = new URLSearchParams({ stationId, summaryCategoryKey: 'pvInverterElectricityQuantityClass' });
    const data = await authenticated('/stationOverView/stateAttributeSummary/category/monthly?' + query, { time: day.slice(0, 7) });
    const field = data?.properties?.find(item => item?.property?.key === 'pvGeneratedEnergy');
    const point = field?.timePoints?.find(item => item?.time === day && item.isRealValue === true);
    return number({ unit: field?.property?.unit, value: point?.value }, { Wh: 0.001, kWh: 1 });
  }

  return { latestReading, stationGeneration };
}
