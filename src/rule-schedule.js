// Wall-clock schedules in an IANA time zone. Aigile, not the chat service, owns
// the time of record: a slot is the UTC instant of one local occurrence.
const formats = new Map();

export function validTimeZone(zone) {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch { return false; }
}

function parts(at, zone) {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formats.set(zone, format);
  }
  const out = {};
  for (const p of format.formatToParts(at)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

const offset = (at, zone) => {
  const p = parts(at, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
};

// Near a daylight saving change the offset is re-read once at the first guess,
// so a skipped local time lands within an hour of it.
function instant(year, month, day, hour, minute, zone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const guess = wall - offset(wall, zone);
  return wall - offset(guess, zone);
}

export function localTime(at, zone) {
  const p = parts(at, zone), pad = n => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

// Occurrences of { days: ISO weekdays 1-7, time: 'HH:MM' } around a moment.
function occurrence(schedule, zone, at, shift) {
  const p = parts(at, zone);
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day + shift));
  const weekday = date.getUTCDay() || 7;
  if (!schedule.days.includes(weekday)) return null;
  const [hour, minute] = schedule.time.split(':').map(Number);
  return instant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, zone);
}

export function latestSlot(schedule, zone, now) {
  for (let shift = 0; shift >= -8; --shift) {
    const slot = occurrence(schedule, zone, now, shift);
    if (slot !== null && slot <= now) return slot;
  }
  return null;
}

export function nextSlots(schedule, zone, after, count = 3) {
  const out = [];
  for (let shift = -1; shift <= 15 && out.length < count; ++shift) {
    const slot = occurrence(schedule, zone, after, shift);
    if (slot !== null && slot > after && !out.includes(slot)) out.push(slot);
  }
  return out;
}
