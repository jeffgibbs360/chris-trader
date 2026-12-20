// Chris — indicators: session VWAP and Bollinger Bands.
// Bars are {t, o, h, l, c, v} with t as an ISO timestamp.

export function sessionVwap(sessionBars) {
  let pv = 0;
  let vol = 0;
  const out = [];
  for (const b of sessionBars) {
    const typical = (b.h + b.l + b.c) / 3;
    const v = b.v > 0 ? b.v : 1; // IEX volume can be 0 on a bar; don't divide by zero
    pv += typical * v;
    vol += v;
    out.push(pv / vol);
  }
  return out;
}

export function bollinger(closes, period = 20, mult = 2) {
  const out = closes.map(() => null);
  for (let i = period - 1; i < closes.length; i++) {
    const win = closes.slice(i - period + 1, i + 1);
    const mid = win.reduce((a, b) => a + b, 0) / period;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - mid) ** 2, 0) / period);
    out[i] = { mid, upper: mid + mult * sd, lower: mid - mult * sd };
  }
  return out;
}
