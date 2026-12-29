// Chris — strategy lab. Tests published strategies against simply holding SPY.
// Research only: reads historical prices, never places orders, never touches
// live rules. Rules are fixed in advance from the published versions; the check
// period starts after the main papers' samples end.

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { et } from './time.js';

export const CHECK_FROM = '2024-05-01';
const DATA = 'https://data.alpaca.markets';
const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const sd = (a) => { const m = mean(a); return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / Math.max(1, a.length - 1)); };

// ---------- data ----------
export async function fetchBars({ keyId, secret, symbols, timeframe, start, end, adjustment }) {
  const out = Object.fromEntries(symbols.map((s) => [s, []]));
  let token = null;
  do {
    const q = new URLSearchParams({ symbols: symbols.join(','), timeframe, start, end, limit: '10000', feed: 'sip', adjustment, sort: 'asc' });
    if (token) q.set('page_token', token);
    let r;
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(`${DATA}/v2/stocks/bars?${q}`, { headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret }, signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
        r = await res.json(); break;
      } catch (e) { if (i >= 6 || /^4(0|22)/.test(e.message)) throw e; await new Promise((x) => setTimeout(x, 4000 * (i + 1))); }
    }
    for (const [s, l] of Object.entries(r.bars || {})) for (const b of l) out[s].push(b);
    token = r.next_page_token;
  } while (token);
  return out;
}

// 5-minute bars -> one record per full regular session, gaps carried forward.
export function toDays(bars) {
  const days = []; let cur = null;
  for (const b of bars) {
    const e = et(b.t);
    if (e.minutes < 570 || e.minutes >= 960) continue;
    if (!cur || cur.date !== e.date) { cur = { date: e.date, slots: Array(78).fill(null), n: 0 }; days.push(cur); }
    cur.slots[(e.minutes - 570) / 5] = b; cur.n++;
  }
  for (const d of days) {
    d.full = d.n >= 70 && !!d.slots[0] && !!d.slots[77];
    let last = d.slots.find(Boolean).o; let pv = 0; let v = 0;
    d.vwap = [];
    d.bars = d.slots.map((b) => {
      const x = b ? { o: b.o, h: b.h, l: b.l, c: b.c, v: b.v } : { o: last, h: last, l: last, c: last, v: 0 };
      last = x.c; pv += ((x.h + x.l + x.c) / 3) * x.v; v += x.v; d.vwap.push(v ? pv / v : x.c);
      return x;
    });
    d.open = d.bars[0].o; d.close = d.slots.filter(Boolean).at(-1).c;
  }
  return days;
}

// ---------- intraday strategies: return {date: dailyReturn}, plus trade list ----------
const book = () => ({ ret: {}, trades: [] });

// Zarattini, Aziz & Barbon (2024): trade moves outside the "noise area".
export function noiseMomentum(days, { cost, side = 'both', volTarget = null, maxLev = 1, len = 14, step = 6, first = 6, useVwap = true, longPx = null, shortPx = null }) {
  const out = book();
  for (let i = 0; i < days.length; i++) {
    const d = days[i]; out.ret[d.date] = 0;
    if (i < len + 1 || !d.full) continue;
    const past = days.slice(i - len, i); const prev = days[i - 1].close;
    const dayRets = past.map((p, k) => p.close / days[i - len + k - 1].close - 1);
    const lev = volTarget ? Math.min(maxLev, volTarget / sd(dayRets)) : 1;
    let pos = 0; let entry = 0; let r = 0;
    // Optionally trade other funds on the same signal (e.g. TQQQ when long, SQQQ when short).
    const L = longPx ? longPx.get(d.date) : d; const Sh = shortPx ? shortPx.get(d.date) : d;
    if (!L || !Sh) continue;
    const inv = shortPx ? 1 : -1; // an inverse fund is bought, not shorted
    const at = (k, end) => { const x = pos === -1 ? Sh : L; return end ? x.bars[77].c : x.bars[k].o; };
    const close = (px) => { const g = (pos === -1 ? inv : 1) * (px / entry - 1) - 2 * cost; r += g * lev; out.trades.push({ date: d.date, r: g }); pos = 0; };
    for (let k = first; k <= 72; k += step) { // decide at 10:00, 10:30 ... 15:30 on finished candles
      const c = d.bars[k - 1].c; const vw = useVwap ? d.vwap[k - 1] : c;
      const sig = mean(past.map((p) => Math.abs(p.bars[k - 1].c / p.open - 1)));
      const ub = Math.max(d.open, prev) * (1 + sig); const lb = Math.min(d.open, prev) * (1 - sig);
      if (pos === 1 && c < Math.max(ub, vw)) close(at(k));
      else if (pos === -1 && c > Math.min(lb, vw)) close(at(k));
      if (!pos) {
        if (c > ub && c >= vw && side !== 'short') { pos = 1; entry = at(k); }
        else if (c < lb && c <= vw && side !== 'long') { pos = -1; entry = at(k); }
      }
    }
    if (pos) close(at(77, true));
    out.ret[d.date] = r;
  }
  return out;
}

