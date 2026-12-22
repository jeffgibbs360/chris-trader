// Chris — one "heartbeat". src/session.js runs this every 5 minutes in market hours.
// Each run: read the market, manage the open position, maybe take a new trade, save his journal.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alpaca } from './alpaca.js';
import { analyze, exitCheck } from './strategy.js';
import { et, hhmm, OPEN } from './time.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toMin = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const money = (n) => `$${Number(n).toFixed(2)}`;
const readJson = (f, fallback) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : fallback);

function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function freshState(cfg) {
  return {
    name: cfg.name,
    startingCash: cfg.startingCash,
    cash: cfg.startingCash,
    position: null,
    day: null,
    equityHistory: [],
    journal: [],
    scans: [],
    lastRun: null,
    startedAt: null,
  };
}

export async function selectContract(api, scan, side, budget, nowDate, cfg) {
  const price = scan.price;
  const contracts = await api.optionContracts({
    underlying: scan.symbol,
    type: side,
    expGte: addDays(nowDate, cfg.minDaysToExpiry),
    expLte: addDays(nowDate, cfg.maxDaysToExpiry),
    strikeGte: (price * 0.96).toFixed(2),
    strikeLte: (price * 1.04).toFixed(2),
  });
  if (!contracts.length) return { pick: null, why: 'no contracts listed in range' };

  const snaps = {};
  for (let i = 0; i < contracts.length; i += 100) {
    Object.assign(snaps, await api.optionSnapshots(contracts.slice(i, i + 100).map((c) => c.symbol)));
  }

  const candidates = [];
  let tooPricey = 0;
  for (const c of contracts) {
    const q = snaps[c.symbol]?.latestQuote;
    if (!q || !(q.ap > 0) || !(q.bp > 0)) continue;
    const spread = (q.ap - q.bp) / q.ap;
    if (spread > cfg.maxSpreadPct) continue;
    if (q.ap * 100 > budget) { tooPricey++; continue; }
    const strike = Number(c.strike_price);
    const delta = snaps[c.symbol]?.greeks?.delta;
    const otm = side === 'call' ? (strike - price) / price : (price - strike) / price;
    candidates.push({ symbol: c.symbol, strike, expiration: c.expiration_date, ask: q.ap, bid: q.bp, delta, otm });
  }
  if (!candidates.length) {
    return { pick: null, why: tooPricey ? `every liquid contract costs more than the ${money(budget)} budget` : 'no liquid contracts (spreads too wide)' };
  }

  const nearest = candidates.map((c) => c.expiration).sort()[0];
  const sameExp = candidates.filter((c) => c.expiration === nearest);
  const fit = (c) => (c.delta != null
    ? Math.abs(Math.abs(c.delta) - cfg.targetDelta)
    : Math.abs(c.otm - 0.005)); // no greeks → slightly out of the money
  sameExp.sort((a, b) => fit(a) - fit(b));
  return { pick: sameExp[0], why: null };
}

async function waitForFill(api, orderId, sleep, tries = 15) {
  for (let i = 0; i < tries; i++) {
    const o = await api.getOrder(orderId);
    if (o.status === 'filled') return { qty: Number(o.filled_qty), price: Number(o.filled_avg_price) };
    if (['canceled', 'expired', 'rejected'].includes(o.status)) return null;
    await sleep(2000);
  }
  try { await api.cancelOrder(orderId); } catch { /* may have filled meanwhile */ }
  const o = await api.getOrder(orderId);
  return Number(o.filled_qty) > 0 ? { qty: Number(o.filled_qty), price: Number(o.filled_avg_price) } : null;
}

const midOf = (snap) => {
  const q = snap?.latestQuote;
  if (q?.bp > 0 && q?.ap > 0) return (q.bp + q.ap) / 2;
  return snap?.latestTrade?.p ?? null;
};

