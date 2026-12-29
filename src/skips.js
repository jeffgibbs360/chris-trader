// Chris — shadow log of skipped setups (docs/data/skips.json).
// A setup that passed the OLD rules but was blocked by a new v2 rule, a trade
// limit, or an existing position is recorded with the reason and the contract
// Chris would have bought, then tracked with the same exits as a real trade:
// enter at the ask, exit at the bid. NEVER places orders. Each setup is
// logged once (deduped by key).

import { exitCheck } from './strategy.js';

export const skipKey = (date, scan, side) =>
  `${date}|${scan.symbol}|${side}|${(scan[side === 'call' ? 'bull' : 'bear'].zoneKeys || []).join(',')}`;

export function addSkip(skips, entry) {
  if (skips.some((s) => s.key === entry.key)) return false;
  skips.unshift(entry);
  return true;
}

// Advance every open shadow position one check. quotes: {contractSymbol: {bid, ask, mid}}
// scansBySymbol supplies VWAP for the 5-minute exit; pass null scans for
// price-only checks. Returns entries closed by this call.
export function trackSkips(skips, quotes, scansBySymbol, now, nowMinutes, cfg) {
  const closed = [];
  for (const s of skips) {
    if (s.status !== 'open' || !s.contract) continue;
    const q = quotes[s.contract.symbol];
    if (!q || !(q.bid > 0)) continue;
    s.lastBid = q.bid;
    const scan = scansBySymbol ? scansBySymbol[s.symbol] : null;
    const reason = exitCheck(
      { side: s.side, entryPrice: s.contract.ask }, q.bid, scan, nowMinutes, cfg);
    if (!reason) continue;
    s.status = 'closed';
    s.exitTime = now.toISOString();
    s.exitPrice = q.bid; // exit at the bid, like a real sale
    s.exitReason = reason;
    s.pnl = (q.bid - s.contract.ask) * 100 * s.qty;
    s.pnlPct = ((q.bid - s.contract.ask) / s.contract.ask) * 100;
    closed.push(s);
  }
  return closed;
}

export function skipSummary(skips) {
  const closed = skips.filter((s) => s.status === 'closed' && s.pnl != null);
  const wins = closed.filter((s) => s.pnl > 0).length;
  return {
    logged: skips.length,
    open: skips.filter((s) => s.status === 'open').length,
    closed: closed.length,
    wins,
    winRate: closed.length ? wins / closed.length : null,
    totalPnl: closed.reduce((a, s) => a + s.pnl, 0),
  };
}
