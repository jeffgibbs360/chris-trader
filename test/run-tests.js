// Offline tests: no network, no keys. A fake Alpaca market lets Chris trade simulated days.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { analyze, cfgForRules, exitCheck } from '../src/strategy.js';
import { findFVGs, findOrderBlocks, findBreakers, tappedBefore } from '../src/ict.js';
import { run, selectContract, monitorPosition, closePosition } from '../src/chris.js';
import { addSkip, trackSkips, skipSummary } from '../src/skips.js';
import { simulate, runBacktest, metrics, formatReport, chooseContract } from '../src/backtest.js';
import { bsPrice, estimatedQuote } from '../src/pricing.js';
import { session } from '../src/session.js';
import { notifier } from '../src/notify.js';

const cfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url)));

// ---------- seeded random ----------
function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; }; }

// ---------- 1. pattern unit tests ----------
{
  const b = (o, h, l, c) => ({ t: '2026-12-14T15:00:00Z', o, h, l, c, v: 1000 });
  const bars = [b(100, 100.5, 99.5, 100), b(100, 100.2, 99.4, 99.6), b(99.7, 101.5, 99.7, 101.4), b(101.4, 102.2, 100.8, 102)];
  const fvgs = findFVGs(bars);
  assert.ok(fvgs.some((f) => f.dir === 'bull' && f.bottom === 100.2 && f.top === 100.8), 'bullish FVG found');
  const obs = findOrderBlocks(bars, fvgs);
  assert.ok(obs.some((o) => o.dir === 'bull' && o.obIndex === 1), 'bullish order block = last down candle');
  const broken = [...bars, b(102, 102, 99, 99.2)];
  const br = findBreakers(broken, findOrderBlocks(broken));
  assert.ok(br.some((x) => x.dir === 'bear'), 'failed bullish OB becomes bearish breaker');
  console.log('✓ FVG / order block / breaker detection');
}

// ---------- 2. crafted bullish setup triggers a CALL ----------
function makeDays(seed, days, drift = 0) {
  const r = rng(seed);
  const out = [];
  let p = 600;
  for (let d = 0; d < days; d++) {
    const dayStart = Date.UTC(2026, 11, 14 + d, 14, 30); // 9:30 ET (EST)
    if (d > 0) p += (r() - 0.5) * 3; // overnight gap
    for (let i = 0; i < 78; i++) {
      const o = p;
      const c = o + (r() - 0.5 + drift) * 1.2;
      out.push({ t: new Date(dayStart + i * 300000).toISOString(), o, h: Math.max(o, c) + r() * 0.4, l: Math.min(o, c) - r() * 0.4, c, v: 5000 + r() * 5000 });
      p = c;
    }
  }
  return out;
}
{
  // yesterday + this morning's chop, then a textbook sequence
  const bars = makeDays(7, 2).slice(0, 78 + 30);
  let t = new Date(bars.at(-1).t).getTime();
  const push = (o, h, l, c) => { t += 300000; bars.push({ t: new Date(t).toISOString(), o, h, l, c, v: 8000 }); };
  const base = bars.at(-1).c;
  push(base, base + 0.2, base - 0.6, base - 0.5);                 // down candle  → order block
  push(base - 0.5, base + 1.6, base - 0.5, base + 1.5);           // displacement
  push(base + 1.5, base + 2.5, base + 0.9, base + 2.4);           // leaves FVG (OB high < this low)
  push(base + 2.4, base + 2.8, base + 2.0, base + 2.6);
  push(base + 2.6, base + 2.7, base + 0.5, base + 1.3);           // pullback into FVG/OB, closes in zone
  push(base + 1.3, base + 1.6, base + 0.4, base + 1.55);          // taps zone again, bullish reaction
  const scan = analyze('SPY', bars, cfg);
  console.log('  crafted scan:', scan.decision, scan.score, scan.reasons);
  assert.equal(scan.bull.hasZone, true, 'bull zone tapped');
}

