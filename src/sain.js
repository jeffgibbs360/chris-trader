// Chris — research: Chris Sain's publicly taught day-trading setups, turned into
// fixed rules on 5-minute candles. Tested on shares, long and short, flat by the
// close. Backtest only; never places orders.
//  1 two-bar rule: two closes through the 200 EMA set the new direction
//  2 13/48 EMA cross, then enter the first pullback that holds the 13 EMA
//  3 "boom boom candle": a big candle is followed by more of the same
//  4 bull/bear flag: big push, small pause, breakout; target = size of the push

import { fetchBars, toDays, score, CHECK_FROM } from './lab.js';
import { stats } from './deepdive.js';

const ema = (c, n) => { const k = 2 / (n + 1); let e = c[0]; return c.map((x) => (e += k * (x - e))); };

export function prep(days) {
  const bars = []; days.forEach((d, di) => d.bars.forEach((b, k) => bars.push({ ...b, k, di, date: d.date, full: d.full, vwap: d.vwap[k] })));
  const c = bars.map((b) => b.c);
  const e13 = ema(c, 13); const e48 = ema(c, 48); const e200 = ema(c, 200);
  let body = 0; bars.forEach((b, i) => { b.e13 = e13[i]; b.e48 = e48[i]; b.e200 = e200[i]; b.avgBody = body; body += (Math.abs(b.c - b.o) - body) / 20; });
  return bars;
}

// Each setup returns +1 / -1 / 0 (or {dir, stop, target}) from candles up to i.
export const SETUPS = {
  'Two-bar rule (200 EMA)': (b, i) => { const s = (j) => Math.sign(b[j].c - b[j].e200); return s(i) === s(i - 1) && s(i - 2) === -s(i) ? s(i) : 0; },
  '13/48 cross + pullback to 13': (b, i) => pull(b, i, false),
  '13/48 pullback, all lines agree': (b, i) => pull(b, i, true),
  'Boom candle': (b, i) => (i > 40 && Math.abs(b[i].c - b[i].o) > 2.5 * b[i].avgBody ? Math.sign(b[i].c - b[i].o) : 0),
  'Bull/bear flag': (b, i) => {
    for (let n = 2; n <= 6; n++) {
      const p = b[i - n - 1]; if (!p || p.di !== b[i].di) return 0;
      const body = p.c - p.o; const dir = Math.sign(body); const pole = p.h - p.l;
      if (Math.abs(body) <= 2.5 * p.avgBody) continue;
      const flag = b.slice(i - n, i); const top = dir > 0 ? p.h : p.l;
      const lo = Math.min(...flag.map((x) => x.l)); const hi = Math.max(...flag.map((x) => x.h));
      const held = dir > 0 ? lo >= p.h - pole / 2 && flag.every((x) => x.c <= top) : hi <= p.l + pole / 2 && flag.every((x) => x.c >= top);
      if (held && (b[i].c - top) * dir > 0) return { dir, stop: dir > 0 ? lo : hi, target: b[i].c + dir * pole };
    }
    return 0;
  },
};
function pull(b, i, strict) {
  const dir = Math.sign(b[i].e13 - b[i].e48);
  const touch = (x) => (dir > 0 ? x.l <= x.e13 && x.c > x.e13 : x.h >= x.e13 && x.c < x.e13);
  if (!dir || !touch(b[i])) return 0;
  if (strict && !((b[i].e48 - b[i].e200) * dir > 0 && (b[i].c - b[i].vwap) * dir > 0)) return 0;
  for (let j = i - 1; j > i - 78 && j > 0; j--) {
    if (Math.sign(b[j].e13 - b[j].e48) !== dir) return 1 * dir; // reached the cross: this is the first pullback
    if (touch(b[j])) return 0;
  }
  return 0;
}