// Zarattini & Aziz (2023): follow the first 5-minute candle, stop at its other end.
export function openingRange(days, { cost, maxLev = 1, risk = 0.01, targetR = 10 }) {
  const out = book();
  for (const d of days) {
    out.ret[d.date] = 0;
    if (!d.full) continue;
    const f = d.bars[0]; const dir = Math.sign(f.c - f.o);
    const entry = d.bars[1].o; const stop = dir > 0 ? f.l : f.h; const R = (entry - stop) * dir;
    if (!dir || !(R > 0)) continue;
    const target = entry + dir * targetR * R; let px = d.bars[77].c;
    for (let k = 1; k < 78; k++) {
      const b = d.bars[k];
      if (dir > 0 ? b.l <= stop : b.h >= stop) { px = dir > 0 ? Math.min(stop, b.o) : Math.max(stop, b.o); break; }
      if (dir > 0 ? b.h >= target : b.l <= target) { px = target; break; }
    }
    const g = dir * (px / entry - 1) - 2 * cost;
    out.trades.push({ date: d.date, r: g });
    out.ret[d.date] = g * Math.min(maxLev, risk / (R / entry));
  }
  return out;
}

// Gao, Han, Li & Zhou (2018): first half hour (from prior close) predicts the last.
export function lastHalfHour(days, { cost }) {
  const out = book();
  for (let i = 0; i < days.length; i++) {
    const d = days[i]; out.ret[d.date] = 0;
    if (!i || !d.full) continue;
    const dir = Math.sign(d.bars[5].c / days[i - 1].close - 1);
    if (!dir) continue;
    const g = dir * (d.bars[77].c / d.bars[72].o - 1) - 2 * cost;
    out.trades.push({ date: d.date, r: g }); out.ret[d.date] = g;
  }
  return out;
}

// ---------- daily strategies ----------
// weightsAt(i) sees closes up to day i only; orders fill at the NEXT day's open.
export function daily(px, dates, weightsAt, { cost, borrow = 0.01 }) {
  const out = book(); let w = {}; let open = null; let held = 0;
  const syms = Object.keys(px);
  for (let i = 1; i < dates.length; i++) {
    const nw = weightsAt(i - 1); let night = 0; let session = 0; let turn = 0;
    const bil = px.BIL.c[i] / px.BIL.c[i - 1] - 1;
    for (const s of syms) {
      const a = w[s] || 0; const b = nw[s] || 0; if (!a && !b) continue;
      night += a * (px[s].o[i] / px[s].c[i - 1] - 1); session += b * (px[s].c[i] / px[s].o[i] - 1);
      turn += Math.abs(b - a);
    }
    const cash = 1 - sum(Object.values(nw));
    session += cash > 0 ? cash * bil : cash * (bil + borrow / 252);
    const r = (1 + night) * (1 + session) - 1 - turn * cost;
    out.ret[dates[i]] = r;
    const was = Object.keys(w).filter((s) => w[s]).join(); const is = Object.keys(nw).filter((s) => nw[s]).join();
    if (open && was !== is) { out.trades.push({ date: dates[i], r: open.v - 1 }); open = null; }
    if (is && is !== 'BIL') { open ??= { v: 1 }; open.v *= 1 + r; held++; }
    w = nw;
  }
  out.exposure = held / dates.length;
  return out;
}