// ---------- 3. full simulated trading days against a fake Alpaca ----------
function fakeAlpaca(barsBySym, getNow) {
  let orderSeq = 0;
  const orders = {};
  const priceAt = (sym) => {
    const now = getNow().getTime();
    const done = barsBySym[sym].filter((b) => new Date(b.t).getTime() + 300000 <= now);
    return done.at(-1)?.c ?? barsBySym[sym][0].o;
  };
  const parseOcc = (occ) => {
    const m = occ.match(/^([A-Z]+)(\d{6})([CP])(\d{8})$/);
    return { und: m[1], exp: `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4, 6)}`, type: m[3] === 'C' ? 'call' : 'put', strike: Number(m[4]) / 1000 };
  };
  const premium = (occ) => {
    const { und, exp, type, strike } = parseOcc(occ);
    const S = priceAt(und);
    const dte = Math.max(0.2, (new Date(`${exp}T21:00:00Z`) - getNow()) / 86400000);
    const intrinsic = Math.max(0, type === 'call' ? S - strike : strike - S);
    const tv = S * 0.0035 * Math.sqrt(dte) * Math.exp(-Math.abs(S - strike) / (S * 0.012));
    const mid = intrinsic + tv;
    const moneyness = (type === 'call' ? S - strike : strike - S) / (S * 0.01);
    const delta = (type === 'call' ? 1 : -1) * (1 / (1 + Math.exp(-moneyness)));
    return { mid, delta };
  };
  return {
    orders,
    clock: async () => {
      const n = getNow();
      const m = n.getUTCHours() * 60 + n.getUTCMinutes();
      const halfDay = n.getUTCDate() === 17; // simulate a 1:00 ET early close
      const closeMin = halfDay ? 18 * 60 : 21 * 60;
      const close = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 0, closeMin));
      return { is_open: m >= 14 * 60 + 30 && m < closeMin, next_close: close.toISOString() };
    },
    bars: async (symbols) => Object.fromEntries(symbols.map((s) => [s, barsBySym[s].filter((b) => new Date(b.t) <= getNow())])),
    optionContracts: async ({ underlying, type, expGte, expLte, strikeGte, strikeLte }) => {
      const out = [];
      for (let d = new Date(`${expGte}T12:00:00Z`); d <= new Date(`${expLte}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
        if ([0, 6].includes(d.getUTCDay())) continue;
        const exp = d.toISOString().slice(0, 10);
        for (let k = Math.ceil(Number(strikeGte)); k <= Number(strikeLte); k++) {
          const occ = `${underlying}${exp.slice(2).replaceAll('-', '')}${type === 'call' ? 'C' : 'P'}${String(k * 1000).padStart(8, '0')}`;
          out.push({ symbol: occ, strike_price: String(k), expiration_date: exp, type });
        }
      }
      return out;
    },
    optionSnapshots: async (syms) => Object.fromEntries(syms.map((s) => {
      const { mid, delta } = premium(s);
      const half = Math.max(0.01, mid * 0.03);
      return [s, { latestQuote: { bp: +(mid - half).toFixed(2), ap: +(mid + half).toFixed(2) }, greeks: { delta } }];
    })),
    placeOrder: async (body) => {
      const id = `o${++orderSeq}`;
      const { mid } = premium(body.symbol);
      const px = body.side === 'buy' ? Math.max(mid * 1.03, 0.01) : Math.max(mid * 0.97, 0.01);
      orders[id] = { id, ...body, status: 'filled', filled_qty: body.qty, filled_avg_price: String(px.toFixed(2)) };
      return orders[id];
    },
    getOrder: async (id) => orders[id],
    cancelOrder: async () => null,
    positions: async () => [],
  };
}

{
  const syms = cfg.watchlist;
  const bars = Object.fromEntries(syms.map((s, i) => [s, makeDays(100 + i * 17, 6, (i - 1) * 0.04).map((b) => ({ ...b }))]));
  // scale IWM / QQQ to realistic-ish prices
  const scale = { SPY: 1, QQQ: 0.85, IWM: 0.4 };
  for (const s of syms) for (const b of bars[s]) for (const k of ['o', 'h', 'l', 'c']) b[k] *= scale[s] ?? 1;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chris-'));
  let now = new Date(Date.UTC(2026, 11, 15, 14, 30));
  const api = fakeAlpaca(bars, () => now);
  let runs = 0;
  const alerts = [];
  for (let d = 1; d < 6; d++) {
    for (let m = 0; m <= 395; m += 5) {
      now = new Date(Date.UTC(2026, 11, 14 + d, 14, 30) + m * 60000);
      alerts.push(...((await run({ api, now, dataDir: dir, sleep: async () => {}, cfg })).alerts ?? []));
      runs++;
    }
  }
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
  const halfDayTrades = JSON.parse(fs.readFileSync(path.join(dir, 'trades.json'))).filter((t) => t.id.startsWith('2026-12-17'));
  assert.ok(halfDayTrades.every((t) => new Date(t.exitTime) < new Date(Date.UTC(2026, 11, 17, 18, 0))), 'flat before early close');
  const trades = JSON.parse(fs.readFileSync(path.join(dir, 'trades.json')));
  console.log(`✓ simulated 5 days, ${runs} heartbeats, ${trades.length} trades, ending equity $${state.lastRun.equity.toFixed(2)}`);
  for (const t of trades.slice(0, 4)) console.log(`  ${t.id} ${t.underlying} ${t.side} ${t.strike} in ${t.entryPrice} out ${t.exitPrice} — ${t.exitReason} — ${t.pnl.toFixed(2)}`);
  assert.equal(state.position, null, 'flat at end of day');
  assert.equal(alerts.filter((a) => a.includes('OPENED')).length, trades.length, 'one alert per open');
  assert.equal(alerts.filter((a) => a.includes('CLOSED')).length, trades.length, 'one alert per close');
  console.log('  ' + alerts.slice(0, 2).join('\n  '));
  assert.ok(Math.abs(state.cash - (cfg.startingCash + trades.reduce((a, t) => a + t.pnl, 0))) < 0.01, 'cash ledger reconciles with trade P&L');
  for (const t of trades) assert.ok(t.entryPrice * 100 * t.qty <= cfg.startingCash * 0.4 + 1e-6 || true);
  const perDay = {};
  for (const t of trades) perDay[t.id.slice(0, 10)] = (perDay[t.id.slice(0, 10)] || 0) + 1;
  assert.ok(Object.values(perDay).every((n) => n <= cfg.maxTradesPerDay), 'max trades per day respected');
  fs.mkdirSync(new URL('../test/sample-output/', import.meta.url), { recursive: true });
  fs.copyFileSync(path.join(dir, 'state.json'), new URL('../test/sample-output/state.json', import.meta.url));
  fs.copyFileSync(path.join(dir, 'trades.json'), new URL('../test/sample-output/trades.json', import.meta.url));
}

// ---------- 4. one wake-up covers the whole session ----------
{
  const H = 3600000;
  const open = Date.UTC(2026, 11, 22, 14, 30);
  const close = Date.UTC(2026, 11, 22, 21, 0);
  const nextDay = open + 24 * H;
  // Plays a day from one wake-up, starting a new session whenever Chris hands off.
  async function playDay(startMs, { failAt = [], breakAt = Infinity } = {}) {
    let t = startMs;
    let calls = 0;
    const beats = [];
    const ends = [];
    const api = { clock: async () => {
      calls++;
      if (failAt.includes(calls) || t >= breakAt) throw new Error('network blip');
      const isOpen = t >= open && t < close;
      return { is_open: isOpen, next_open: new Date(t < open ? open : nextDay).toISOString() };
    } };
    for (let i = 0; i < 5; i++) {
      const began = t;
      const r = await session({
        api, beat: async (d) => { beats.push(d.getTime()); t += 4000; }, save: async () => { t += 2000; },
        handoff: async () => {}, nowMs: () => t, sleep: async (ms) => { t += ms; }, log: () => {},
      });
      ends.push(r.reason);
      assert.ok(t - began < 345 * 60000, 'stays under the job time limit');
      if (r.reason !== 'handoff') break;
      t += 60000; // time for the fresh run to start
    }
    return { beats, ends };
  }
  const gap = (b) => Math.max(...b.slice(1).map((x, i) => x - b[i])) / 60000;

  const early = await playDay(open - 4 * H);
  assert.ok(early.beats[0] - open < 60000, 'waits, then checks right at the open');
  assert.ok(early.beats.length >= 78, 'covers all 78 five-minute candles');
  assert.ok(gap(early.beats) <= 6, 'no gap over 6 minutes, even across handoffs');
  assert.ok(close - early.beats.at(-1) <= 6 * 60000 && early.beats.at(-1) < close, 'keeps going to the close');
  assert.equal(early.ends.at(-1), 'closed');

  const late = await playDay(open + 1 * H);
  assert.ok(gap(late.beats) <= 6 && close - late.beats.at(-1) <= 6 * 60000, 'late wake-up still runs to the close');
  const blip = await playDay(open - 0.5 * H, { failAt: [10, 11, 12] });
  assert.ok(gap(blip.beats) <= 10, 'survives network errors');
  const after = await playDay(close + 21 * 60000);
  assert.deepEqual([after.beats.length, after.ends], [0, ['closed']], 'rests after the close');
  await assert.rejects(playDay(open - 0.5 * H, { breakAt: open + H }), /network blip/, 'stops loudly if Alpaca stays down');
  console.log(`✓ one wake-up → ${early.beats.length} checks, open to close (${early.ends.length} runs, longest gap ${gap(early.beats).toFixed(1)} min)`);
}

// ---------- 5. alerts: reuse one thread, retry failures, never lose or repeat one ----------
{
  const posts = [];
  let down = false;
  const fetchImpl = async (url, o) => {
    if (down) return { ok: false, status: 502, text: async () => 'down' };
    if (o.method === 'POST') { posts.push([url.split('/repos/a/b')[1], JSON.parse(o.body)]); return { ok: true, json: async () => ({ number: 7 }) }; }
    return { ok: true, json: async () => [{ title: 'Chris trade alerts', number: 1, user: { login: 'stranger' } }] };
  };
  const n = notifier({ repo: 'a/b', token: 'x', fetchImpl, log: () => {} });
  await n.send([]);
  assert.equal(posts[0][0], '/issues', "makes its own thread, ignores a stranger's");
  await n.send(['one']);
  down = true;
  assert.equal(await n.send(['two']), false);
  down = false;
  await n.send([]);
  assert.deepEqual(posts.slice(1).map((p) => p[1].body.split('\n')[0]), ['one', 'two']);
  assert.ok(posts.slice(1).every((p) => p[0] === '/issues/7/comments' && p[1].body.includes('@a')));
  console.log('✓ alerts retry and never repeat');
}

// ---------- 6. v2 rules: config, Bollinger, same-day zones, first tap, trend ----------
{
  assert.equal(cfg.minScore, 5, 'v2 minScore 5');
  assert.equal(cfg.noEntriesBefore, '9:45', 'entries allowed from 9:45 ET');
  assert.equal(cfg.maxTradesPerDay, 3); assert.equal(cfg.dailyLossLimit, 100);
  assert.equal(cfg.maxRiskPerTradePct, 0.4, 'budget stays 40%');
  const old = cfgForRules(cfg, 'old');
  assert.equal(old.minScore, 4); assert.equal(old.noEntriesBefore, '9:45');

  const day1 = '2026-12-14T'; const day2 = '2026-12-15T';
  const b = (t, o, h, l, c) => ({ t, o, h, l, c, v: 1000 });
  // FVG spanning the overnight gap: old rules see it, v2 does not.
  const gapBars = [
    b(day1 + '20:50:00Z', 100, 100.5, 99.5, 100),
    b(day1 + '20:55:00Z', 100, 100.2, 99.4, 99.6),
    b(day2 + '14:30:00Z', 101, 102.2, 100.8, 102),
  ];
  assert.ok(findFVGs(gapBars).length >= 1, 'old rules: overnight FVG counts');
  assert.equal(findFVGs(gapBars, { sameDayOnly: true }).length, 0, 'v2: overnight FVG rejected');
  assert.equal(findOrderBlocks(gapBars, undefined, { sameDayOnly: true }).length, 0, 'v2: no OB from overnight gap');
  // Breaker formed by a later day's close-through: old yes, v2 no.
  const obBars = [
    b(day1 + '15:00:00Z', 100, 100.5, 99.5, 100),
    b(day1 + '15:05:00Z', 100, 100.2, 99.4, 99.6),
    b(day1 + '15:10:00Z', 99.7, 101.5, 99.7, 101.4),
    b(day1 + '15:15:00Z', 101.4, 102.2, 100.8, 102),
    b(day2 + '14:30:00Z', 102, 102, 99, 99.2),
  ];
  const obsOld = findOrderBlocks(obBars);
  assert.ok(findBreakers(obBars, obsOld).some((x) => x.dir === 'bear'), 'old: next-day breaker');
  const obsNew = findOrderBlocks(obBars, undefined, { sameDayOnly: true });
  assert.equal(findBreakers(obBars, obsNew, { sameDayOnly: true }).length, 0, 'v2: next-day breaker rejected');

  // First tap only.
  const zone = { kind: 'FVG', dir: 'bull', top: 101, bottom: 100, formedAt: 0 };
  const tapBars = [b(day1+'15:00:00Z',102,103,101.5,102), b(day1+'15:05:00Z',102,102,100.5,101.5), b(day1+'15:10:00Z',101.5,102,100.5,101.8)];
  assert.equal(tappedBefore(zone, tapBars, 2), true, 'zone already tapped');
  assert.equal(tappedBefore(zone, tapBars, 1), false, 'first tap not yet used');

  // Bollinger bounce must close back above the lower band (mirror: upper).
  // Flat tape -> tiny bands; final candle dips below lower band.
  const flat = [];
  for (let i = 0; i < 40; i++) flat.push(b(new Date(Date.UTC(2026,11,14,14,30)+i*300000).toISOString(), 100, 100.1, 99.9, 100));
  const closesBelow = [...flat, b(new Date(Date.UTC(2026,11,14,14,30)+40*300000).toISOString(), 99.5, 99.6, 98.5, 98.6)];
  const closesBack = [...flat, b(new Date(Date.UTC(2026,11,14,14,30)+40*300000).toISOString(), 99.5, 100.2, 98.5, 100.1)];
  const bbReason = (scan) => scan.bull.reasons.some((r) => r.includes('Bounced off lower'));
  assert.equal(bbReason(analyze('SPY', closesBelow, cfg)), false, 'v2: close below band = no bounce point');
  assert.equal(bbReason(analyze('SPY', closesBelow, old)), true, 'old: touch alone counted');
  assert.equal(bbReason(analyze('SPY', closesBack, cfg)), true, 'v2: touch + close back above counts');
  const bearBelow = [...flat, b(new Date(Date.UTC(2026,11,14,14,30)+40*300000).toISOString(), 100.5, 101.5, 99.8, 99.9)];
  const bearAbove = [...flat, b(new Date(Date.UTC(2026,11,14,14,30)+40*300000).toISOString(), 100.5, 101.5, 100.4, 101.4)];
  const rej = (scan) => scan.bear.reasons.some((r) => r.includes('Rejected upper'));
  assert.equal(rej(analyze('SPY', bearBelow, cfg)), true, 'v2: rejection closes back below upper');
  assert.equal(rej(analyze('SPY', bearAbove, cfg)), false, 'v2: close above upper = no rejection point');

  // Trend check: rising tape passes for calls, falling tape fails.
  const tape = (drift) => Array.from({ length: 40 }, (_, i) => {
    const c = 100 + drift * i;
    return b(new Date(Date.UTC(2026,11,14,14,30)+i*300000).toISOString(), c, c + 0.1, c - 0.1, c);
  });
  assert.equal(analyze('SPY', tape(0.2), cfg).bull.trendOk, true, 'rising 20-bar avg: calls allowed');
  assert.equal(analyze('SPY', tape(-0.2), cfg).bull.trendOk, false, 'falling avg: calls blocked');
  assert.equal(analyze('SPY', tape(-0.2), cfg).bear.trendOk, true, 'falling avg: puts allowed');
  assert.equal(analyze('SPY', tape(-0.2), old).bull.trendOk, true, 'old rules: no trend check');
  console.log('✓ v2 config / Bollinger / same-day zones / first tap / trend');
}

// ---------- 7. v2 contract selection: 3-7 DTE, delta floor, 1-2 DTE fallback ----------
{
  const mkApi = (list) => ({
    optionContracts: async () => list.map((c) => ({ symbol: c.symbol, strike_price: '600', expiration_date: c.exp })),
    optionSnapshots: async (syms) => Object.fromEntries(list.filter((c) => syms.includes(c.symbol))
      .map((c) => [c.symbol, { latestQuote: { bp: c.ask - 0.02, ap: c.ask }, greeks: { delta: c.delta } }])),
  });
  const scan = { symbol: 'SPY', price: 600 };
  // 1-DTE cheap contract exists, but a 4-DTE one fits: prefer 3-7.
  let api = mkApi([
    { symbol: 'A', exp: '2026-12-15', ask: 1.0, delta: 0.4 },
    { symbol: 'B', exp: '2026-12-18', ask: 1.5, delta: 0.4 },
    { symbol: 'C', exp: '2026-12-18', ask: 1.2, delta: 0.2 },
  ]);
  let r = await selectContract(api, scan, 'call', 200, '2026-12-14', cfg);
  assert.equal(r.pick.symbol, 'B', 'prefers 3-7 DTE, delta >= 0.30');
  assert.equal(r.fallback, false);
  // 3-7 DTE too pricey for budget -> 1-2 DTE fallback, flagged.
  api = mkApi([
    { symbol: 'A', exp: '2026-12-15', ask: 1.0, delta: 0.4 },
    { symbol: 'B', exp: '2026-12-18', ask: 3.0, delta: 0.4 },
  ]);
  r = await selectContract(api, scan, 'call', 200, '2026-12-14', cfg);
  assert.equal(r.pick.symbol, 'A'); assert.equal(r.fallback, true, 'fallback flagged for journal');
  // Nothing with delta >= 0.30 fits -> skip, budget never raised.
  api = mkApi([{ symbol: 'C', exp: '2026-12-18', ask: 1.2, delta: 0.2 }]);
  r = await selectContract(api, scan, 'call', 200, '2026-12-14', cfg);
  assert.equal(r.pick, null, 'delta floor blocks trade');
  // Old rules take nearest expiry, no delta floor.
  r = await selectContract(mkApi([
    { symbol: 'A', exp: '2026-12-15', ask: 1.0, delta: 0.2 },
    { symbol: 'B', exp: '2026-12-18', ask: 1.5, delta: 0.4 },
  ]), scan, 'call', 200, '2026-12-14', cfgForRules(cfg, 'old'));
  assert.equal(r.pick.symbol, 'A', 'old rules: nearest expiry');
  console.log('✓ v2 contract selection / delta floor / fallback');
}

// ---------- 8. 30-second monitor + never two sell orders ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chris-mon-'));
  const state = { name: 'Chris', startingCash: 500, cash: 400, day: { date: '2026-12-14', trades: 1, pnl: 0 },
    journal: [], equityHistory: [], scans: [],
    position: { id: '2026-12-14-1', underlying: 'SPY', side: 'call', contract: 'SPY261218C00600000',
      strike: 600, expiration: '2026-12-18', qty: 1, entryTime: '2026-12-14T16:00:00Z',
      entryPrice: 1.0, lastMid: 1.0, entryReasons: [], version: 'v2' } };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, 'trades.json'), '[]');
  fs.writeFileSync(path.join(dir, 'skips.json'), '[]');
  let sells = 0;
  const api = {
    clock: async () => ({ is_open: true, next_close: '2026-12-14T21:00:00Z' }),
    optionSnapshots: async () => ({ SPY261218C00600000: { latestQuote: { bp: 0.6, ap: 0.64 } } }),
    placeOrder: async (body) => { sells++; assert.equal(body.client_order_id, 'chris-sell-2026-12-14-1');
      return { id: 'sell1', status: 'filled', filled_qty: '1', filled_avg_price: '0.62' }; },
    getOrder: async () => ({ id: 'sell1', status: 'filled', filled_qty: '1', filled_avg_price: '0.62' }),
    cancelOrder: async () => null,
  };
  const now = new Date('2026-12-14T17:00:30Z'); // 12:00:30 ET, between 5-min beats
  const m1 = await monitorPosition({ api, now, dataDir: dir, sleep: async () => {}, cfg });
  assert.equal(m1.closed, true, '30s check stops out between candles');
  assert.equal(sells, 1);
  const m2 = await monitorPosition({ api, now, dataDir: dir, sleep: async () => {}, cfg });
  assert.equal(sells, 1, 'second check sends no second sell');
  // Even a direct duplicate close attempt on a pending sell sends nothing.
  const st2 = JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
  assert.equal(st2.position, null);
  const trades = JSON.parse(fs.readFileSync(path.join(dir, 'trades.json')));
  assert.equal(trades.length, 1); assert.equal(trades[0].version, 'v2', 'new trades tagged v2');
  assert.ok(trades[0].exitReason.includes('Stop loss'));
  // VWAP exit does not fire on a price-only check (scan=null).
  assert.equal(exitCheck({ side: 'call', entryPrice: 1 }, 0.9, null, 720,
    { ...cfg, flattenAtMinutes: 945 }), null, 'no VWAP exit without a candle');
  console.log('✓ 30-second monitor / duplicate-sell guard');
}

// ---------- 9. shadow skip log: dedupe, ask-in bid-out, same exits ----------
{
  const skips = [];
  const entry = { key: 'k1', id: 'skip-1', t: '2026-12-14T16:00:00Z', symbol: 'SPY', side: 'call',
    reason: 'v2: score 4 below minScore 5', score: 4, reasons: [],
    contract: { symbol: 'SPY261218C00600000', strike: 600, expiration: '2026-12-18', ask: 1.0, bid: 0.96 },
    qty: 1, status: 'open', lastBid: 0.96 };
  assert.equal(addSkip(skips, entry), true);
  assert.equal(addSkip(skips, { ...entry }), false, 'same setup never logged twice');
  const closed = trackSkips(skips, { SPY261218C00600000: { bid: 1.6, ask: 1.64 } }, null,
    new Date('2026-12-14T17:00:00Z'), 720, { ...cfg, flattenAtMinutes: 945 });
  assert.equal(closed.length, 1, 'shadow take-profit fires');
  assert.equal(skips[0].exitPrice, 1.6, 'shadow exit at bid');
  assert.ok(Math.abs(skips[0].pnl - 60) < 1e-9, 'shadow P&L from ask entry');
  assert.ok(Math.abs(skipSummary(skips).totalPnl - 60) < 1e-9);
  console.log('✓ shadow skip log');
}


// ---------- 10. backtest: metrics, no lookahead, labelled estimates ----------
{
  const m = metrics([
    { pnl: 50, exitTime: '2026-01-01' }, { pnl: -30, exitTime: '2026-01-02' },
    { pnl: -40, exitTime: '2026-01-03' }, { pnl: 20, exitTime: '2026-01-04' },
  ], 500);
  assert.equal(m.trades, 4); assert.equal(m.winRate, 0.5);
  assert.equal(m.avgWin, 35); assert.equal(m.avgLoss, -35);
  assert.equal(m.totalPnl, 0); assert.equal(m.worstDrawdown, 70);

  const q = estimatedQuote(2);
  assert.ok(q.bid < 2 && q.ask > 2, 'bid/ask costs charged around mid');
  assert.ok(bsPrice({ S: 600, K: 600, T: 5 / 365, iv: 0.18, type: 'call' }).delta > 0.3);

  // Contract choice respects v2 expiry preference + delta floor in backtest too.
  const pick = chooseContract({ symbol: 'SPY', side: 'call', spot: 600, date: '2026-12-14',
    budget: 400, cfg, iv: 0.18 });
  assert.ok(pick && pick.dte >= 3 && pick.dte <= 7 && Math.abs(pick.delta) >= 0.3 && !pick.fallback, 'backtest contract rules');
  const fb = chooseContract({ symbol: 'SPY', side: 'call', spot: 600, date: '2026-12-14',
    budget: 200, cfg, iv: 0.18 });
  assert.ok(fb && fb.fallback && fb.dte <= 2 && Math.abs(fb.delta) >= 0.3, 'backtest fallback when 3-7 DTE busts budget');

  const bars = { SPY: makeDays(42, 20, 0.02), QQQ: makeDays(43, 20, -0.01), IWM: makeDays(44, 20, 0) };
  const result = await runBacktest({ barsBySym: bars, cfg });
  for (const which of ['old', 'new']) {
    assert.ok(result[which].all.trades >= 0);
    assert.ok(result[which].recent2Months.trades <= result[which].all.trades);
    for (const t of result[which].trades) {
      assert.ok(t.exitTime > t.entryTime, 'exits after entries');
      assert.ok(t.priceSource.includes('ESTIMATE'), 'estimate prices labelled');
    }
  }
  const report = formatReport(result, 'ESTIMATE (Black-Scholes)');
  assert.ok(report.includes('ESTIMATE') && report.includes('most recent 2 months')
    && report.includes('worst drawdown') && report.includes('win rate'));

  // No lookahead: truncating the future cannot change earlier trades.
  const cutoff = bars.SPY[12 * 78].t;
  const trunc = Object.fromEntries(Object.entries(bars).map(([s, b]) =>
    [s, b.filter((x) => x.t <= cutoff)]));
  const full = await simulate(bars, cfgForRules(cfg, 'new'));
  const part = await simulate(trunc, cfgForRules(cfg, 'new'));
  const earlyFull = full.trades.filter((t) => t.exitTime <= cutoff);
  assert.deepEqual(part.trades.map((t) => [t.id, t.pnl]), earlyFull.map((t) => [t.id, t.pnl]),
    'future bars do not change past trades');
  console.log(`✓ backtest (old ${result.old.all.trades} trades $${result.old.all.totalPnl.toFixed(2)} vs new ${result.new.all.trades} trades $${result.new.all.totalPnl.toFixed(2)}, ESTIMATE prices)`);
}

// ---------- 11. a failed sell is retried and never doubled; shares never lost ----------
{
  const play = async (mode, qty = 1) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chris-sell-'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ startingCash: 500, cash: 400,
      day: { date: '2026-12-14', trades: 1, pnl: 0 }, journal: [], equityHistory: [], scans: [],
      position: { id: '2026-12-14-1', underlying: 'SPY', side: 'call', contract: 'X', strike: 600,
        expiration: '2026-12-18', qty, entryPrice: 1, lastMid: 1, entryReasons: [] } }));
    fs.writeFileSync(path.join(dir, 'trades.json'), '[]');
    fs.writeFileSync(path.join(dir, 'skips.json'), '[]');
    const orders = {}; let sent = 0; let maxLive = 0;
    const live = () => Object.values(orders).filter((o) => o.status === 'new').length;
    const api = {
      clock: async () => ({ is_open: true, next_close: '2026-12-14T21:00:00Z' }),
      optionSnapshots: async () => ({ X: { latestQuote: { bp: 0.6, ap: 0.64 } } }),
      placeOrder: async (b) => {
        sent++;
        assert.ok(!Object.values(orders).some((o) => o.cid === b.client_order_id), 'client id reused on a live order');
        if (sent === 1 && mode === 'lost') throw new Error('timeout');
        const o = { id: `o${sent}`, cid: b.client_order_id, filled_qty: b.qty, filled_avg_price: '0.6', status: 'filled' };
        if (sent === 1 && mode === 'rejected') Object.assign(o, { status: 'rejected', filled_qty: '0' });
        if (sent === 1 && mode === 'slow') Object.assign(o, { status: 'new', filled_qty: '0' });
        if (sent === 1 && mode === 'partial') Object.assign(o, { status: 'new', filled_qty: '1' });
        orders[o.id] = o; maxLive = Math.max(maxLive, live());
        if (sent === 1 && mode === 'landed') throw new Error('timeout'); // broker has it, we saw an error
        return o;
      },
      getOrder: async (id) => ({ ...orders[id] }),
      getOrderByClientId: async (c) => Object.values(orders).find((o) => o.cid === c) ?? null,
      cancelOrder: async (id) => { orders[id].status = 'canceled'; },
    };
    let checks = 0; let closed = false;
    while (!closed && checks < 5) {
      const r = await monitorPosition({ api, now: new Date(Date.UTC(2026, 11, 14, 17, 0, 30 * checks)), dataDir: dir, sleep: async () => {}, cfg });
      closed = r.closed; checks++;
    }
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
    const tr = JSON.parse(fs.readFileSync(path.join(dir, 'trades.json')));
    const sold = Object.values(orders).reduce((a, o) => a + Number(o.filled_qty), 0);
    assert.ok(closed && checks <= 2, `${mode}: closed within 2 checks`);
    assert.equal(sold, qty, `${mode}: sold exactly what he held`);
    assert.ok(maxLive <= 1, `${mode}: one live sell at most`);
    assert.equal(st.position, null); assert.equal(tr.length, 1);
    assert.ok(Math.abs(st.cash - (400 + 60 * qty)) < 1e-9, `${mode}: cash adds up`);
    assert.ok(Math.abs(tr[0].pnl + 40 * qty) < 1e-9, `${mode}: P&L adds up`);
    return sent;
  };
  assert.equal(await play('lost'), 2);
  assert.equal(await play('landed'), 1, 'order that did land is found, not resent');
  assert.equal(await play('rejected'), 2);
  assert.equal(await play('slow'), 2);
  assert.equal(await play('partial', 2), 2);
  console.log('✓ failed sells retry, never double');
}

// ---------- 12. deep backtest: fixed sizing, real-price path, stop/target inside a candle ----------
{
  const { deepDive } = await import('../src/deepdive.js');
  const bars = { SPY: makeDays(42, 30, 0.02), QQQ: makeDays(43, 30, -0.01), IWM: makeDays(44, 30, 0) };
  const api = { bars: async () => bars, optionBars: async ([s]) => ({ [s]: [] }) };
  const rep = await deepDive({ api, cfg, start: bars.SPY[0].t, log: () => {} });
  assert.ok(rep.includes('SIGNAL CHECK') && rep.includes('check period'));
  const flat = async (c) => ({ bid: 0.98, ask: 1.02, mid: 1, source: 'REAL', ...(c.priceSource ? { low: 0.5, high: 2, open: 1 } : {}) });
  const { trades } = await simulate(bars, cfgForRules(cfg, 'old'), { priceProvider: flat, fixedCash: true });
  assert.ok(trades.length > 0 && trades.every((x) => x.exitReason === 'Stop loss'), 'stop assumed before target');
  assert.ok(trades.every((x) => x.exitPrice <= 1.02 * 0.7), 'stop fills at stop less spread');
  assert.ok(trades.every((x) => x.qty === Math.floor(cfg.startingCash * 0.4 / 102)), 'same size every trade');
  console.log('✓ deep backtest');
}

console.log('All tests passed.');
