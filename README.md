# Chris — AI Options Paper Trader

Chris is an AI trading agent that paper trades SPY, QQQ and IWM options with a simulated **$1,000** account. Every 5 minutes during market hours he reads the chart, looks for setups, and explains every trade in plain English on his dashboard.

> **Paper trading only.** Chris is hard-wired to Alpaca's *paper* API. No real money is ever involved.

## Chris never has to trade

**No setup, no trade.** Chris has no daily quota and no minimum number of trades. His rules don't loosen when a day is slow. If nothing scores high enough and passes every check, he stays in cash all day, which is the correct result. His journal notes those days ("No trades today… sitting out is part of the plan"). The max of 3 trades a day is a ceiling, not a target.

## How Chris thinks

On each completed 5-minute candle, for each ticker, Chris finds:

| Signal | What it is | Points |
|---|---|---|
| **Order block** | Last opposite candle before a move that broke its range and left an FVG | +2 |
| **Breaker block** | An order block price closed straight through, which flips it to the other side | +2 |
| **Fair value gap** | 3-candle imbalance (candle 1 and 3 don't overlap) | +1 |
| **VWAP** | Price on the right side of session VWAP (**required**) | +1 |
| **Reaction candle** | Candle closes in the trade direction (**required**) | +1 |
| **Bollinger Bands (20, 2)** | Bounce off the outer band or reclaim of the mid band | +1 |
| | Already stretched past the outer band | −2 |
| **Opening gap** | Unfilled gap in the trade direction, used as a magnet target | +1 |

**Entry:** price taps a live zone, plus VWAP and a reaction candle, with a score of **5 or more** (v2). A bullish setup buys a **call** and a bearish setup buys a **put**.

**Contract (v2):** prefer 3–7 days to expiry with delta at least 0.30 (near 0.40), bid/ask spread under 15%, cost at most 40% of cash. If no 3–7 day contract fits, fall back to 1–2 days with the same delta floor and note it in the journal; if nothing fits, skip the trade.

**Exit (first one that hits):** +50% take profit · −30% stop · price crosses back through VWAP · 3:45 ET (always flat overnight).

**Guardrails:** 1 position at a time · max 3 trades/day · stops for the day after −$100 · no entries before 9:45 or after 3:15 ET.

**v2 rules:** a Bollinger bounce only counts if the candle touches the outer band *and closes back inside it*; all 3 candles of a fair value gap (and order blocks/breakers built from gaps) must be from the same trading day; each zone is used only on its first tap; calls require the 20-bar average to be higher than 6 bars ago (puts: lower). While a position is open its price is checked every 30 seconds for stop/take-profit/end-of-day (entries and VWAP exits stay on completed 5-minute candles), and a persisted guard plus a deterministic order ID prevent duplicate sell orders. New trades are tagged `v2`.

**Shadow skip log:** setups that passed the old rules but were blocked by a v2 rule, a trade limit, or an open position are recorded in `docs/data/skips.json` with the reason and the contract Chris would have bought, then tracked with the same exits (enter at ask, exit at bid). No orders are ever placed for these. The dashboard shows taken vs skipped results.

You can change any of these in `config.json`.

## Setup (about 15 minutes, all from your phone)

1. **Alpaca paper account.** Sign up free at alpaca.markets. In the dashboard, switch to **Paper Trading**, then open **API Keys → Generate**. Copy the Key ID and Secret. (Your Alpaca paper account shows $100k. Ignore it, because Chris keeps his own $1,000 ledger.)
2. **GitHub repo.** Create a new repo named `chris-trader` and upload every file from this folder, keeping the folders (`src/`, `docs/`, `.github/workflows/`, `test/`).
3. **Secrets.** In the repo, go to **Settings → Secrets and variables → Actions → New repository secret** and add:
   - `ALPACA_KEY_ID`
   - `ALPACA_SECRET_KEY`
4. **Let Chris save his journal.** Go to **Settings → Actions → General → Workflow permissions** and choose **Read and write**.
5. **Dashboard.** Go to **Settings → Pages**, choose Deploy from branch `main`, folder `/docs`. Your dashboard will be at `https://<you>.github.io/chris-trader/`. Add it to your home screen.
6. **First test.** Open **Actions → Chris heartbeat → Run workflow**. During market hours he'll scan and journal. When the market is closed he logs "resting".

Want a preview before Monday? Open the dashboard with `?demo` on the end. It shows a simulated week of made-up random-walk prices, not real market data.

## Files

- `src/strategy.js`: Chris's brain (scoring + exits; old v1 rules selectable via `oldRules` in config)
- `src/skips.js`: shadow log of skipped setups
- `src/backtest.js` + `src/pricing.js`: old-vs-new backtest (manual GitHub Action **Chris backtest**, or `npm run backtest`)
- `src/ict.js`: order blocks, FVGs, breakers, gaps
- `src/indicators.js`: VWAP, Bollinger Bands
- `src/session.js`: keeps Chris running from open to close
- `src/notify.js`: trade alerts, posted to a GitHub issue that tags you
- `src/chris.js`: one heartbeat (read market → manage position → maybe trade → save)
- `src/alpaca.js`: paper API client
- `docs/`: dashboard (GitHub Pages)
- `test/run-tests.js`: offline tests with a fake market (`npm test`)

## Backtest

**Actions → Chris backtest (old vs new rules) → Run workflow** runs a deep backtest over the number of months you enter (6 or more). It reuses the live strategy code with no future data, sizes every trade from a fresh account, and splits results by rule set, start time, ticker, side, setup and score, with the last third of the period held back as a check. It also measures whether the signals point the right way before any option costs. Prices come from real option candles where available and model estimates otherwise. It never places orders or changes the live rules.

## Notes

- Free Alpaca data uses the IEX feed, so volume is a slice of the whole market. VWAP is a close approximation, not exact.
- GitHub's scheduler can run hours late or skip runs. Chris only needs one wake-up a day: he waits for the open, checks every 5 minutes until the close, and hands off to a fresh run before GitHub's 6-hour job limit.
- To wake him yourself, open **Actions → Chris heartbeat → Run workflow** in the 5 hours before the open. Extra wake-ups queue as backups, and older queued ones show as "cancelled". That's normal.
- One week of results is a small sample. Treat it as a test of whether Chris works, not proof that the strategy works.
