// Chris — deep backtest. Every trade gets a fresh full-size account, results are
// split by start time, setup, ticker and side, and the last third of the period
// is held back as a check. Nothing here changes live rules or places orders.

import { simulate } from './backtest.js';
import { cfgForRules } from './strategy.js';
import { estimatedQuote } from './pricing.js';
import { et, hhmm, isRegular } from './time.js';

const sum = (a) => a.reduce((x, y) => x + y, 0);
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// Mean with a rough t-score: beyond about +/-2 is unlikely to be luck alone.
export function stats(xs) {
  const n = xs.length;
  if (!n) return { n, mean: 0, t: 0 };
  const mean = sum(xs) / n;
  const sd = Math.sqrt(sum(xs.map((x) => (x - mean) ** 2)) / Math.max(1, n - 1));
  return { n, mean, t: sd ? mean / (sd / Math.sqrt(n)) : 0 };
}

export function line(label, trades) {
  if (!trades.length) return `${label.padEnd(26)}   0 trades`;
  const w = trades.filter((x) => x.pnl > 0); const l = trades.filter((x) => x.pnl <= 0);
  const aw = w.length ? sum(w.map((x) => x.pnl)) / w.length : 0;
  const al = l.length ? -sum(l.map((x) => x.pnl)) / l.length : 0;
  const s = stats(trades.map((x) => x.pnlPct));
  return `${label.padEnd(26)} ${String(trades.length).padStart(3)} trades  win ${(100 * w.length / trades.length).toFixed(0)}% (needs ${aw + al ? (100 * al / (aw + al)).toFixed(0) : '-'}%)  avg ${s.mean.toFixed(1)}%/trade  t ${s.t.toFixed(1)}  total $${sum(trades.map((x) => x.pnl)).toFixed(0)}`;
}

const kinds = (reasons) => [...new Set(reasons.map((r) => r.match(/^Tapped \w+ (FVG|OB|Breaker)/)?.[1]).filter(Boolean))].sort().join('+');
const slot = (t) => { const m = et(t).minutes; return m < 630 ? '09:45-10:30' : m < 720 ? '10:30-12:00' : m < 840 ? '12:00-14:00' : '14:00-15:15'; };
const by = (trades, f) => { const g = {}; for (const t of trades) (g[f(t)] ??= []).push(t); return Object.entries(g).sort(); };

// Real option candles, cached, retried on rate limits. Trades with no fresh real
// price at entry use the model for both entry and exit.
export function optionPrices(api, counts) {
  const cache = new Map();
  return (halfSpread) => async (contract, timeIso) => {
    const sym = contract.contract;
    if (!cache.has(sym)) {
      let list = null;
      for (let i = 0; i < 6 && !list; i++) {
        try {
          const from = new Date(new Date(timeIso).getTime() - 8 * 86400000).toISOString();
          list = (await api.optionBars([sym], from))[sym] || [];
        } catch (e) {
          if (!/429|timeout|5\d\d:/.test(e.message)) { counts.lastError = e.message.slice(0, 160); break; }
          await nap(3000 * (i + 1));
        }
      }
      if (!list) counts.failed++;
      cache.set(sym, list || []);
      await nap(300);
    }
    const now = new Date(timeIso).getTime();
    let bar = null;
    for (const b of cache.get(sym)) { if (new Date(b.t).getTime() <= now) bar = b; else break; }
    if (!bar) return null;
    const age = now - new Date(bar.t).getTime();
    if (!contract.priceSource && age > 600000) return null;
    const q = estimatedQuote(bar.c, halfSpread);
    return { ...q, source: 'REAL', ...(age === 0 ? { low: bar.l, high: bar.h, open: bar.o } : {}) };
  };
}

