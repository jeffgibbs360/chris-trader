// Chris — price-action zones: fair value gaps, order blocks, breaker blocks, opening gaps.
// Every zone is {kind, dir: 'bull'|'bear', top, bottom, formedAt (bar index), label}.
//
// v2: with sameDayOnly, all 3 candles of an FVG must be from the same trading
// day, and order blocks / breakers built from those gaps must also be formed
// entirely within one trading day. The separate opening-gap signal is
// unaffected. Old rules pass sameDayOnly:false.

import { et } from './time.js';

const isBull = (b) => b.c > b.o;
const isBear = (b) => b.c < b.o;
const dayOf = (b) => et(b.t).date;
const sameDay = (bars, idxs) => idxs.every((i) => dayOf(bars[i]) === dayOf(bars[idxs[0]]));

// Fair value gap: a 3-candle imbalance where candle 1 and candle 3 don't overlap.
export function findFVGs(bars, { sameDayOnly = false } = {}) {
  const out = [];
  for (let i = 2; i < bars.length; i++) {
    if (sameDayOnly && !sameDay(bars, [i - 2, i - 1, i])) continue;
    const a = bars[i - 2];
    const c = bars[i];
    if (a.h < c.l) out.push({ kind: 'FVG', dir: 'bull', top: c.l, bottom: a.h, formedAt: i });
    if (a.l > c.h) out.push({ kind: 'FVG', dir: 'bear', top: a.l, bottom: c.h, formedAt: i });
  }
  return out;
}

// Order block: the last opposite candle before a displacement move that
// leaves an FVG and closes beyond that candle's range within 3 bars.
export function findOrderBlocks(bars, fvgs, { sameDayOnly = false } = {}) {
  fvgs ??= findFVGs(bars, { sameDayOnly });
  const fvgAt = new Map(); // `${dir}@${formedAt}` -> first FVG there
  for (const f of fvgs) { const k = `${f.dir}@${f.formedAt}`; if (!fvgAt.has(k)) fvgAt.set(k, f); }
  const out = [];
  for (let j = 0; j < bars.length - 2; j++) {
    const ob = bars[j];
    for (const dir of ['bull', 'bear']) {
      if (dir === 'bull' && !isBear(ob)) continue;
      if (dir === 'bear' && !isBull(ob)) continue;
      let fvg = null;
      for (let at = j + 2; at <= j + 3 && !fvg; at++) {
        const f = fvgAt.get(`${dir}@${at}`);
        // v2: the OB candle and the whole gap it is built from share one day.
        if (f && (!sameDayOnly || sameDay(bars, [j, at - 2, at - 1, at]))) fvg = f;
      }
      if (!fvg) continue;
      const after = bars.slice(j + 1, j + 4);
      const displaced = dir === 'bull'
        ? after.some((b) => b.c > ob.h)
        : after.some((b) => b.c < ob.l);
      if (!displaced) continue;
      out.push({ kind: 'OB', dir, top: ob.h, bottom: ob.l, formedAt: fvg.formedAt, obIndex: j });
    }
  }
  return out;
}

// Breaker block: an order block that price closed straight through.
// A failed bullish OB becomes bearish resistance, and the reverse.
export function findBreakers(bars, obs, { sameDayOnly = false } = {}) {
  const out = [];
  for (const ob of obs) {
    for (let k = ob.formedAt + 1; k < bars.length; k++) {
      // v2: the candle that breaks the block must be on the same trading day
      // the block formed; a later day's break does not create a v2 breaker.
      if (sameDayOnly && dayOf(bars[k]) !== dayOf(bars[ob.formedAt])) break;
      const b = bars[k];
      if (ob.dir === 'bull' && b.c < ob.bottom) {
        out.push({ kind: 'Breaker', dir: 'bear', top: ob.top, bottom: ob.bottom, formedAt: k });
        break;
      }
      if (ob.dir === 'bear' && b.c > ob.top) {
        out.push({ kind: 'Breaker', dir: 'bull', top: ob.top, bottom: ob.bottom, formedAt: k });
        break;
      }
    }
  }
  return out;
}

// A zone is still "live" if no candle after it formed (before `uptoIdx`)
// closed all the way through it on the wrong side.
export function isLive(zone, bars, uptoIdx) {
  for (let k = zone.formedAt + 1; k < uptoIdx; k++) {
    const b = bars[k];
    if (zone.dir === 'bull' && b.c < zone.bottom) return false;
    if (zone.dir === 'bear' && b.c > zone.top) return false;
  }
  return true;
}

// Has price already traded into this zone on an earlier candle (after it
// formed, before `uptoIdx`)? v2 only uses a zone on its first tap.
export function tappedBefore(zone, bars, uptoIdx) {
  for (let k = zone.formedAt + 1; k < uptoIdx; k++) {
    if (bars[k].l <= zone.top && bars[k].h >= zone.bottom) return true;
  }
  return false;
}

// Keyed by candle time, not position in the list: the history window slides
// every check, so a position would give the same zone a new name each time.
export const zoneKey = (z, bars) => `${z.kind}:${z.dir}:${z.bottom.toFixed(2)}-${z.top.toFixed(2)}@${bars[z.formedAt].t}`;

// Opening gap between the previous session close and today's open.
export function openingGap(prevClose, todayOpen, sessionBars) {
  if (prevClose == null || todayOpen == null) return null;
  const size = todayOpen - prevClose;
  if (Math.abs(size) / prevClose < 0.001) return null; // under 0.1% isn't a real gap
  const dir = size > 0 ? 'up' : 'down';
  const filled = dir === 'up'
    ? sessionBars.some((b) => b.l <= prevClose)
    : sessionBars.some((b) => b.h >= prevClose);
  return { dir, prevClose, open: todayOpen, sizePct: (size / prevClose) * 100, filled };
}

export function allZones(bars, opts = {}) {
  const fvgs = findFVGs(bars, opts);
  const obs = findOrderBlocks(bars, fvgs, opts);
  const breakers = findBreakers(bars, obs, opts);
  return [...fvgs, ...obs, ...breakers];
}
