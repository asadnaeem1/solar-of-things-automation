import { GRID_ICON, formatDuration } from './notification-text.js';

export function localCalendar(timeZone) {
  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return { dayFor: timestamp => date.format(timestamp), timeFor: timestamp => clock.format(timestamp) };
}

export function previousDay(day) {
  return new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
}

function startOfLocalDay(day, dayFor) {
  // Find the date boundary using the time zone's calendar, including DST changes.
  const utc = Date.parse(day);
  let lower = utc - 86400000;
  let upper = utc + 86400000;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    if (dayFor(middle) < day) lower = middle;
    else upper = middle;
  }
  return upper;
}

export function observedDowntime(day, { readings, before, after }, dayFor, maxGapMs) {
  const start = startOfLocalDay(day, dayFor);
  const end = startOfLocalDay(new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10), dayFor);
  let offMs = 0;
  let coveredMs = 0;
  let outageCount = 0;
  let longestMs = 0;
  let currentOutageMs = 0;
  let countedOutage = false;
  let previous = before;
  for (const current of [...readings, after]) {
    if (!current) continue;
    if (previous && current.timestamp - previous.timestamp <= maxGapMs) {
      const overlap = Math.max(0, Math.min(end, current.timestamp) - Math.max(start, previous.timestamp));
      coveredMs += overlap;
      if (overlap && previous.voltage === 0) {
        offMs += overlap;
        currentOutageMs += overlap;
        longestMs = Math.max(longestMs, currentOutageMs);
        if (!countedOutage) outageCount++;
        countedOutage = true;
      }
    }

    if (current.voltage !== 0) {
      currentOutageMs = 0;
      countedOutage = false;
    } else if (!countedOutage && current.timestamp >= start && current.timestamp < end) {
      outageCount++;
      countedOutage = true;
    }
    previous = current;
  }
  return { offMs, coveredMs, outageCount, longestMs };
}

export function buildSummary(day, { readings, events }, stationKwh, timeFor, { offMs, coveredMs, outageCount, longestMs }) {
  const lines = ['☀️ *Daily solar summary*', day, '', '⚡ *Generation*'];
  const show = value => new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(value);
  let peak = null;
  let counter = null;
  let peakLoad = null;
  let minBattery = null;
  let maxBattery = null;
  let integrated = 0;
  let covered = 0;
  let previous = null;

  for (const reading of readings) {
    if (reading.pvKw !== null && (!peak || reading.pvKw > peak.pvKw)) peak = reading;
    if (reading.dailyPvKwh !== null) counter = reading;
    if (reading.loadKw !== null) peakLoad = Math.max(peakLoad ?? 0, reading.loadKw);
    if (reading.batteryPct !== null) {
      minBattery = Math.min(minBattery ?? 100, reading.batteryPct);
      maxBattery = Math.max(maxBattery ?? 0, reading.batteryPct);
    }
    if (previous?.pvKw != null && reading.pvKw !== null) {
      const gap = reading.timestamp - previous.timestamp;
      if (gap > 0 && gap <= 15 * 60000) {
        integrated += (previous.pvKw + reading.pvKw) / 2 * gap / 3600000;
        covered += gap;
      }
    }
    previous = reading;
  }

  if (stationKwh !== null) lines.push('Station generation · *' + show(stationKwh) + ' kWh* (Siseli)');
  else if (counter) lines.push('Inverter generation · *' + show(counter.dailyPvKwh) + ' kWh* (counter at ' + timeFor(counter.timestamp) + ')');
  else if (covered) lines.push('Estimated generation · *' + show(integrated) + ' kWh* over ' + show(covered / 3600000) + ' h of sampled intervals');
  else lines.push('Daily generation unavailable');

  if (peak) lines.push('Peak observed solar · *' + show(peak.pvKw) + ' kW* at ' + timeFor(peak.timestamp));
  if (peakLoad !== null || minBattery !== null) {
    lines.push('', '🔋 *Load and battery*');
    if (peakLoad !== null) lines.push('Peak observed load · ' + show(peakLoad) + ' kW');
    if (minBattery !== null) {
      const range = minBattery === maxBattery ? show(minBattery) : show(minBattery) + '–' + show(maxBattery);
      lines.push('Battery · ' + range + '%');
    }
  }

  lines.push('', '🔌 *Grid activity*');
  if (readings.length || outageCount) lines.push('Observed outages · *' + outageCount + '*');
  if (outageCount) {
    const longest = longestMs ? '*' + formatDuration(longestMs) + '*' : 'duration unavailable';
    lines.push('Longest observed outage · ' + longest);
  }

  if (coveredMs) {
    lines.push('Observed downtime · *' + formatDuration(offMs) + '* (' + formatDuration(coveredMs) + ' covered)');
  } else {
    lines.push('Observed downtime unavailable');
  }
  if (events.length) {
    lines.push(events.length + (events.length === 1 ? ' observed change' : ' observed changes'));
    for (const event of events.slice(0, 40)) {
      lines.push(GRID_ICON[event.grid] + ' ' + timeFor(event.timestamp) + ' · Grid ' + event.grid);
    }
    if (events.length > 40) lines.push('+' + (events.length - 40) + ' more recorded changes');
  } else lines.push(readings.length ? 'No grid changes observed.' : 'No inverter samples recorded.');

  if (readings.length) {
    const count = readings.length + (readings.length === 1 ? ' sample' : ' samples');
    const first = timeFor(readings[0].timestamp);
    const last = timeFor(readings.at(-1).timestamp);
    lines.push('', '_' + count + ' · ' + (first === last ? first : first + '–' + last) + ' (cloud sample times)_');
  }
  return lines.join('\n');
}
