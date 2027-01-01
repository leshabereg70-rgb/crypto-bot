# CRYPTO autonomous analyst worker

Always-on Node.js worker for Bybit USDT linear perpetual market analysis. It sends research signals to Telegram and automatically records every published signal, independently of whether the user enters a trade. **The worker does not place orders or manage exchange positions.**

## Runtime

- Node.js 20+
- Start command: `node worker/agent.js`
- Docker: repository `Dockerfile`
- Deploy as an always-on service, not as a short-lived serverless function.
- Attach persistent storage and set `JOURNAL_PATH=/data/signals.jsonl`.

## Required environment variables

- `OPENAI_API_KEY`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

Optional:

- `OPENAI_MODEL` (default: `gpt-4.1-mini`)
- `SCAN_INTERVAL_MS` (default: `300000`, five minutes)
- `TRACK_INTERVAL_MS` (default: `30000`, 30 seconds; minimum 15 seconds)
- `ACCOUNT_BALANCE_USD` (default: `1000`, reference balance used for position sizing)
- `RISK_PER_TRADE_PCT` (default: `0.5`, percent of reference balance risked at the stop)
- `JOURNAL_PATH` (default: `./data/signals.jsonl`)

Do not commit secrets to this repository.

## Signal publication gates

The scanner ranks the top 200 Bybit USDT tickers by turnover and deeply analyzes the top 12 using closed 15m and 1h candles. After the model responds, it fetches a fresh Bybit ticker snapshot before considering publication.

A signal is rejected unless all of these checks pass:

- Bybit quote age is no more than 30 seconds at validation.
- The instrument exists in the current candidate set; spread is at most 0.3%.
- Entry, stop and target are positive and ordered correctly for LONG/SHORT.
- Entry zone width is at most 0.75%; current price is no more than 1.5% away from the zone.
- Independently recalculated reward/risk is at least 1:2.
- Score is 7–10, leverage is 1–3x, and at least three technical confirmations are independently supported by the supplied Bybit indicators.
- No duplicate direction for the same symbol within 60 minutes; no more than three pending/active signals at once.

The model cannot override these checks. An invalid or stale setup is not published. Telegram sizing uses the worse edge of the entry range, calculates notional from the configured reference balance and risk percentage, and divides by signal leverage to estimate required margin. Quantity must be rounded down to the instrument's Bybit lot step; fees, funding and slippage are not included in the estimate.

## Outcome ledger

Each published signal gets a stable ID and is appended to `signals.jsonl`. A separate tracking loop monitors open signals using Bybit 1m candles:

- `PENDING_ENTRY`: entry zone has not been reached; expires after 60 minutes.
- `ACTIVE`: the entry zone has been touched; monitor for TP or SL.
- `TP_HIT` / `SL_HIT`: resolved win/loss.
- `CANCELLED`: before activation, price moved more than 1.5% away from the entry zone; the worker does not chase price.
- `EXPIRED`: entry zone was not reached within 60 minutes.
- `AMBIGUOUS`: entry/TP/SL ordering cannot be established because relevant levels were touched in the same 1m candle.

The tracker never assumes a favourable order when a one-minute candle touches multiple levels. Such cases are separated from the win-rate denominator. Outcome notifications are sent to Telegram. Current counters, including cancellations, are written to `signals.jsonl.stats.json`.

The JSONL file is append-only: signal records are preserved and status changes are added as separate `signal_update` events. Old records are replayed on restart. This journal measures **signal performance**, not the user's personal executions or P&L.

## Operational safety

- No Bybit private trading endpoints are used.
- No orders are created, cancelled, or modified.
- Outcome tracking is a candle-based signal evaluation, not an exchange fill record. A touch of the entry zone is treated as a hypothetical signal activation; real fills, fees, funding, slippage, and user execution are not represented.
- Same-candle ambiguity is not counted as either a win or a loss.
- Keep the service attached to persistent storage; without it, the journal and deduplication history can be lost on redeploy.
