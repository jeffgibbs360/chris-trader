// Chris — one "heartbeat". src/session.js runs this every 5 minutes in market hours.
// Each run: read the market, manage the open position, maybe take a new trade, save his journal.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alpaca } from './alpaca.js';
import { analyze, exitCheck, cfgForRules } from './strategy.js';
import { addSkip, skipKey, trackSkips } from './skips.js';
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

const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);

// v2: prefer contracts 3-7 days from expiry with |delta| >= 0.30 that fit the
// budget (never raised past 40% of cash). If none fit, fall back to 1-2 days
// with the same delta floor and flag it so the journal notes it. If nothing
// fits, skip the trade. Old rules: nearest expiry 1-7 days, no delta floor.
export async function selectContract(api, scan, side, budget, nowDate, cfg) {
  const price = scan.price;
  const prefMin = cfg.preferredMinDaysToExpiry ?? cfg.minDaysToExpiry ?? 1;
  const prefMax = cfg.preferredMaxDaysToExpiry ?? cfg.maxDaysToExpiry ?? 7;
  const fbMin = cfg.fallbackMinDaysToExpiry;
  const fbMax = cfg.fallbackMaxDaysToExpiry;
  const rangeMin = fbMin != null ? Math.min(prefMin, fbMin) : prefMin;
  const rangeMax = Math.max(prefMax, fbMax ?? 0);
  const contracts = await api.optionContracts({
    underlying: scan.symbol,
    type: side,
    expGte: addDays(nowDate, rangeMin),
    expLte: addDays(nowDate, rangeMax),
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
  let deltaTooLow = 0;
  for (const c of contracts) {
    const q = snaps[c.symbol]?.latestQuote;
    if (!q || !(q.ap > 0) || !(q.bp > 0)) continue;
    const spread = (q.ap - q.bp) / q.ap;
    if (spread > cfg.maxSpreadPct) continue;
    const strike = Number(c.strike_price);
    const delta = snaps[c.symbol]?.greeks?.delta;
    // v2 delta floor: unknown delta can't prove it clears the floor.
    if (cfg.minDelta > 0 && (delta == null || Math.abs(delta) < cfg.minDelta)) { deltaTooLow++; continue; }
    if (q.ap * 100 > budget) { tooPricey++; continue; }
    const otm = side === 'call' ? (strike - price) / price : (price - strike) / price;
    candidates.push({ symbol: c.symbol, strike, expiration: c.expiration_date,
      dte: daysBetween(nowDate, c.expiration_date), ask: q.ap, bid: q.bp, delta, otm });
  }
  if (!candidates.length) {
    const why = tooPricey ? `every liquid contract costs more than the ${money(budget)} budget`
      : deltaTooLow ? `no contract with delta at least ${(cfg.minDelta ?? 0).toFixed(2)} fits`
      : 'no liquid contracts (spreads too wide)';
    return { pick: null, why };
  }

  const fit = (c) => (c.delta != null
    ? Math.abs(Math.abs(c.delta) - cfg.targetDelta)
    : Math.abs(c.otm - 0.005)); // no greeks → slightly out of the money
  const pickFrom = (list) => {
    const nearest = list.map((c) => c.expiration).sort()[0];
    return list.filter((c) => c.expiration === nearest).sort((a, b) => fit(a) - fit(b))[0];
  };
  const preferred = candidates.filter((c) => c.dte >= prefMin && c.dte <= prefMax);
  if (preferred.length) return { pick: pickFrom(preferred), why: null, fallback: false };
  if (fbMin != null) {
    const fb = candidates.filter((c) => c.dte >= fbMin && c.dte <= fbMax);
    if (fb.length) return { pick: pickFrom(fb), why: null, fallback: true };
  }
  return { pick: null, why: `no ${prefMin}-${prefMax} day contract fits the budget and delta floor` };
}

async function waitForFill(api, orderId, sleep, tries = 15) {
  for (let i = 0; i < tries; i++) {
    let o;
    try { o = await api.getOrder(orderId); } catch { await sleep(2000); continue; } // brief network error: keep waiting
    if (o.status === 'filled') return { qty: Number(o.filled_qty), price: Number(o.filled_avg_price) };
    if (['canceled', 'expired', 'rejected'].includes(o.status)) break;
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


// ---- selling: never two sell orders for one position ----
// The guard is persisted to state.json BEFORE the order is sent, and the
// order carries a deterministic client_order_id, so a crash, a retry, or the
// 30-second monitor racing the 5-minute heartbeat can never double-sell.
export const sellClientOrderId = (position) => `chris-sell-${position.id}`;

function persist(dataDir, state, trades, skips) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state, null, 2));
  if (trades) fs.writeFileSync(path.join(dataDir, 'trades.json'), JSON.stringify(trades, null, 2));
  if (skips) fs.writeFileSync(path.join(dataDir, 'skips.json'), JSON.stringify(skips, null, 2));
}

// Close the open position. Never two live sell orders: a new one is sent only
// after the broker confirms the last one is dead (cancelled, rejected, or never
// received). A sell that fails is retried on the next check, so a stop loss can
// never get stuck. Returns {closed, alerts} and mutates state/trades.
const DEAD = ['canceled', 'expired', 'rejected'];

export async function closePosition({ api, state, trades, dataDir, reason, now, sleep, journal }) {
  const alerts = [];
  const p = state.position;
  if (!p) return { closed: false, alerts };
  p.soldQty ??= 0;
  p.soldProceeds ??= 0;
  const cidFor = (n) => (n > 1 ? `${sellClientOrderId(p)}-${n}` : sellClientOrderId(p));

  if (!p.sellPending) {
    p.sellPending = { reason, at: now.toISOString(), attempt: 1, clientOrderId: cidFor(1), orderId: null, sent: false };
  }
  const sp = p.sellPending;

  // An earlier attempt may have reached the broker even though we saw an error.
  if (!sp.orderId && sp.sent) {
    const found = await api.getOrderByClientId(sp.clientOrderId); // null = broker never got it; throws if unsure
    if (found) sp.orderId = found.id;
  }
  if (!sp.orderId) {
    sp.sent = true;
    persist(dataDir, state, trades, null); // guard on disk before any order
    try {
      const order = await api.placeOrder({
        symbol: p.contract, qty: String(p.qty - p.soldQty), side: 'sell', type: 'market',
        time_in_force: 'day', client_order_id: sp.clientOrderId,
      });
      sp.orderId = order.id;
      persist(dataDir, state, trades, null);
    } catch (e) {
      journal(`Sell order for ${p.contract} hit an error (${e.message}). Checking with the broker, then trying again.`);
      return { closed: false, alerts };
    }
  }

  await waitForFill(api, sp.orderId, sleep);
  const o = await api.getOrder(sp.orderId);
  if (o.status !== 'filled' && !DEAD.includes(o.status)) {
    journal(`Sell for ${p.contract} is still working at the broker. Checking again shortly.`);
    persist(dataDir, state, trades, null);
    return { closed: false, alerts };
  }
  // The order is finished. Book whatever sold.
  const got = Number(o.filled_qty) || 0;
  if (got > 0) {
    p.soldQty += got;
    p.soldProceeds += got * Number(o.filled_avg_price);
    state.cash += got * Number(o.filled_avg_price) * 100;
  }
  if (p.soldQty < p.qty) {
    const attempt = (sp.attempt ?? 1) + 1;
    p.sellPending = { reason: sp.reason, at: now.toISOString(), attempt, clientOrderId: cidFor(attempt), orderId: null, sent: false };
    persist(dataDir, state, trades, null);
    journal(`Sell for ${p.contract} came back ${o.status} with ${p.soldQty} of ${p.qty} sold. Trying again on the next check.`);
    return { closed: false, alerts };
  }

  const exitReason = sp.reason;
  const exitPrice = p.soldProceeds / p.soldQty;
  const pnl = (exitPrice - p.entryPrice) * 100 * p.qty;
  if (state.day) state.day.pnl += pnl;
  const { sellPending, soldQty, soldProceeds, ...clean } = p;
  trades.unshift({
    ...clean, exitTime: now.toISOString(), exitPrice, exitReason,
    pnl, pnlPct: ((exitPrice - p.entryPrice) / p.entryPrice) * 100,
  });
  journal(`Closed ${p.underlying} ${p.side.toUpperCase()} ${p.strike} at ${money(exitPrice)} — ${exitReason}. P&L ${pnl >= 0 ? '+' : '−'}${money(Math.abs(pnl))}.`);
  alerts.push(`${pnl >= 0 ? '🟢' : '🔴'} **CLOSED ${p.underlying} $${p.strike} ${p.side.toUpperCase()}** ${pnl >= 0 ? '+' : '−'}${money(Math.abs(pnl))}: in at ${money(p.entryPrice)}, out at ${money(exitPrice)} (${p.qty}×). ${exitReason}. Today ${state.day && state.day.pnl >= 0 ? '+' : '−'}${money(Math.abs(state.day?.pnl ?? 0))}, account ${money(state.cash)}.`);
  state.position = null;
  persist(dataDir, state, trades, null);
  return { closed: true, alerts };
}

// 30-second position check (v2): stop loss, take profit and end-of-day exit
// only. Entries and VWAP exits stay on completed 5-minute candles in run().
// Writes state files locally on a state change; GitHub commits stay batched
// to the 5-minute heartbeat in session.js — never one commit per check.
export async function monitorPosition({ api, now = new Date(), dataDir = path.join(ROOT, 'docs', 'data'),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), cfg = readJson(path.join(ROOT, 'config.json')) }) {
  const state = readJson(path.join(dataDir, 'state.json'), null);
  if (!state?.position) return { checked: false, alerts: [] };
  const trades = readJson(path.join(dataDir, 'trades.json'), []);
  const skips = readJson(path.join(dataDir, 'skips.json'), []);
  const journal = (msg) => {
    state.journal.unshift({ t: now.toISOString(), msg });
    state.journal = state.journal.slice(0, 150);
    console.log(msg);
  };
  const clock = await api.clock();
  if (!clock.is_open) return { checked: false, alerts: [] };
  const { minutes } = et(now);
  const minsToClose = clock.next_close ? (new Date(clock.next_close) - now) / 60000 : Infinity;
  const p = state.position;
  const symbols = [p.contract, ...skips.filter((x) => x.status === 'open' && x.contract).map((x) => x.contract.symbol)];
  const snaps = await api.optionSnapshots([...new Set(symbols)]);
  const mid = midOf(snaps[p.contract]);
  if (mid != null) p.lastMid = mid;
  // Shadow skips get the same price-only exits, exiting at the bid.
  const quotes = Object.fromEntries(Object.entries(snaps).map(([sym, sn]) =>
    [sym, { bid: sn?.latestQuote?.bp, ask: sn?.latestQuote?.ap, mid: midOf(sn) }]));
  const closedSkips = trackSkips(skips, quotes, null, now, minutes,
    { ...cfg, flattenAtMinutes: toMin(cfg.flattenAt) });
  const reason = minsToClose <= 15
    ? 'Market closing soon — flat before close'
    : exitCheck(p, p.lastMid ?? p.entryPrice, null, minutes, { ...cfg, flattenAtMinutes: toMin(cfg.flattenAt) });
  let alerts = [];
  let closed = false;
  if (reason || p.sellPending) {
    ({ closed, alerts } = await closePosition({
      api, state, trades, dataDir, reason: reason || p.sellPending.reason, now, sleep, journal }));
  }
  if (closed || closedSkips.length || reason) persist(dataDir, state, trades, skips);
  return { checked: true, closed, alerts };
}

