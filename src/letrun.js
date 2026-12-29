// Chris — research: same entries, but let strong winners run instead of selling
// at +50%. Backtest only; never places orders or changes live rules.

import fs from 'node:fs';
import { alpaca } from './alpaca.js';
import { simulate } from './backtest.js';
import { cfgForRules } from './strategy.js';
import { line, optionPrices } from './deepdive.js';
import { isRegular } from './time.js';

export const VARIANTS = [
  ['sell at +50% (as he was)', null],
  ['strong: hold, trail 30%', { mode: 'strength', trigger: 0.5, giveBack: 0.3 }],
  ['strong: hold, trail 20%', { mode: 'strength', trigger: 0.5, giveBack: 0.2 }],
  ['always run, trail 30% from +50%', { mode: 'trail', trigger: 0.5, giveBack: 0.3 }],
  ['always run, trail 25% from +30%', { mode: 'trail', trigger: 0.3, giveBack: 0.25 }],
  ['no target, no trail', { mode: 'nocap', trigger: Infinity, giveBack: 0 }],
];

export async function letRun({ api, cfg, start, log = console.log }) {
  const raw = await api.bars(cfg.watchlist, start);
  const bars = Object.fromEntries(cfg.watchlist.map((s) => [s, raw[s].filter((b) => isRegular(b.t))]));
  const times = cfg.watchlist.flatMap((s) => bars[s].map((b) => b.t)).sort();
  const split = new Date(+new Date(times[0]) + (new Date(times.at(-1)) - new Date(times[0])) * 2 / 3).toISOString();
  const counts = { failed: 0 }; const prices = optionPrices(api, counts);
  const out = [`LET WINNERS RUN  ${times[0].slice(0, 10)} to ${times.at(-1).slice(0, 10)}, check period from ${split.slice(0, 10)}, fresh $${cfg.startingCash} per trade`];
  let real = 0; let all = 0;
  for (const [name, which] of [['OLD RULES', 'old'], ['V2 RULES', 'new']]) {
    const cache = new Map(); out.push('', name);
    for (const [label, runner] of VARIANTS) {
      const { trades } = await simulate(bars, { ...cfgForRules(cfg, which), runner }, { priceProvider: prices(0.02), halfSpread: 0.02, fixedCash: true, scanCache: cache });
      log(`${name}: ${label} done`);
      const w = trades.filter((t) => t.pnl > 0).map((t) => t.pnlPct); const l = trades.filter((t) => t.pnl <= 0).map((t) => t.pnlPct);
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
      out.push(line(label, trades), line('   first two thirds', trades.filter((t) => t.entryTime < split)), line('   check period', trades.filter((t) => t.entryTime >= split)),
        `   avg win +${avg(w).toFixed(0)}%  avg loss ${avg(l).toFixed(0)}%  biggest win +${Math.max(0, ...w).toFixed(0)}%  wins over +50%: ${w.filter((x) => x > 50).length}, over +100%: ${w.filter((x) => x > 100).length}  exits ${JSON.stringify(trades.reduce((m, t) => { const k = t.exitReason.split(' ')[0]; m[k] = (m[k] || 0) + 1; return m; }, {}))}`);
      real += trades.filter((t) => t.priceSource === 'REAL').length; all += trades.length;
    }
  }
  out.push('', `Real option prices on ${real} of ${all} trades. Failed lookups: ${counts.failed}.`);
  return out.join('\n');
}

if (process.argv[1]?.endsWith('letrun.js')) {
  const { ALPACA_KEY_ID: keyId, ALPACA_SECRET_KEY: secret } = process.env;
  const cfg = JSON.parse(fs.readFileSync('config.json', 'utf8'));
  letRun({ api: alpaca({ keyId, secret }), cfg, start: new Date(Date.now() - 24 * 30.44 * 86400000).toISOString() })
    .then((t) => console.log(`\n${t}\nEND`)).catch((e) => { console.error(e); process.exit(1); });
}
