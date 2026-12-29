// Chris — backtest: old rules vs new (v2) rules over at least 6 months,
// reusing the exact live strategy code (src/strategy.js analyze/exitCheck).
//
// No future data: at each 5-minute bar the strategy only sees bars up to and
// including that bar, volatility is trailing-only, and exits are priced at
// bars after entry. Bid/ask costs are always charged (enter at ask, exit at
// bid). Option prices come from real historical data when the Alpaca plan
// provides them; otherwise they are Black-Scholes ESTIMATES and every output
// says so. Rules are never tuned to improve these results.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, exitCheck, cfgForRules } from './strategy.js';
import { bsPrice, trailingVol, estimatedQuote } from './pricing.js';
import { et } from './time.js';
import { alpaca } from './alpaca.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toMin = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isWeekday = (iso) => ![0, 6].includes(new Date(`${iso}T12:00:00Z`).getUTCDay());
const dte = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);
export const occ = (sym, exp, side, strike) =>
  `${sym}${exp.slice(2).replaceAll('-', '')}${side === 'call' ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

// Pick a contract the same way live selection does (expiry preference, delta
// floor, 40% budget), pricing candidates with the model. Returns null to skip.
export function chooseContract({ symbol, side, spot, date, budget, cfg, iv }) {
  const prefMin = cfg.preferredMinDaysToExpiry ?? cfg.minDaysToExpiry ?? 1;
  const prefMax = cfg.preferredMaxDaysToExpiry ?? cfg.maxDaysToExpiry ?? 7;
  const ranges = [[prefMin, prefMax]];
  if (cfg.fallbackMinDaysToExpiry != null) ranges.push([cfg.fallbackMinDaysToExpiry, cfg.fallbackMaxDaysToExpiry]);
  for (const [lo, hi] of ranges) {
    for (let d = lo; d <= hi; d++) {
      const exp = addDays(date, d);
      if (!isWeekday(exp)) continue;
      const T = Math.max(d, 0.2) / 365;
      let best = null;
      for (let k = Math.floor(spot * 0.97); k <= Math.ceil(spot * 1.03); k++) {
        const { price, delta } = bsPrice({ S: spot, K: k, T, iv, type: side });
        if (cfg.minDelta > 0 && Math.abs(delta) < cfg.minDelta) continue;
        const q = estimatedQuote(price);
        if (q.ask * 100 > budget) continue;
        const fit = Math.abs(Math.abs(delta) - cfg.targetDelta);
        if (!best || fit < best.fit) best = { fit, strike: k, delta, ...q };
      }
      if (best) return { symbol: occ(symbol, exp, side, best.strike), strike: best.strike,
        expiration: exp, dte: d, delta: best.delta, ask: best.ask, bid: best.bid,
        fallback: ranges.length > 1 && lo !== prefMin };
    }
  }
  return null;
}

export function metrics(trades, startingCash) {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  let equity = startingCash; let peak = startingCash; let worstDd = 0;
  for (const t of [...trades].sort((a, b) => a.exitTime.localeCompare(b.exitTime))) {
    equity += t.pnl; peak = Math.max(peak, equity);
    worstDd = Math.max(worstDd, peak - equity);
  }
  return {
    trades: trades.length,
    winRate: trades.length ? wins.length / trades.length : null,
    avgWin: wins.length ? wins.reduce((a, t) => a + t.pnl, 0) / wins.length : null,
    avgLoss: losses.length ? losses.reduce((a, t) => a + t.pnl, 0) / losses.length : null,
    totalPnl: trades.reduce((a, t) => a + t.pnl, 0),
    worstDrawdown: worstDd,
    endingEquity: equity,
  };
}

// Simulate one rule set. barsBySym: {SYM: [{t,o,h,l,c,v}]} ascending.
// priceProvider(contract, timeIso, spot, iv) -> {bid, ask, source} may be
// async; default is the labelled Black-Scholes estimate.
// fixedCash: every trade is sized from a full starting account, so a shrinking
// balance can't end the test early. halfSpread: assumed half bid/ask cost.
// scanCache: Map reused across runs whose signal rules are identical.
// onSignal(scan, t) sees every qualifying signal, taken or not.
export async function simulate(barsBySym, cfg, { priceProvider = null, fixedCash = false, halfSpread = 0.04, scanCache = null, onSignal = null } = {}) {
  const symbols = Object.keys(barsBySym);
  const times = [...new Set(symbols.flatMap((s) => barsBySym[s].map((b) => b.t)))].sort();
  const idx = Object.fromEntries(symbols.map((s) => [s, 0]));
  const dailyCloses = Object.fromEntries(symbols.map((s) => [s, []]));
  const lastDaySeen = {};
  let cash = cfg.startingCash;
  let position = null;
  let day = null;
  const trades = [];
  // Last regular bar of each day, i.e. the published market schedule (half days).
  const lastMinute = {};
  for (const t of times) { const e = et(t); lastMinute[e.date] = Math.max(lastMinute[e.date] ?? 0, Math.min(e.minutes, 955)); }

  const quoteFor = async (contract, timeIso, spot, iv) => {
    // Price a trade's entry and exit from the same source, never a mix.
    if (priceProvider && !contract.priceSource?.startsWith('ESTIMATE')) {
      const q = await priceProvider(contract, timeIso, spot, iv);
      if (q) return q;
    }
    const T = Math.max(0.2, (new Date(`${contract.expiration}T21:00:00Z`) - new Date(timeIso)) / 86400000) / 365;
    const { price } = bsPrice({ S: spot, K: contract.strike, T, iv, type: contract.side });
    return { ...estimatedQuote(price, halfSpread), source: 'ESTIMATE (Black-Scholes)' };
  };

  for (const t of times) {
    const { date, minutes } = et(t);
    if (day?.date !== date) {
      // record yesterday's closes for trailing vol (past data only)
      for (const s of symbols) {
        const upto = barsBySym[s].slice(0, idx[s]);
        const prev = upto.filter((b) => et(b.t).date < date).at(-1);
        if (prev && lastDaySeen[s] !== et(prev.t).date) {
          dailyCloses[s].push(prev.c); lastDaySeen[s] = et(prev.t).date;
        }
      }
      day = { date, trades: 0, pnl: 0 };
    }
    const scans = {};
    for (const s of symbols) {
      while (idx[s] < barsBySym[s].length && barsBySym[s][idx[s]].t <= t) idx[s]++;
      const upto = barsBySym[s].slice(Math.max(0, idx[s] - 220), idx[s]);
      if (upto.length && upto.at(-1).t === t) {
        const key = `${s}|${t}`;
        scans[s] = scanCache?.get(key) ?? analyze(s, upto, cfg);
        scanCache?.set(key, scans[s]);
        if (onSignal && scans[s].decision !== 'none') onSignal(scans[s], t);
      }
    }

    // Exit first, priced at this bar (after entry bar), exit at bid.
    if (position && scans[position.underlying]) {
      const scan = scans[position.underlying];
      const iv = trailingVol(dailyCloses[position.underlying]);
      const q = await quoteFor(position, t, scan.price, iv);
      // Live Chris checks price every 30 seconds, so use the bar's low/high when
      // we have them. Stop is assumed to come first, and a gap fills at the open.
      const e = position.entryPrice;
      // Research option (backtest only): cfg.runner lets a winner run past the
      // target behind a trailing stop. The stop uses the best price from EARLIER
      // candles, and 'strong' is judged on the previous finished candle.
      const run = cfg.runner;
      const peak = position.peak ?? e;
      const running = run && (run.mode === 'strength' ? position.running : peak >= e * (1 + run.trigger));
      const stop = Math.max(e * (1 - cfg.stopLossPct), running && run.giveBack ? peak * (1 - run.giveBack) : 0);
      let target = e * (1 + cfg.takeProfitPct);
      if (run && (run.mode !== 'strength' || position.running)) target = Infinity;
      if (run?.mode === 'strength' && !position.running && position.strong && (q.high ?? q.mid) >= target) {
        position.running = true; target = Infinity;
      }
      const half = q.mid - q.bid;
      let reason = null;
      if (q.low != null && q.low <= stop) {
        reason = running && stop > e ? 'Trailing stop' : 'Stop loss'; q.bid = Math.max(0.01, Math.min(stop, q.open) - half);
      } else if (q.high != null && q.high >= target) {
        reason = 'Take profit'; q.bid = Math.max(target, q.open) - half;
      } else {
        reason = exitCheck(position, q.mid, scan, minutes, { ...cfg, takeProfitPct: target === Infinity ? Infinity : cfg.takeProfitPct, flattenAtMinutes: toMin(cfg.flattenAt) });
        if (!reason && minutes >= lastMinute[date] - 10) reason = 'Market closing soon';
      }
      position.peak = Math.max(peak, q.high ?? q.mid);
      const long = position.side === 'call';
      position.strong = (long ? scan.trend.rising : scan.trend.falling)
        && (long ? scan.price > scan.vwap : scan.price < scan.vwap) && !!(long ? scan.bull : scan.bear)?.reaction;
      if (reason) {
        const pnl = (q.bid - position.entryPrice) * 100 * position.qty;
        cash += q.bid * 100 * position.qty;
        day.pnl += pnl;
        trades.push({ ...position, exitTime: t, exitPrice: q.bid, exitReason: reason, pnl,
          pnlPct: ((q.bid - position.entryPrice) / position.entryPrice) * 100, priceSource: q.source });
        position = null;
      }
    }

    // Entries: same guardrails as live. Chris is never forced to trade.
    const windowOpen = minutes >= toMin(cfg.noEntriesBefore) && minutes <= toMin(cfg.noEntriesAfter)
      && minutes <= lastMinute[date] - 45;
    if (!position && windowOpen && day.trades < cfg.maxTradesPerDay && day.pnl > -cfg.dailyLossLimit) {
      const signals = Object.values(scans).filter((s) => s.decision !== 'none')
        .sort((a, b) => b.score - a.score);
      if (fixedCash) cash = cfg.startingCash;
      for (const sig of signals) {
        const budget = cash * cfg.maxRiskPerTradePct;
        const iv = trailingVol(dailyCloses[sig.symbol]);
        const pick = chooseContract({ symbol: sig.symbol, side: sig.decision, spot: sig.price,
          date, budget, cfg, iv });
        if (!pick) continue;
        const q = await quoteFor({ ...pick, contract: pick.symbol, side: sig.decision }, t, sig.price, iv);
        if (q.ask * 100 > budget) continue;
        const qty = Math.max(1, Math.floor(budget / (q.ask * 100)));
        cash -= q.ask * 100 * qty;
        day.trades += 1;
        position = { id: `${date}-${day.trades}`, underlying: sig.symbol, side: sig.decision,
          contract: pick.symbol, strike: pick.strike, expiration: pick.expiration, qty,
          entryTime: t, entryPrice: q.ask, entryScore: sig.score, entryReasons: sig.reasons,
          delta: pick.delta, version: cfg.rulesVersion || 'v2', contractFallback: !!pick.fallback,
          priceSource: q.source };
        break;
      }
    }
  }
  return { trades, endingCash: cash, openPosition: position };
}

export async function runBacktest({ barsBySym, cfg, priceProvider = null }) {
  const allTimes = Object.values(barsBySym).flatMap((b) => b.map((x) => x.t)).sort();
  const end = allTimes.at(-1);
  const recentFrom = new Date(new Date(end).getTime() - 61 * 86400000).toISOString();
  const out = {};
  for (const which of ['old', 'new']) {
    const c = cfgForRules(cfg, which);
    const { trades } = await simulate(barsBySym, c, { priceProvider });
    out[which] = {
      rules: which === 'old' ? 'OLD (v1)' : 'NEW (v2)',
      all: metrics(trades, cfg.startingCash),
      recent2Months: metrics(trades.filter((t) => t.entryTime >= recentFrom), cfg.startingCash),
      trades,
    };
  }
  return { start: allTimes[0], end, recentFrom, ...out };
}

export function formatReport(result, priceSourceLabel) {
  const line = (label, m) => [
    label,
    `  trades ${m.trades} · win rate ${m.winRate == null ? '—' : (m.winRate * 100).toFixed(1) + '%'}`,
    `  avg win ${m.avgWin == null ? '—' : '$' + m.avgWin.toFixed(2)} · avg loss ${m.avgLoss == null ? '—' : '$' + m.avgLoss.toFixed(2)}`,
    `  total P&L $${m.totalPnl.toFixed(2)} · worst drawdown $${m.worstDrawdown.toFixed(2)} · ending equity $${m.endingEquity.toFixed(2)}`,
  ].join('\n');
  return [
    `Chris backtest — old rules vs new rules`,
    `Period: ${result.start} → ${result.end} (most recent 2 months from ${result.recentFrom})`,
    `Option prices: ${priceSourceLabel}`,
    `Bid/ask costs included (enter at ask, exit at bid). No future data. Rules not tuned to these results.`,
    '',
    line(`${result.old.rules} — full period`, result.old.all),
    line(`${result.old.rules} — most recent 2 months`, result.old.recent2Months),
    '',
    line(`${result.new.rules} — full period`, result.new.all),
    line(`${result.new.rules} — most recent 2 months`, result.new.recent2Months),
  ].join('\n');
}

// ---------- CLI (manual GitHub Action) ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keyId = process.env.ALPACA_KEY_ID;
  const secret = process.env.ALPACA_SECRET_KEY;
  if (!keyId || !secret) { console.error('Missing ALPACA_KEY_ID / ALPACA_SECRET_KEY secrets.'); process.exit(1); }
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const months = Math.max(6, Number(process.env.BACKTEST_MONTHS || 7));
  const api = alpaca({ keyId, secret });
  const start = new Date(Date.now() - months * 30.44 * 86400000).toISOString();
  // Not awaited at top level: deepdive.js imports this file, which would deadlock.
  (async () => {
    const { deepDive } = await import('./deepdive.js');
    const report = await deepDive({ api, cfg, start });
    console.log('\n' + report);
    fs.mkdirSync(path.join(ROOT, 'backtest-results'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'backtest-results', 'backtest.txt'), report + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```\n' + report + '\n```\n');
  })().catch((e) => { console.error(e); process.exit(1); });
}