const sma = (c, i, n) => (i < n - 1 ? null : mean(c.slice(i - n + 1, i + 1)));
export function rsi(c, n) {
  const out = [null]; let u = 0; let d = 0;
  for (let i = 1; i < c.length; i++) {
    const x = c[i] - c[i - 1]; u = (u * (n - 1) + Math.max(x, 0)) / n; d = (d * (n - 1) + Math.max(-x, 0)) / n;
    out.push(u + d ? (100 * u) / (u + d) : 50);
  }
  return out;
}
const trend = (px, sig, hold) => (i) => { const m = sma(px[sig].c, i, 200); return m != null && px[sig].c[i] > m ? hold : {}; };
function rsi2(px, s) {
  const r = rsi(px[s].c, 2); let on = false; const w = [];
  px[s].c.forEach((c, i) => {
    const m = sma(px[s].c, i, 200);
    if (on) { if (c > sma(px[s].c, i, 5)) on = false; } else if (m != null && c > m && r[i] < 10) on = true;
    w.push(on ? { [s]: 1 } : {});
  });
  return (i) => w[i];
}
const volManaged = (px, s, target, cap) => (i) => {
  const m = sma(px[s].c, i, 200); if (m == null || px[s].c[i] <= m) return {};
  const v = sd(Array.from({ length: 20 }, (_, k) => px[s].c[i - k] / px[s].c[i - k - 1] - 1)) * Math.sqrt(252);
  return { [s]: Math.round(Math.min(cap, target / v) * 10) / 10 };
};
function rotate(px, dates, list, n) {
  let w = {}; const all = dates.map((d, i) => {
    const monthEnd = i + 1 < dates.length && dates[i + 1].slice(0, 7) !== d.slice(0, 7);
    if (monthEnd && i >= 252) {
      const m = (s) => px[s].c[i] / px[s].c[i - 252] - 1;
      const top = list.map((s) => [s, m(s)]).sort((a, b) => b[1] - a[1]).slice(0, n).filter((x) => x[1] > m('BIL'));
      w = Object.fromEntries(top.map(([s]) => [s, 1 / n]));
    }
    return w;
  });
  return (i) => all[i];
}

