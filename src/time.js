// New York market-time helpers (DST handled by Intl).

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const etCache = new Map(); // bar timestamps repeat across scans/backtests
export function et(date) {
  const key = typeof date === 'string' ? date : date.toISOString();
  let hit = etCache.get(key);
  if (!hit) {
    const d = typeof date === 'string' ? new Date(date) : date;
    const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
    hit = { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
    if (etCache.size > 200000) etCache.clear();
    etCache.set(key, hit);
  }
  return hit;
}

export const OPEN = 9 * 60 + 30;
export const CLOSE = 16 * 60;

export const isRegular = (t) => {
  const m = et(t).minutes;
  return m >= OPEN && m < CLOSE;
};

export const hhmm = (mins) => `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
