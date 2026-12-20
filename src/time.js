// New York market-time helpers (DST handled by Intl).

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function et(date) {
  const d = typeof date === 'string' ? new Date(date) : date;
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

export const OPEN = 9 * 60 + 30;
export const CLOSE = 16 * 60;

export const isRegular = (t) => {
  const m = et(t).minutes;
  return m >= OPEN && m < CLOSE;
};

export const hhmm = (mins) => `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
