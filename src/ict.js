// Chris — price-action zones: fair value gaps, order blocks, breaker blocks, opening gaps.
// Every zone is {kind, dir: 'bull'|'bear', top, bottom, formedAt (bar index), label}.

const isBull = (b) => b.c > b.o;
const isBear = (b) => b.c < b.o;

// Fair value gap: a 3-candle imbalance where candle 1 and candle 3 don't overlap.
export function findFVGs(bars) {
  const out = [];
  for (let i = 2; i < bars.length; i++) {
    const a = bars[i - 2];
    const c = bars[i];
    if (a.h < c.l) out.push({ kind: 'FVG', dir: 'bull', top: c.l, bottom: a.h, formedAt: i });
    if (a.l > c.h) out.push({ kind: 'FVG', dir: 'bear', top: a.l, bottom: c.h, formedAt: i });
  }
  return out;
}

// Order block: the last opposite candle before a displacement move that
// leaves an FVG and closes beyond that candle's range within 3 bars.
export function findOrderBlocks(bars, fvgs = findFVGs(bars)) {
  const out = [];
  for (let j = 0; j < bars.length - 2; j++) {
    const ob = bars[j];
    for (const dir of ['bull', 'bear']) {
      if (dir === 'bull' && !isBear(ob)) continue;
      if (dir === 'bear' && !isBull(ob)) continue;
      const fvg = fvgs.find((f) => f.dir === dir && f.formedAt >= j + 2 && f.formedAt <= j + 3);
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
export function findBreakers(bars, obs) {
  const out = [];
  for (const ob of obs) {
    for (let k = ob.formedAt + 1; k < bars.length; k++) {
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

export function allZones(bars) {
  const fvgs = findFVGs(bars);
  const obs = findOrderBlocks(bars, fvgs);
  const breakers = findBreakers(bars, obs);
  return [...fvgs, ...obs, ...breakers];
}