export function trade(b, setup, { cost = 0.0001, from = 3, to = 69, hold = null } = {}) {
  const ret = {}; const trades = []; let pos = null;
  for (let i = 250; i < b.length; i++) {
    const x = b[i]; ret[x.date] ??= 0;
    const shut = (px) => { const g = pos.dir * (px / pos.px - 1); ret[x.date] += g - 2 * cost; trades.push({ date: x.date, g, r: g - 2 * cost, dir: pos.dir }); pos = null; };
    if (pos?.exitNext) shut(x.o);
    if (pos) {
      const d = pos.dir; pos.n++;
      if (pos.stop != null && (d > 0 ? x.l <= pos.stop : x.h >= pos.stop)) shut(d > 0 ? Math.min(pos.stop, x.o) : Math.max(pos.stop, x.o));
      else if (pos.target != null && (d > 0 ? x.h >= pos.target : x.l <= pos.target)) shut(pos.target);
      else if (x.k === 77) shut(x.c);
      else if (hold ? pos.n >= hold : pos.stop == null && (x.c - x.e13) * d < 0 && (b[i - 1].c - b[i - 1].e13) * d < 0 && pos.n >= 2) pos.exitNext = true;
    }
    if (!pos && x.full && x.k >= from && x.k <= to && b[i + 1]?.di === x.di) {
      const s = setup(b, i); const o = typeof s === 'object' ? s : s ? { dir: s } : null;
      if (o) { pos = { ...o, px: b[i + 1].o, n: 0 }; if (o.stop != null && (pos.px - o.stop) * o.dir <= 0) pos = null; }
    }
  }
  return { ret, trades };
}

if (process.argv[1]?.endsWith('sain.js')) {
  const { ALPACA_KEY_ID: keyId, ALPACA_SECRET_KEY: secret } = process.env;
  const end = new Date(Date.now() - 24 * 3600000).toISOString(); const start = '2016-01-01T00:00:00Z';
  (async () => {
    const out = [`SAIN SETUPS  2017 to now, 5-minute candles, from 9:45. Check period from ${CHECK_FROM}. bp = hundredths of 1%.`];
    const get = async (s, timeframe, adjustment) => (await fetchBars({ keyId, secret, symbols: [s], timeframe, start, end, adjustment }))[s];
    const dret = (l) => Object.fromEntries(l.slice(1).map((x, i) => [x.t.slice(0, 10), x.c / l[i].c - 1]));
    const spy = dret(await get('SPY', '1Day', 'all')); const bil = dret(await get('BIL', '1Day', 'all'));
    const D = Object.keys(spy).filter((d) => d >= '2017-01-03').sort(); const all = {};
    for (const s of ['SPY', 'QQQ', 'MSFT', 'TSLA']) {
      const b = prep(toDays(await get(s, '5Min', 'split'))); out.push('', s);
      for (const [n, f] of Object.entries(SETUPS)) for (const [tag, o] of n === 'Boom candle' ? [[' next 5 min', { hold: 1 }], [' ride the 13 EMA', {}]] : [['', {}]]) {
        const { ret, trades } = trade(b, f, o); const t = trades.filter((x) => x.date >= D[0]); (all[n + tag] ??= []).push(...t);
        const g = stats(t.map((x) => x.g * 1e4)); const c = stats(t.filter((x) => x.date >= CHECK_FROM).map((x) => x.g * 1e4)); const z = score(ret, D, spy, bil);
        out.push(`${(n + tag).padEnd(36)} ${String(t.length).padStart(5)} trades  win ${(100 * t.filter((x) => x.r > 0).length / t.length).toFixed(0)}%  before costs ${g.mean.toFixed(2)} bp (t ${g.t.toFixed(1)}), check ${c.mean.toFixed(2)} (t ${c.t.toFixed(1)})  after costs ${(100 * z.cagr).toFixed(1)}%/yr, worst drop ${(100 * z.dd).toFixed(0)}%`);
      }
    }
    out.push('', 'ALL FOUR TICKERS');
    for (const [n, t] of Object.entries(all)) { const g = stats(t.map((x) => x.g * 1e4)); out.push(`${n.padEnd(36)} ${t.length} trades  before costs ${g.mean.toFixed(2)} bp (t ${g.t.toFixed(1)})  after costs ${(g.mean - 2).toFixed(2)} bp`); }
    console.log(`\n${out.join('\n')}\nEND`);
  })().catch((e) => { console.error(e); process.exit(1); });
}
