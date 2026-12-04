export const GRID_ICON = { off: '🔴', on: '🟢' };

export const TEST_MESSAGE = '✅ *Solar Max test*\nWhatsApp alerts are connected for this chat.';

export function formatDuration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes === 0 && ms > 0) return '<1 min';
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (!hours) return minutes + ' min';
  return hours + ' h' + (remainder ? ' ' + remainder + ' min' : '');
}

export function formatGridAlert({ grid, voltage, timestamp, outageStartedAt, outageHasGap }, formatTime) {
  const title = grid === 'off' ? 'Grid went off' : 'Grid is back';
  const lines = [
    GRID_ICON[grid] + ' *' + title + '*',
    '',
    'Observed at ' + formatTime(timestamp),
    'AC input · ' + voltage + ' V',
  ];
  if (grid === 'on') {
    if (outageStartedAt != null) {
      const label = outageHasGap ? 'Time between off and on readings' : 'Observed outage';
      lines.push(label + ' · *' + formatDuration(timestamp - outageStartedAt) + '*');
      if (outageHasGap) lines.push('_Missing readings make the actual duration uncertain._');
    } else {
      lines.push('Outage duration unavailable · start was not observed');
    }
  }
  return lines.join('\n');
}

export function formatLowBatteryAlert({ batteryPct, timestamp, threshold }, formatTime) {
  return [
    '🪫 *Low battery during grid outage*',
    '',
    'Battery · *' + batteryPct + '%*',
    'Observed at ' + formatTime(timestamp),
    'Alert threshold · below ' + threshold + '%',
  ].join('\n');
}