export async function run({ api, now = new Date(), dataDir = path.join(ROOT, 'docs', 'data'), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), cfg = readJson(path.join(ROOT, 'config.json')) }) {
  const stateFile = path.join(dataDir, 'state.json');
  const tradesFile = path.join(dataDir, 'trades.json');
  const state = readJson(stateFile, freshState(cfg));
  const trades = readJson(tradesFile, []);
  const journal = (msg) => {
    state.journal.unshift({ t: now.toISOString(), msg });
    state.journal = state.journal.slice(0, 150);
    console.log(msg);
  };

  const alerts = []; // position opened / closed, sent to Jeff's phone by src/session.js

  const clock = await api.clock();
  if (!clock.is_open) {
    console.log('Market closed — Chris is resting.');
    return { skipped: true };
  }

  const { date: today, minutes } = et(now);
  // Real close time from Alpaca handles half days (e.g. Christmas Eve, 1:00 ET).
  const minsToClose = clock.next_close ? (new Date(clock.next_close) - now) / 60000 : Infinity;
  const nearClose = minsToClose <= 15;
  const lateDay = minsToClose <= 45;
  state.startedAt ??= now.toISOString();
  if (state.day?.date !== today) {
    state.day = { date: today, trades: 0, pnl: 0 };
    journal(`Good morning. New trading day ${today}. Cash ${money(state.cash)}.`);
    const late = minutes - OPEN;
    if (late >= 15) journal(`I woke up ${late} minutes after the open, so I missed part of today.`);
  }

  state.nextClose = clock.next_close ?? null;
  state.nextOpen = clock.next_open ?? null; // lets the dashboard spot a missed day

  // 1. Read the market (completed 5-minute bars only).
  const start = new Date(now.getTime() - 6 * 24 * 3600 * 1000).toISOString();
  const allBars = await api.bars(cfg.watchlist, start);
  const scans = cfg.watchlist.map((s) => {
    const done = (allBars[s] || []).filter((b) => new Date(b.t).getTime() + 5 * 60 * 1000 <= now.getTime());
    return analyze(s, done, cfg);
  });
  state.scans = scans;

  // 2. Manage the open position.
  if (state.position) {
    const p = state.position;
    const snap = (await api.optionSnapshots([p.contract]))[p.contract];
    const mid = midOf(snap);
    if (mid != null) p.lastMid = mid;
    const scan = scans.find((s) => s.symbol === p.underlying);
    const reason = nearClose
      ? 'Market closing soon — flat before close'
      : exitCheck(p, p.lastMid ?? p.entryPrice, scan, minutes, { ...cfg, flattenAtMinutes: toMin(cfg.flattenAt) });
    if (reason) {
      const order = await api.placeOrder({ symbol: p.contract, qty: String(p.qty), side: 'sell', type: 'market', time_in_force: 'day' });
      const fill = await waitForFill(api, order.id, sleep);
      if (fill) {
        const pnl = (fill.price - p.entryPrice) * 100 * fill.qty;
        state.cash += fill.price * 100 * fill.qty;
        state.day.pnl += pnl;
        trades.unshift({
          ...p, exitTime: now.toISOString(), exitPrice: fill.price, exitReason: reason,
          pnl, pnlPct: ((fill.price - p.entryPrice) / p.entryPrice) * 100,
        });
        journal(`Closed ${p.underlying} ${p.side.toUpperCase()} ${p.strike} at ${money(fill.price)} — ${reason}. P&L ${pnl >= 0 ? '+' : '−'}${money(Math.abs(pnl))}.`);
        alerts.push(`${pnl >= 0 ? '🟢' : '🔴'} **CLOSED ${p.underlying} $${p.strike} ${p.side.toUpperCase()}** ${pnl >= 0 ? '+' : '−'}${money(Math.abs(pnl))}: in at ${money(p.entryPrice)}, out at ${money(fill.price)} (${fill.qty}×). ${reason}. Today ${state.day.pnl >= 0 ? '+' : '−'}${money(Math.abs(state.day.pnl))}, account ${money(state.cash)}.`);
        state.position = null;
      } else {
        journal(`Tried to close ${p.contract} (${reason}) but the sell didn't fill. Will retry next run.`);
      }
    }
  }

  // 3. Look for a new trade.
  const windowOpen = minutes >= toMin(cfg.noEntriesBefore) && minutes <= toMin(cfg.noEntriesAfter) && !lateDay;
  const signals = scans.filter((s) => s.decision !== 'none').sort((a, b) => b.score - a.score);
  if (!state.position) {
    if (!signals.length) {
      // quiet run, nothing to say
    } else if (!windowOpen) {
      journal(`Saw a ${signals[0].symbol} ${signals[0].decision} setup but it's outside my entry window (${cfg.noEntriesBefore}–${cfg.noEntriesAfter} ET).`);
    } else if (state.day.trades >= cfg.maxTradesPerDay) {
      journal(`Saw a ${signals[0].symbol} setup, but I've hit my ${cfg.maxTradesPerDay} trades for today.`);
    } else if (state.day.pnl <= -cfg.dailyLossLimit) {
      journal(`Saw a setup, but I'm down ${money(-state.day.pnl)} today — done trading until tomorrow.`);
    } else {
      const budget = Math.min(state.cash, (state.cash + 0) * cfg.maxRiskPerTradePct);
      for (const sig of signals) {
        const { pick, why } = await selectContract(api, sig, sig.decision, budget, today, cfg);
        if (!pick) { journal(`${sig.symbol} ${sig.decision} setup (score ${sig.score}) — skipped: ${why}.`); continue; }
        const qty = Math.max(1, Math.floor(budget / (pick.ask * 100)));
        const order = await api.placeOrder({
          symbol: pick.symbol, qty: String(qty), side: 'buy', type: 'limit',
          limit_price: pick.ask.toFixed(2), time_in_force: 'day',
        });
        const fill = await waitForFill(api, order.id, sleep);
        if (!fill) { journal(`Tried to buy ${pick.symbol} at ${money(pick.ask)} but it didn't fill. Cancelled.`); continue; }
        state.cash -= fill.price * 100 * fill.qty;
        state.day.trades += 1;
        state.position = {
          id: `${today}-${state.day.trades}`,
          underlying: sig.symbol, side: sig.decision, contract: pick.symbol,
          strike: pick.strike, expiration: pick.expiration, qty: fill.qty,
          entryTime: now.toISOString(), entryPrice: fill.price, lastMid: fill.price,
          entryUnderlying: sig.price, entryScore: sig.score, entryReasons: sig.reasons,
          delta: pick.delta ?? null,
        };
        journal(`Bought ${fill.qty}× ${sig.symbol} ${pick.strike} ${sig.decision.toUpperCase()} exp ${pick.expiration} at ${money(fill.price)} (${money(fill.price * 100 * fill.qty)}). Why: ${sig.reasons.join('; ')}.`);
        alerts.push(`🔵 **OPENED ${sig.symbol} $${pick.strike} ${sig.decision.toUpperCase()}** ${fill.qty}× at ${money(fill.price)} (${money(fill.price * 100 * fill.qty)}), expires ${pick.expiration}. Score ${sig.score}. Trade ${state.day.trades} of ${cfg.maxTradesPerDay} today. Why: ${sig.reasons.join('; ')}.`);
        break;
      }
    }
  }

  // No-trade days are fine. Say so once, after the entry window closes.
  if (state.day.trades === 0 && !state.day.noTradeNoted && (minutes > toMin(cfg.noEntriesAfter) || lateDay)) {
    state.day.noTradeNoted = true;
    journal('No trades today. Nothing met all my rules, so I stayed in cash. Sitting out is part of the plan.');
  }

  // 4. Mark to market and save.
  const posValue = state.position ? (state.position.lastMid ?? state.position.entryPrice) * 100 * state.position.qty : 0;
  const equity = state.cash + posValue;
  state.equityHistory.push({ t: now.toISOString(), equity: Number(equity.toFixed(2)) });
  state.equityHistory = state.equityHistory.slice(-3000);
  state.lastRun = { t: now.toISOString(), et: `${today} ${hhmm(minutes)} ET`, equity };

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  fs.writeFileSync(tradesFile, JSON.stringify(trades, null, 2));
  return { state, trades, alerts };
}

// CLI entry (GitHub Actions)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keyId = process.env.ALPACA_KEY_ID;
  const secret = process.env.ALPACA_SECRET_KEY;
  if (!keyId || !secret) {
    console.error('Missing ALPACA_KEY_ID / ALPACA_SECRET_KEY secrets.');
    process.exit(1);
  }
  run({ api: alpaca({ keyId, secret }) }).catch((e) => { console.error(e); process.exit(1); });
}