export async function run({ api, now = new Date(), dataDir = path.join(ROOT, 'docs', 'data'), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), cfg = readJson(path.join(ROOT, 'config.json')) }) {
  const stateFile = path.join(dataDir, 'state.json');
  const tradesFile = path.join(dataDir, 'trades.json');
  const skipsFile = path.join(dataDir, 'skips.json');
  const state = readJson(stateFile, freshState(cfg));
  const trades = readJson(tradesFile, []);
  const skips = readJson(skipsFile, []);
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
  const doneBars = Object.fromEntries(cfg.watchlist.map((s) => [s,
    (allBars[s] || []).filter((b) => new Date(b.t).getTime() + 5 * 60 * 1000 <= now.getTime())]));
  const scans = cfg.watchlist.map((s) => analyze(s, doneBars[s], cfg));
  state.scans = scans;
  // Same candles under the OLD rules, for the shadow skip log.
  const oldCfg = cfgForRules(cfg, 'old');
  const oldScans = cfg.skipLogging ? cfg.watchlist.map((s) => analyze(s, doneBars[s], oldCfg)) : [];

  // 2. Manage the open position (VWAP exit lives here, on 5-minute candles;
  // stop/TP/EOD also get 30-second checks via monitorPosition).
  const hadPositionAtStart = !!state.position;
  if (state.position) {
    const p = state.position;
    const snap = (await api.optionSnapshots([p.contract]))[p.contract];
    const mid = midOf(snap);
    if (mid != null) p.lastMid = mid;
    const scan = scans.find((x) => x.symbol === p.underlying);
    const reason = nearClose
      ? 'Market closing soon — flat before close'
      : exitCheck(p, p.lastMid ?? p.entryPrice, scan, minutes, { ...cfg, flattenAtMinutes: toMin(cfg.flattenAt) });
    if (reason || p.sellPending) {
      const r = await closePosition({ api, state, trades, dataDir,
        reason: reason || p.sellPending.reason, now, sleep, journal });
      alerts.push(...r.alerts);
    }
  }

  // 3. Look for a new trade.
  const windowOpen = minutes >= toMin(cfg.noEntriesBefore) && minutes <= toMin(cfg.noEntriesAfter) && !lateDay;
  const signals = scans.filter((s) => s.decision !== 'none').sort((a, b) => b.score - a.score);
  let taken = null; // {symbol, side} actually bought this run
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
        const { pick, why, fallback } = await selectContract(api, sig, sig.decision, budget, today, cfg);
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
          version: cfg.rulesVersion || 'v2',
          contractFallback: !!fallback,
        };
        taken = { symbol: sig.symbol, side: sig.decision };
        persist(dataDir, state, trades, null); // remember the buy before anything else can fail
        journal(`Bought ${fill.qty}× ${sig.symbol} ${pick.strike} ${sig.decision.toUpperCase()} exp ${pick.expiration} at ${money(fill.price)} (${money(fill.price * 100 * fill.qty)}).${fallback ? ` Note: no ${cfg.preferredMinDaysToExpiry}-${cfg.preferredMaxDaysToExpiry} day contract fit, so this is a ${cfg.fallbackMinDaysToExpiry}-${cfg.fallbackMaxDaysToExpiry} day fallback.` : ''} Why: ${sig.reasons.join('; ')}.`);
        alerts.push(`🔵 **OPENED ${sig.symbol} $${pick.strike} ${sig.decision.toUpperCase()}** ${fill.qty}× at ${money(fill.price)} (${money(fill.price * 100 * fill.qty)}), expires ${pick.expiration}. Score ${sig.score}. Trade ${state.day.trades} of ${cfg.maxTradesPerDay} today. Why: ${sig.reasons.join('; ')}.`);
        break;
      }
    }
  }


  // 3b. Shadow log: setups that passed the OLD rules but were not taken.
  // Paper notes only: an error here is logged and must never disturb a real position.
  if (cfg.skipLogging) try {
    // Track open shadow positions with the same exits (enter ask, exit bid).
    const openSkips = skips.filter((x) => x.status === 'open' && x.contract);
    if (openSkips.length) {
      const snaps = await api.optionSnapshots([...new Set(openSkips.map((x) => x.contract.symbol))]);
      const quotes = Object.fromEntries(Object.entries(snaps).map(([sym, sn]) =>
        [sym, { bid: sn?.latestQuote?.bp, ask: sn?.latestQuote?.ap, mid: midOf(sn) }]));
      trackSkips(skips, quotes, Object.fromEntries(scans.map((x) => [x.symbol, x])),
        now, minutes, { ...cfg, flattenAtMinutes: toMin(cfg.flattenAt) });
    }
    const budget = Math.min(state.cash, state.cash * cfg.maxRiskPerTradePct);
    for (const old of oldScans.filter((x) => x.decision !== 'none')) {
      if (taken && taken.symbol === old.symbol && taken.side === old.decision) continue;
      const key = skipKey(today, old, old.decision);
      if (skips.some((x) => x.key === key)) continue; // never log the same setup twice
      const cur = scans.find((x) => x.symbol === old.symbol);
      const sideKey = old.decision === 'call' ? 'bull' : 'bear';
      let reason = null;
      if (hadPositionAtStart || state.position) reason = 'existing position open';
      else if (state.day.trades >= cfg.maxTradesPerDay) reason = `daily trade limit (${cfg.maxTradesPerDay})`;
      else if (state.day.pnl <= -cfg.dailyLossLimit) reason = `daily loss limit ($${cfg.dailyLossLimit})`;
      else if (minutes < toMin(cfg.noEntriesBefore) && minutes >= toMin(oldCfg.noEntriesBefore))
        reason = `v2: no entries before ${cfg.noEntriesBefore} ET`;
      else if (!windowOpen) reason = 'outside entry window';
      else if (cur.decision !== old.decision) {
        const c = cur[sideKey];
        if (!c.hasZone) reason = 'v2: no live first-tap same-day zone';
        else if (!c.trendOk) reason = 'v2: trend check failed';
        else if (c.score < cfg.minScore) reason = `v2: score ${c.score} below minScore ${cfg.minScore}`;
        else reason = 'v2: setup no longer qualifies';
      }
      if (!reason) continue; // qualifies under v2 too and nothing blocked it
      // The contract he would have bought under the old rules. Shadow only.
      const { pick, why } = await selectContract(api, old, old.decision, budget, today, oldCfg);
      const entry = {
        key, id: `skip-${today}-${old.symbol}-${old.decision}`,
        t: now.toISOString(), symbol: old.symbol, side: old.decision,
        reason, score: old.score, reasons: old.reasons,
        underlyingPrice: old.price,
        contract: pick ? { symbol: pick.symbol, strike: pick.strike, expiration: pick.expiration,
          ask: pick.ask, bid: pick.bid, delta: pick.delta ?? null } : null,
        contractNote: pick ? null : why,
        qty: pick ? Math.max(1, Math.floor(budget / (pick.ask * 100))) : 0,
        status: pick ? 'open' : 'no-contract',
        lastBid: pick?.bid ?? null,
      };
      if (addSkip(skips, entry)) {
        journal(`Shadow skip: ${old.symbol} ${old.decision} passed old rules (score ${old.score}) — blocked: ${reason}. Tracking on paper only, no order.`);
      }
    }
  } catch (e) { console.log(`Skip log error, ignored: ${e.message}`); }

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
  fs.writeFileSync(skipsFile, JSON.stringify(skips, null, 2));
  return { state, trades, skips, alerts };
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
