
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MODE_COLUMN = "notificationMode TEXT NOT NULL DEFAULT 'all' CHECK(notificationMode IN ('all', 'alerts', 'summary'))";

export function openStore(path, { deviceId, timeZone, firstDay, maxGapMs = 900000, lowBatteryThreshold = 20 }) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, 'a', 0o600));
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  db.exec(
    'PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;' +
    'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS readings (' +
    '  timestamp INTEGER PRIMARY KEY, day TEXT NOT NULL, voltage REAL NOT NULL,' +
    '  pvKw REAL, dailyPvKwh REAL, loadKw REAL, batteryPct REAL' +
    '); CREATE INDEX IF NOT EXISTS readings_day ON readings(day, timestamp);' +
    'CREATE TABLE IF NOT EXISTS grid_events (' +
    '  timestamp INTEGER PRIMARY KEY, day TEXT NOT NULL, grid TEXT NOT NULL' +
    '); CREATE INDEX IF NOT EXISTS grid_events_day ON grid_events(day, timestamp);' +
    'CREATE TABLE IF NOT EXISTS summaries (day TEXT PRIMARY KEY, message TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS bots (' +
    '  id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, apiKey TEXT,' +
    '  keyHash TEXT UNIQUE, recipient TEXT, addedAt INTEGER NOT NULL, lastSent INTEGER, lastError TEXT, ' + MODE_COLUMN +
    ');' +
    'CREATE TABLE IF NOT EXISTS outbox (' +
    '  id INTEGER PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,' +
    '  kind TEXT NOT NULL, message TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0' +
    '); CREATE INDEX IF NOT EXISTS outbox_bot_order ON outbox(botId, id);',
  );

  const getSetting = key => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  const setSetting = (key, value) => db.prepare('INSERT OR IGNORE INTO settings VALUES (?, ?)').run(key, value);
  function atomic(write) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    atomic(() => {
      setSetting('deviceId', deviceId);
      setSetting('timeZone', timeZone);
      setSetting('firstDay', firstDay);
      if (!db.prepare('PRAGMA table_info(bots)').all().some(field => field.name === 'notificationMode')) {
        db.exec('ALTER TABLE bots ADD COLUMN ' + MODE_COLUMN);
      }
      if (getSetting('deviceId') !== deviceId || getSetting('timeZone') !== timeZone) {
        throw new Error('This SQLite file belongs to a different inverter or TIME_ZONE. Choose a separate DB_PATH.');
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function addBot(bot) {
    db.prepare('INSERT INTO bots (id, name, provider, apiKey, keyHash, recipient, addedAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(bot.id, bot.name, bot.provider, bot.apiKey ?? null, bot.keyHash ?? null, bot.recipient ?? null, Date.now());
  }

  function upsertEnvBot(bot) {
    db.prepare(
      'INSERT INTO bots (id, name, provider, apiKey, keyHash, recipient, addedAt) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, apiKey=excluded.apiKey, ' +
      'keyHash=excluded.keyHash, recipient=excluded.recipient, lastSent=NULL, lastError=NULL',
    ).run(bot.id, bot.name, bot.provider, bot.apiKey ?? null, bot.keyHash ?? null, bot.recipient ?? null, Date.now());
  }

  function enqueueAll(kind, message) {
    const mode = kind === 'summary' ? 'summary' : 'alerts';
    return db.prepare(
      "INSERT INTO outbox (botId, kind, message, due) SELECT id, ?, ?, ? FROM bots WHERE notificationMode IN ('all', ?)",
    ).run(kind, message, Date.now(), mode).changes;
  }

  function setNotificationMode(id, mode) {
    return atomic(() => {
      if (!db.prepare('UPDATE bots SET notificationMode=? WHERE id=?').run(mode, id).changes) return false;
      if (mode === 'summary') db.prepare("DELETE FROM outbox WHERE botId=? AND kind IN ('grid', 'battery')").run(id);
      if (mode === 'alerts') db.prepare("DELETE FROM outbox WHERE botId=? AND kind='summary'").run(id);
      return true;
    });
  }

  function recordReading(reading, day, alertFor, batteryAlertFor) {
    return atomic(() => {
      const previous = db.prepare('SELECT timestamp, voltage FROM readings ORDER BY timestamp DESC LIMIT 1').get()
        ?? JSON.parse(getSetting('legacyReading') || 'null');
      if (previous && reading.timestamp <= previous.timestamp) return false;
      db.prepare('INSERT INTO readings (timestamp, day, voltage, pvKw, dailyPvKwh, loadKw, batteryPct) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(reading.timestamp, day, reading.voltage, reading.pvKw ?? null, reading.dailyPvKwh ?? null,
          reading.loadKw ?? null, reading.batteryPct ?? null);
      if (previous && (previous.voltage === 0) !== (reading.voltage === 0)) {
        const grid = reading.voltage === 0 ? 'off' : 'on';
        let outageStartedAt;
        let outageHasGap = false;
        if (grid === 'on') {
          const lastEvent = db.prepare('SELECT timestamp, grid FROM grid_events ORDER BY timestamp DESC LIMIT 1').get();
          if (lastEvent?.grid === 'off') {
            outageStartedAt = lastEvent.timestamp;
            outageHasGap = Boolean(db.prepare(
              'SELECT 1 FROM (SELECT timestamp - LAG(timestamp) OVER (ORDER BY timestamp) AS gap ' +
              'FROM readings WHERE timestamp >= ?) WHERE gap > ? LIMIT 1',
            ).get(outageStartedAt, maxGapMs));
          }
        }
        db.prepare('INSERT INTO grid_events VALUES (?, ?, ?)').run(reading.timestamp, day, grid);
        enqueueAll('grid', alertFor({ ...reading, grid, outageStartedAt, outageHasGap }));
      }
      if (reading.voltage !== 0) {
        if (previous?.voltage === 0) db.prepare("DELETE FROM settings WHERE key='lowBatteryNotified'").run();
      } else if (batteryAlertFor && Number.isFinite(reading.batteryPct)
                 && reading.batteryPct < lowBatteryThreshold && !getSetting('lowBatteryNotified')) {
        const message = batteryAlertFor({ ...reading, threshold: lowBatteryThreshold });
        if (enqueueAll('battery', message)) setSetting('lowBatteryNotified', '1');
      }
      return true;
    });
  }

  function importLegacyGrid(snapshot, alertFor) {
    atomic(() => {
      if (getSetting('legacyGrid')) return;
      if (snapshot) {
        if (snapshot.deviceId !== deviceId || !['on', 'off'].includes(snapshot.grid)
            || !Number.isSafeInteger(snapshot.timestamp) || !Array.isArray(snapshot.pending)) {
          throw new Error('The old grid state is invalid or belongs to another inverter.');
        }
        setSetting('legacyReading', JSON.stringify({ timestamp: snapshot.timestamp, voltage: snapshot.grid === 'off' ? 0 : 1 }));
        for (const item of snapshot.pending) enqueueAll('grid', alertFor(item));
      }
      setSetting('legacyGrid', '1');
    });
  }

  return {
    getSetting, setSetting, atomic, addBot, upsertEnvBot, recordReading, importLegacyGrid, setNotificationMode,
    close: () => db.close(),
    getBot: id => db.prepare('SELECT * FROM bots WHERE id = ?').get(id),
    hasKey: hash => Boolean(db.prepare('SELECT 1 FROM bots WHERE keyHash = ?').get(hash)),
    botCount: () => db.prepare('SELECT count(*) AS count FROM bots').get().count,
    removeBot: id => db.prepare('DELETE FROM bots WHERE id = ?').run(id).changes > 0,
    listBots: () => db.prepare(
      "SELECT id, name, provider, addedAt, lastSent, lastError, notificationMode, EXISTS(SELECT 1 FROM outbox o WHERE o.botId=b.id AND o.kind='test') AS testPending " +
      'FROM bots b ORDER BY addedAt, name',
    ).all(),
    queueTest(id, message) {
      return db.prepare(
        "INSERT INTO outbox (botId, kind, message, due) SELECT id, 'test', ?, ? FROM bots b " +
        "WHERE id=? AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.botId=b.id AND o.kind='test')",
      ).run(message, Date.now(), id).changes > 0;
    },
    queueSummary(day, message) {
      return atomic(() => {
        if (!db.prepare('INSERT OR IGNORE INTO summaries VALUES (?, ?)').run(day, message).changes) return false;
        enqueueAll('summary', message);
        return true;
      });
    },
    daysToSummarize(yesterday) {
      return db.prepare(
        'SELECT day FROM (SELECT DISTINCT day FROM readings WHERE day >= ? AND day <= ? UNION SELECT ?) ' +
        'WHERE day >= ? AND day NOT IN (SELECT day FROM summaries) ORDER BY day LIMIT 1',
      ).get(getSetting('firstDay'), yesterday, yesterday, getSetting('firstDay'))?.day;
    },
    readDay(day) {
      return {
        readings: db.prepare('SELECT * FROM readings WHERE day=? ORDER BY timestamp').all(day),
        events: db.prepare('SELECT timestamp, grid FROM grid_events WHERE day=? ORDER BY timestamp').all(day),
        before: db.prepare('SELECT timestamp, voltage FROM readings WHERE day<? ORDER BY day DESC, timestamp DESC LIMIT 1').get(day),
        after: db.prepare('SELECT timestamp, voltage FROM readings WHERE day>? ORDER BY day, timestamp LIMIT 1').get(day),
      };
    },
    dueJobs(now) {
      return db.prepare(
        'SELECT o.* FROM outbox o WHERE o.due <= ? ' +
        "AND (o.kind = 'test' OR NOT EXISTS (SELECT 1 FROM outbox earlier WHERE earlier.botId=o.botId AND earlier.id<o.id AND earlier.kind <> 'test')) " +
        "ORDER BY CASE WHEN o.kind='test' THEN 0 ELSE 1 END, o.id",
      ).all(now);
    },
    finishJob(job, error, retryAt) {
      atomic(() => {
        const update = error && job.kind !== 'test'
          ? db.prepare('UPDATE outbox SET due=?, attempts=attempts+1 WHERE id=?').run(retryAt, job.id)
          : db.prepare('DELETE FROM outbox WHERE id=?').run(job.id);
        if (!update.changes) return;
        if (error) db.prepare('UPDATE bots SET lastError=? WHERE id=?').run(error, job.botId);
        else db.prepare('UPDATE bots SET lastSent=?, lastError=NULL WHERE id=?').run(Date.now(), job.botId);
      });
    },
  };
}