export async function deepDive({ api, cfg, start, log = console.log }) {
  const raw = await api.bars(cfg.watchlist, start);
  const bars = Object.fromEntries(cfg.watchlist.map((s) => [s, raw[s].filter((b) => isRegular(b.t))]));
  const times = [...new Set(cfg.watchlist.flatMap((s) => bars[s].map((b) => b.t)))].sort();
  const first = times[0]; const last = times.at(-1);
  const split = new Date(new Date(first).getTime() + (new Date(last) - new Date(first)) * 2 / 3).toISOString();
  const out = [`Chris deep backtest  ${first.slice(0, 10)} to ${last.slice(0, 10)}`,
    `Fresh $${cfg.startingCash} account for every trade. Check period starts ${split.slice(0, 10)}.`, ''];

  const counts = { failed: 0 };
  const prices = optionPrices(api, counts);
  const v2 = cfgForRules(cfg, 'new'); const v1 = cfgForRules(cfg, 'old');
  const scans2 = new Map(); const scans1 = new Map();
  const sig = { v2: [], v1: [] };
  const go = (c, halfSpread, scanCache, onSignal) => simulate(bars, c, { priceProvider: prices(halfSpread), fixedCash: true, halfSpread, scanCache, onSignal }).then((r) => r.trades);
  const A = await go(v2, 0.02, scans2, (s, t) => sig.v2.push({ s, t }));
  log('v2 done');
  const B = await go({ ...v2, noEntriesBefore: '10:30' }, 0.02, scans2);
  const C = await go(v1, 0.02, scans1, (s, t) => sig.v1.push({ s, t }));
  log('v1 done');
  const D = await go(v2, 0.04, scans2);
  const E = await go(v2, 0.0, scans2);

  const early = (x) => x.filter((t) => t.entryTime < split); const late = (x) => x.filter((t) => t.entryTime >= split);
  out.push('RULE SETS');
  for (const [n, x] of [['v2, start 9:45 (live)', A], ['v2, start 10:30', B], ['old rules (v1)', C], ['v2, wider spreads', D], ['v2, almost no spread', E]]) {
    out.push(line(n, x), line('   first two thirds', early(x)), line('   check period', late(x)));
  }
  for (const [n, x] of [['V2 LIVE RULES', A], ['OLD RULES', C]]) {
    for (const [what, f] of [['start time', (t) => slot(t.entryTime)], ['ticker', (t) => t.underlying], ['side', (t) => t.side],
      ['setup', (t) => kinds(t.entryReasons)], ['score', (t) => `score ${t.entryScore}`], ['exit', (t) => t.exitReason.replace(/ .*/, '')]]) {
      out.push('', `${n} by ${what}`);
      for (const [k, g] of by(x, f)) out.push(line(k, g), line('   first two thirds', early(g)), line('   check period', late(g)));
    }
  }

  // Do the signals point the right way at all? Stock move after every signal,
  // ignoring options, spreads and trade limits. One count per setup per day.
  const index = Object.fromEntries(cfg.watchlist.map((s) => [s, new Map(bars[s].map((b, i) => [b.t, i]))]));
  out.push('', 'SIGNAL CHECK: average stock move in the predicted direction (hundredths of 1%)');
  for (const which of ['v2', 'v1']) {
    const seen = new Set(); const rows = [];
    for (const { s, t } of sig[which]) {
      const e = et(t);
      if (e.minutes < 585 || e.minutes > 915) continue;
      const zones = s[s.decision === 'call' ? 'bull' : 'bear'].reasons.filter((r) => r.startsWith('Tapped')).join('|');
      const key = `${e.date}|${s.symbol}|${s.decision}|${zones}`;
      if (seen.has(key)) continue; seen.add(key);
      const i = index[s.symbol].get(t); const list = bars[s.symbol];
      const mv = (n) => { const b = list[i + n]; return b && et(b.t).date === e.date ? (b.c / s.price - 1) * 1e4 * (s.decision === 'call' ? 1 : -1) : null; };
      rows.push({ t, m30: mv(6), m60: mv(12) });
    }
    for (const [n, g] of [['all', rows], ['before 10:30', rows.filter((r) => et(r.t).minutes < 630)], ['after 10:30', rows.filter((r) => et(r.t).minutes >= 630)],
      ['first two thirds', rows.filter((r) => r.t < split)], ['check period', rows.filter((r) => r.t >= split)]]) {
      const f = (k) => { const s = stats(g.map((r) => r[k]).filter((x) => x != null)); return `${s.mean.toFixed(1)} (n ${s.n}, t ${s.t.toFixed(1)})`; };
      out.push(`${which} ${n.padEnd(18)} after 30 min ${f('m30')}   after 60 min ${f('m60')}`);
    }
  }
  const real = [...A, ...C].filter((t) => t.priceSource === 'REAL').length;
  out.push('', `Option prices: ${real} of ${A.length + C.length} trades used real option candles, the rest model estimates. Lookups that failed: ${counts.failed}${counts.lastError ? ` (${counts.lastError})` : ''}.`,
    'Spreads are assumed (2% each side unless noted). Stops assumed to hit before targets inside a candle. Last-traded prices can be stale.');
  return out.join('\n');
}
