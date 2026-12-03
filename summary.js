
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

export function buildSummary(day, { readings, events }, stationKwh, timeFor) {
  const lines = ['Solar summary · ' + day];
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

  if (stationKwh !== null) lines.push('Station generation: ' + show(stationKwh) + ' kWh (Siseli)');
  else if (counter) lines.push('Inverter generation: ' + show(counter.dailyPvKwh) + ' kWh (counter at ' + timeFor(counter.timestamp) + ')');
  else if (covered) lines.push('Estimated generation: ' + show(integrated) + ' kWh over ' + show(covered / 3600000) + ' h of sampled intervals');
  else lines.push('Daily generation: unavailable');

  if (peak) lines.push('Peak observed solar: ' + show(peak.pvKw) + ' kW at ' + timeFor(peak.timestamp));
  if (peakLoad !== null) lines.push('Peak observed load: ' + show(peakLoad) + ' kW');
  if (minBattery !== null) lines.push('Battery: ' + show(minBattery) + '–' + show(maxBattery) + '%');
  lines.push('');
  if (events.length) {
    lines.push('Observed grid changes (' + events.length + '):');
    for (const event of events.slice(0, 40)) lines.push(timeFor(event.timestamp) + '  Grid ' + event.grid);
    if (events.length > 40) lines.push('+' + (events.length - 40) + ' more recorded changes');
  } else lines.push(readings.length ? 'No grid changes observed.' : 'No inverter samples recorded.');
  if (readings.length) {
    lines.push('');
    lines.push(readings.length + ' samples · ' + timeFor(readings[0].timestamp) + '–' + timeFor(readings.at(-1).timestamp));
    lines.push('Times reflect cloud samples.');
  }
  return lines.join('\n');
}
