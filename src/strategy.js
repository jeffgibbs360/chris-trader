// Chris — the brain. Looks at completed 5-minute bars and decides whether
// there's a call (long) or put (short) setup right now, and explains why.
//
// CORE RULE: Chris never has to trade. "none" is the default answer and the
// most common one. There is no daily trade quota, no minimum number of trades,
// and nothing loosens the rules if a day goes by quietly. A zero-trade day
// because nothing set up is a correct outcome, not a failure.

import { sessionVwap, bollinger } from './indicators.js';
import { allZones, isLive, openingGap, tappedBefore, zoneKey } from './ict.js';
import { et, isRegular } from './time.js';

const ZONE_POINTS = { OB: 2, Breaker: 2, FVG: 1 };

// The live config is v2. `oldRules` in config.json holds the v1 overrides so
// skip-logging and the backtest can score the exact same code both ways.
export function cfgForRules(cfg, which = 'new') {
  if (which !== 'old') return cfg;
  const { oldRules, ...rest } = cfg;
  return { ...rest, ...(oldRules || {}) };
}

const sma = (closes, endIdx, period) => {
  if (endIdx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += closes[i];
  return sum / period;
};
const fmt = (n) => Number(n).toFixed(2);

export function analyze(symbol, rawBars, cfg) {
  const bars = rawBars.filter((b) => isRegular(b.t));
  if (bars.length < 25) return { symbol, decision: 'none', reasons: ['Not enough data yet'], score: 0 };

  const lastIdx = bars.length - 1;
  const last = bars[lastIdx];
  const today = et(last.t).date;
  const sessionStart = bars.findIndex((b) => et(b.t).date === today);
  const session = bars.slice(sessionStart);
  const prevClose = sessionStart > 0 ? bars[sessionStart - 1].c : null;

  const vwap = sessionVwap(session).at(-1);
  const bb = bollinger(bars.map((b) => b.c), cfg.bbPeriod, cfg.bbStdDev)[lastIdx];
  const gap = openingGap(prevClose, session[0]?.o, session);

  // Zones from yesterday + today that formed before this candle and are still live.
  const lookbackStart = Math.max(0, lastIdx - cfg.zoneLookbackBars);
  const zones = allZones(bars, { sameDayOnly: !!cfg.sameDayZonesOnly }).filter(
    (z) => z.formedAt >= lookbackStart && z.formedAt < lastIdx && isLive(z, bars, lastIdx),
  );

  // v2 trend check: 20-bar average now vs 6 bars ago.
  const closes = bars.map((b) => b.c);
  const tc = cfg.trendCheck || {};
  const maNow = sma(closes, lastIdx, tc.period || 20);
  const maThen = sma(closes, lastIdx - (tc.lookbackBars || 6), tc.period || 20);
  const trend = { maNow, maThen, rising: maNow != null && maThen != null && maNow > maThen,
    falling: maNow != null && maThen != null && maNow < maThen };

  const tested = (z) => last.l <= z.top && last.h >= z.bottom; // this candle traded into the zone
  const sides = {};
  for (const dir of ['bull', 'bear']) {
    const reasons = [];
    let score = 0;
    // v2: a zone counts only on its first tap after it forms.
    const hits = zones.filter((z) => z.dir === dir && tested(z)
      && (!cfg.firstTapOnly || !tappedBefore(z, bars, lastIdx)));
    const used = new Set();
    for (const z of hits) {
      if (used.has(z.kind)) continue; // count each zone type once
      used.add(z.kind);
      score += ZONE_POINTS[z.kind];
      reasons.push(`Tapped ${dir === 'bull' ? 'bullish' : 'bearish'} ${z.kind} ${fmt(z.bottom)}–${fmt(z.top)}`);
    }
    const vwapOk = dir === 'bull' ? last.c > vwap : last.c < vwap;
    if (vwapOk) { score += 1; reasons.push(`${dir === 'bull' ? 'Above' : 'Below'} VWAP ${fmt(vwap)}`); }

    const reaction = dir === 'bull' ? last.c > last.o : last.c < last.o;
    if (reaction) { score += 1; reasons.push(`${dir === 'bull' ? 'Bullish' : 'Bearish'} reaction candle`); }

    if (bb) {
      if (dir === 'bull') {
        if (last.l <= bb.lower && (!cfg.bbBounceRequiresCloseBackInside || last.c > bb.lower)) { score += 1; reasons.push(`Bounced off lower Bollinger ${fmt(bb.lower)}`); }
        else if (last.l <= bb.mid && last.c > bb.mid) { score += 1; reasons.push(`Reclaimed Bollinger mid ${fmt(bb.mid)}`); }
        if (last.c > bb.upper) { score -= 2; reasons.push('Overextended above upper band (−2)'); }
      } else {
        if (last.h >= bb.upper && (!cfg.bbBounceRequiresCloseBackInside || last.c < bb.upper)) { score += 1; reasons.push(`Rejected upper Bollinger ${fmt(bb.upper)}`); }
        else if (last.h >= bb.mid && last.c < bb.mid) { score += 1; reasons.push(`Lost Bollinger mid ${fmt(bb.mid)}`); }
        if (last.c < bb.lower) { score -= 2; reasons.push('Overextended below lower band (−2)'); }
      }
    }

    if (gap && !gap.filled) {
      // An unfilled gap is a magnet: price tends to want to fill it.
      if (dir === 'bull' && gap.dir === 'down') { score += 1; reasons.push(`Unfilled gap above, target ${fmt(gap.prevClose)}`); }
      if (dir === 'bear' && gap.dir === 'up') { score += 1; reasons.push(`Unfilled gap below, target ${fmt(gap.prevClose)}`); }
    }

    const trendOk = !tc.enabled || (dir === 'bull' ? trend.rising : trend.falling);
    if (tc.enabled && trendOk) reasons.push(`${dir === 'bull' ? 'Rising' : 'Falling'} ${tc.period || 20}-bar average`);
    sides[dir] = { score, reasons, hasZone: hits.length > 0, vwapOk, reaction, trendOk,
      zoneKeys: hits.map((z) => zoneKey(z, bars)) };
  }

  const qualifies = (s) => s.hasZone && s.vwapOk && s.reaction && s.trendOk && s.score >= cfg.minScore;
  let decision = 'none';
  let pick = sides.bull.score >= sides.bear.score ? sides.bull : sides.bear;
  if (qualifies(sides.bull) && (!qualifies(sides.bear) || sides.bull.score >= sides.bear.score)) {
    decision = 'call'; pick = sides.bull;
  } else if (qualifies(sides.bear)) {
    decision = 'put'; pick = sides.bear;
  }

  return {
    symbol,
    time: last.t,
    price: last.c,
    vwap,
    bb,
    gap,
    liveZones: zones.length,
    trend,
    bull: sides.bull,
    bear: sides.bear,
    decision,
    score: pick.score,
    reasons: pick.reasons,
  };
}

// Should Chris close the open position? Returns a reason string or null.
// `scan` may be null for the 30-second price checks: stop / take-profit /
// end-of-day only. VWAP exits stay on completed 5-minute candles.
export function exitCheck(position, optionMid, scan, nowMinutes, cfg) {
  const change = (optionMid - position.entryPrice) / position.entryPrice;
  if (change >= cfg.takeProfitPct) return `Take profit +${(change * 100).toFixed(0)}%`;
  if (change <= -cfg.stopLossPct) return `Stop loss ${(change * 100).toFixed(0)}%`;
  if (nowMinutes >= cfg.flattenAtMinutes) return 'End of day — flat before close';
  if (scan && scan.vwap) {
    const buf = scan.vwap * (cfg.vwapExitBufferPct ?? 0);
    if (position.side === 'call' && scan.price < scan.vwap - buf) return `Lost VWAP (${fmt(scan.price)} < ${fmt(scan.vwap)})`;
    if (position.side === 'put' && scan.price > scan.vwap + buf) return `Reclaimed VWAP (${fmt(scan.price)} > ${fmt(scan.vwap)})`;
  }
  return null;
}