// ---------- scoring ----------
export function score(ret, dates, spy, bil) {
  const x = dates.map((d) => ret[d] ?? 0);
  const yrs = dates.length / 252; let eq = 1; let peak = 1; let dd = 0;
  for (const r of x) { eq *= 1 + r; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  const ex = x.map((r, i) => r - (bil[dates[i]] ?? 0)); const m = dates.map((d) => (spy[d] ?? 0) - (bil[d] ?? 0));
  const mx = mean(m); const my = mean(ex);
  const beta = sum(m.map((a, i) => (a - mx) * (ex[i] - my))) / sum(m.map((a) => (a - mx) ** 2));
  const res = ex.map((r, i) => r - beta * m[i]); const alpha = mean(res);
  return { cagr: eq ** (1 / yrs) - 1, dd, sharpe: (my / sd(ex)) * Math.sqrt(252) || 0, beta, alpha: alpha * 252, t: alpha / (sd(res) / Math.sqrt(res.length)) || 0, end: eq };
}

const pc = (x, n = 1) => `${(100 * x).toFixed(n)}%`;

export function report({ px, dates, intr }) {
  const from = dates[253]; // a year of warm-up
  const D = dates.filter((d) => d >= from);
  const dret = (s) => Object.fromEntries(dates.slice(1).map((d, i) => [d, px[s].c[i + 1] / px[s].c[i] - 1]));
  const spy = dret('SPY'); const bil = dret('BIL');
  // Idle cash between intraday trades is assumed to earn nothing.
  const S = []; const add = (name, r) => S.push([name, r]);
  const hold = (s) => ({ ret: dret(s), trades: [] });
  for (const s of ['SPY', 'QQQ', 'SSO', 'QLD', 'TQQQ']) add(`HOLD ${s}`, hold(s));
  for (const [tag, cost] of [['', 0.0001], [' (3x costs)', 0.0003]]) {
    for (const s of ['SPY', 'QQQ']) {
      add(`Noise momentum ${s}${tag}`, noiseMomentum(intr[s], { cost }));
      add(`Noise mom. ${s} long only${tag}`, noiseMomentum(intr[s], { cost, side: 'long' }));
      add(`Noise mom. ${s} 4x lev${tag}`, noiseMomentum(intr[s], { cost, volTarget: 0.02, maxLev: 4 }));
      add(`Opening range ${s}${tag}`, openingRange(intr[s], { cost }));
      add(`Opening range ${s} 4x lev${tag}`, openingRange(intr[s], { cost, maxLev: 4 }));
      add(`Last half hour ${s}${tag}`, lastHalfHour(intr[s], { cost }));
    }
  }
  const run = (w) => daily(px, dates, w, { cost: 0.0003 });
  for (const s of ['SPY', 'QQQ']) add(`RSI(2) dip buy ${s}`, run(rsi2(px, s)));
  add('Overnight only SPY', { ret: Object.fromEntries(dates.slice(1).map((d, i) => [d, px.SPY.o[i + 1] / px.SPY.c[i] - 1 - 0.0002])), trades: [] });
  add('200-day trend SPY', run(trend(px, 'SPY', { SPY: 1 })));
  add('200-day trend QQQ', run(trend(px, 'QQQ', { QQQ: 1 })));
  add('200-day trend 2x SPY (SSO)', run(trend(px, 'SPY', { SSO: 1 })));
  add('200-day trend 2x QQQ (QLD)', run(trend(px, 'QQQ', { QLD: 1 })));
  add('200-day trend 3x QQQ (TQQQ)', run(trend(px, 'QQQ', { TQQQ: 1 })));
  add('Trend+vol target SPY max 2x', run(volManaged(px, 'SPY', 0.2, 2)));
  add('Trend+vol target QQQ max 2x', run(volManaged(px, 'QQQ', 0.2, 2)));
  const G = ['SPY', 'QQQ', 'IWM', 'EFA', 'EEM', 'GLD', 'TLT'];
  const X = ['XLB', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLU', 'XLV', 'XLY'];
  add('Momentum rotation top 1', run(rotate(px, dates, G, 1)));
  add('Momentum rotation top 2', run(rotate(px, dates, G, 2)));
  add('Sector momentum top 3', run(rotate(px, dates, X, 3)));

  const A = D.filter((d) => d < CHECK_FROM); const B = D.filter((d) => d >= CHECK_FROM);
  const out = [`Chris strategy lab  ${D[0]} to ${D.at(-1)}   check period from ${CHECK_FROM}`,
    'per year / worst drop / Sharpe | first part | check period | beta, edge over SPY per year (t) | trades, win%', ''];
  for (const [n, r] of S) {
    const f = score(r.ret, D, spy, bil); const a = score(r.ret, A, spy, bil); const b = score(r.ret, B, spy, bil);
    const t = r.trades.filter((x) => x.date >= from);
    const c = (z) => `${pc(z.cagr).padStart(6)} /${pc(z.dd, 0).padStart(4)} /${z.sharpe.toFixed(2).padStart(5)}`;
    out.push(`${n.padEnd(36)} ${c(f)} | ${c(a)} | ${c(b)} | b ${f.beta.toFixed(2)} ${pc(f.alpha)} (${f.t.toFixed(1)}), check ${pc(b.alpha)} (${b.t.toFixed(1)}) | ${t.length}, ${t.length ? pc(t.filter((x) => x.r > 0).length / t.length, 0) : '-'}`);
  }
  const years = [...new Set(D.map((d) => d.slice(0, 4)))];
  out.push('', `YEAR BY YEAR${' '.repeat(25)}${years.map((y) => y.padStart(6)).join('')}`);
  for (const [n, r] of S.filter(([k]) => !k.includes('3x costs'))) {
    out.push(`${n.padEnd(36)} ${years.map((y) => { let e = 1; for (const d of D) if (d.startsWith(y)) e *= 1 + (r.ret[d] ?? 0); return `${(100 * (e - 1)).toFixed(0)}%`.padStart(6); }).join('')}`);
  }
  out.push('', `${S.length} rows tested, so one or two will look good by luck. Costs: 1 (or 3) hundredths of 1% per side intraday, 3 daily. Daily signals fill at the next open. Idle cash earns T-bill rates in daily strategies, nothing in intraday ones.`);
  return out.join('\n');
}

// Round 2: try to break the one survivor, then test practical versions of it.
export function stress({ px, dates, intr }) {
  const from = dates[253]; const D = dates.filter((d) => d >= from);
  const A = D.filter((d) => d < CHECK_FROM); const B = D.filter((d) => d >= CHECK_FROM);
  const dret = (s) => Object.fromEntries(dates.slice(1).map((d, i) => [d, px[s].c[i + 1] / px[s].c[i] - 1]));
  const spy = dret('SPY'); const bil = dret('BIL');
  const out = ['ROUND 2: intraday momentum stress test   (columns as above)'];
  const row = (n, r) => {
    const [f, a, b] = [D, A, B].map((x) => score(r.ret, x, spy, bil)); const t = (r.trades || []).filter((x) => x.date >= from);
    const c = (z) => `${pc(z.cagr).padStart(6)} /${pc(z.dd, 0).padStart(4)} /${z.sharpe.toFixed(2).padStart(5)}`;
    const w = t.filter((x) => x.r > 0); const l = t.filter((x) => x.r <= 0);
    out.push(`${n.padEnd(38)} ${c(f)} | ${c(a)} | ${c(b)} | b ${f.beta.toFixed(2)} ${pc(f.alpha)} (${f.t.toFixed(1)}), check ${pc(b.alpha)} (${b.t.toFixed(1)})${t.length ? ` | ${t.length}, win ${pc(w.length / t.length, 0)}, avg +${pc(mean(w.map((x) => x.r)), 2)} / ${pc(mean(l.map((x) => x.r)), 2)}` : ''}`);
  };
  const base = { cost: 0.0001 };
  out.push('-- settings, QQQ 1x (published setting: 14 days, every 30 min)');
  for (const len of [7, 14, 30, 60, 90]) row(`lookback ${len} days`, noiseMomentum(intr.QQQ, { ...base, len }));
  for (const [step, first] of [[3, 6], [6, 6], [12, 6]]) row(`check every ${step * 5} min`, noiseMomentum(intr.QQQ, { ...base, step, first }));
  row('no VWAP stop', noiseMomentum(intr.QQQ, { ...base, useVwap: false }));
  row('short side only', noiseMomentum(intr.QQQ, { ...base, side: 'short' }));
  for (const c of [0, 0.5, 1, 1.5, 2, 3]) row(`cost ${c} bp per side`, noiseMomentum(intr.QQQ, { cost: c / 1e4 }));
  out.push('-- same rule, other funds, 1x');
  for (const s of ['SPY', 'IWM', 'DIA', 'SMH', 'XLK']) row(s, noiseMomentum(intr[s], base));
  out.push('-- small-account version: buy TQQQ when up, SQQQ when down (no margin, no shorting)');
  const map = (s) => new Map(intr[s].map((d) => [d.date, d]));
  const T = map('TQQQ'); const Q = map('SQQQ'); const versions = {};
  for (const c of [1, 2, 3, 5]) { versions[c] = noiseMomentum(intr.QQQ, { cost: c / 1e4, longPx: T, shortPx: Q }); row(`TQQQ/SQQQ, ${c} bp per side`, versions[c]); }
  row('TQQQ only (up days), 2 bp', noiseMomentum(intr.QQQ, { cost: 2e-4, longPx: T, side: 'long' }));
  out.push('-- blends, rebalanced daily (momentum part uses TQQQ/SQQQ at 2 bp)');
  const mix = (parts) => ({ ret: Object.fromEntries(dates.slice(1).map((d) => [d, sum(parts.map(([w, r]) => w * (r[d] ?? 0)))])) });
  const vt = daily(px, dates, volManaged(px, 'QQQ', 0.2, 2), { cost: 0.0003 }).ret;
  const m = versions[2].ret;
  const blends = [['50% hold SPY + 50% momentum', mix([[0.5, spy], [0.5, m]])], ['70% hold SPY + 30% momentum', mix([[0.7, spy], [0.3, m]])], ['50% QQQ trend+vol + 50% momentum', mix([[0.5, vt], [0.5, m]])]];
  for (const [n, r] of blends) row(n, r);
  row('hold SPY', { ret: spy });
  const years = [...new Set(D.map((d) => d.slice(0, 4)))];
  out.push('', `YEAR BY YEAR${' '.repeat(27)}${years.map((y) => y.padStart(6)).join('')}`);
  for (const [n, r] of [['TQQQ/SQQQ, 2 bp', versions[2]], ...blends, ['hold SPY', { ret: spy }]]) out.push(`${n.padEnd(38)} ${years.map((y) => { let e = 1; for (const d of D) if (d.startsWith(y)) e *= 1 + (r.ret[d] ?? 0); return `${(100 * (e - 1)).toFixed(0)}%`.padStart(6); }).join('')}`);
  return out.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { ALPACA_KEY_ID: keyId, ALPACA_SECRET_KEY: secret } = process.env;
  const end = new Date(Date.now() - 24 * 3600000).toISOString();
  const start = '2016-01-01T00:00:00Z';
  (async () => {
    const list = ['SPY', 'QQQ', 'SSO', 'QLD', 'TQQQ', 'BIL', 'IWM', 'EFA', 'EEM', 'GLD', 'TLT', 'XLB', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLU', 'XLV', 'XLY'];
    const raw = await fetchBars({ keyId, secret, symbols: list, timeframe: '1Day', start, end, adjustment: 'all' });
    const by = Object.fromEntries(list.map((s) => [s, new Map(raw[s].map((b) => [b.t.slice(0, 10), b]))]));
    const dates = [...by.SPY.keys()].filter((d) => list.every((s) => by[s].has(d))).sort();
    console.log(`daily: ${dates.length} days ${dates[0]} to ${dates.at(-1)}; SPY days ${by.SPY.size}`);
    const px = Object.fromEntries(list.map((s) => [s, { o: dates.map((d) => by[s].get(d).o), c: dates.map((d) => by[s].get(d).c) }]));
    const intr = {};
    for (const s of ['SPY', 'QQQ', 'IWM', 'DIA', 'SMH', 'XLK', 'TQQQ', 'SQQQ']) {
      intr[s] = toDays((await fetchBars({ keyId, secret, symbols: [s], timeframe: '5Min', start, end, adjustment: 'split' }))[s]);
      console.log(`${s} 5-min: ${intr[s].length} sessions, ${intr[s].filter((d) => d.full).length} full`);
    }
    const text = `${report({ px, dates, intr })}\n\n${stress({ px, dates, intr })}\nEND OF LAB`;
    console.log('\n' + text);
    fs.mkdirSync('backtest-results', { recursive: true });
    fs.writeFileSync('backtest-results/lab.txt', text + '\n');
  })().catch((e) => { console.error(e); process.exit(1); });
}
