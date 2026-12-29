// Chris — a full trading session. One start keeps him checking every 5 minutes until the close.
// Started early, he waits for the open. GitHub stops any job at 6 hours and the trading day is 6.5,
// so before that limit he saves, asks GitHub for a fresh run, and that run picks up where he left off.

import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { alpaca } from './alpaca.js';
import { run, monitorPosition } from './chris.js';
import { notifier } from './notify.js';

const MIN = 60 * 1000;
export const LIMITS = {
  maxSessionMs: 330 * MIN,   // hand off after 5.5 hours
  maxWaitMs: 5 * 60 * MIN,   // woken earlier than this before the open → go back to sleep
  beatMs: 5 * MIN,
  monitorMs: 30 * 1000, // v2: 30-second position price checks between beats
  barLagMs: 15 * 1000,       // let the 5-minute candle finish publishing
  maxFailures: 15,           // retried once a minute; 15 errors in a row → stop loudly
};

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Next check: just after the next 5-minute candle closes.
export const nextBeat = (t, l = LIMITS) => Math.floor((t - l.barLagMs) / l.beatMs + 1) * l.beatMs + l.barLagMs;

export async function session({ api, beat, save, handoff, notify = async () => {}, monitor = null, nowMs = Date.now, sleep = realSleep, limits = LIMITS, log = console.log }) {
  const started = nowMs();
  let failures = 0;
  let beats = 0;
  await notify([]); // sets up the alert thread the first time

  while (true) {
    let wakeAt;
    let alerts = [];
    try {
      const clock = await api.clock();
      if (clock.is_open) {
        alerts = (await beat(new Date(nowMs())))?.alerts ?? [];
        beats++;
        wakeAt = nextBeat(nowMs(), limits);
      } else {
        const open = new Date(clock.next_open).getTime();
        const wait = open - nowMs();
        if (!(wait <= limits.maxWaitMs)) {
          log(`Market closed. Next open ${clock.next_open}. Chris is resting.`);
          await save();
          return { reason: 'closed', beats };
        }
        log(`Market opens in ${Math.round(wait / MIN)} min. Chris is up and waiting.`);
        wakeAt = Math.max(open + limits.barLagMs, nowMs() + 5000);
      }
      failures = 0;
    } catch (e) {
      failures++;
      log(`Check failed (${failures} in a row): ${e.message}`);
      if (failures >= limits.maxFailures) { await save(); throw e; }
      wakeAt = nowMs() + MIN;
    }
    await save();
    await notify(alerts); // also retries anything unsent

    if (wakeAt >= started + limits.maxSessionMs) {
      log('Near GitHub\'s time limit. Handing off to a fresh run.');
      await handoff();
      return { reason: 'handoff', beats };
    }
    // Wait for the next 5-minute beat, checking an open position's price
    // every 30 seconds (stop / take-profit / end-of-day only). Monitor checks
    // never commit to GitHub; save() above batches state to the beat cadence.
    while (nowMs() < wakeAt) {
      await sleep(Math.min(limits.monitorMs, Math.max(0, wakeAt - nowMs())));
      if (monitor && nowMs() < wakeAt) {
        try {
          const m = await monitor(new Date(nowMs()));
          if (m?.alerts?.length) await notify(m.alerts);
        } catch (e) { log(`Position check failed, will retry: ${e.message}`); }
      }
    }
  }
}

// ---------- GitHub Actions entry ----------
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });

// Commit and push the journal. A failed push is retried on the next check; it never stops trading.
export function saveJournal(log = console.log) {
  try {
    git('add', 'docs/data');
    try { git('diff', '--cached', '--quiet'); } catch {
      git('commit', '-m', `Chris update ${new Date().toISOString().slice(11, 16)}`);
    }
    if (git('rev-list', '--count', 'origin/main..HEAD').trim() === '0') return true;
    try { git('push', 'origin', 'HEAD:main'); } catch {
      try { git('pull', '--rebase', 'origin', 'main'); } catch (e) {
        try { git('rebase', '--abort'); } catch { /* no rebase in progress */ }
        throw e;
      }
      git('push', 'origin', 'HEAD:main');
    }
    return true;
  } catch (e) {
    log(`Couldn't save the journal yet, will retry: ${String(e.stderr || e.message).slice(0, 300)}`);
    return false;
  }
}

async function requestNextRun() {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/chris.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
    body: JSON.stringify({ ref: 'main' }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Handoff failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ALPACA_KEY_ID: keyId, ALPACA_SECRET_KEY: secret } = process.env;
  if (!keyId || !secret) {
    console.error('Missing ALPACA_KEY_ID / ALPACA_SECRET_KEY secrets.');
    process.exit(1);
  }
  const api = alpaca({ keyId, secret });
  const alertsTo = notifier({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  session({ api, beat: (now) => run({ api, now }), monitor: (now) => monitorPosition({ api, now }), save: async () => saveJournal(), handoff: requestNextRun, notify: alertsTo.send })
    .then((r) => console.log(`Session over: ${r.reason}, ${r.beats} checks.`))
    .catch((e) => { console.error(e); process.exit(1); });
}
