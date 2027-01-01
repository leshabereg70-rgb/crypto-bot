# CRYPTO autonomous analyst worker

This is a separate, always-on Node.js worker. It does not place orders. It scans Bybit USDT linear perpetuals, asks the OpenAI API to assess filtered market data, sends qualifying signals to Telegram, and appends each sent signal to a JSONL journal.

## Runtime
- Node.js 20+
- Start command: `node worker/agent.js`
- Docker: use the repository Dockerfile
- Keep the service running continuously (do not deploy as a short-lived serverless function).
- Attach a persistent volume and set `JOURNAL_PATH=/data/signals.jsonl`; otherwise local journal data can be lost on restart/redeploy.

## Required environment variables
- `OPENAI_API_KEY`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

Optional:
- `OPENAI_MODEL` (default: `gpt-4.1-mini`)
- `SCAN_INTERVAL_MS` (default: 300000; five minutes)
- `JOURNAL_PATH` (default: `./data/signals.jsonl`)

Do not commit secrets to this repository.

## Important
- No exchange order endpoints are used; no real trades are placed.
- A Telegram message is a research signal, not an instruction to enter.
- This first worker version logs sent signals. Outcome tracking (TP/SL/cancelled) and performance statistics must be added before treating the journal as a complete signal-performance ledger.
- The worker must be deployed to an always-on service with persistent storage. A Vercel serverless deployment does not keep this process alive.
