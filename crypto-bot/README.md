# CRYPTO Telegram Bot — notification test

This first deployment only checks the connection to Telegram. It does **not** scan markets or place trades.

## Vercel environment variables

Add these in Project → Settings → Environment Variables:

- `TELEGRAM_BOT_TOKEN` — the **new** token from BotFather. Never commit it to GitHub or paste it into chat.
- `TELEGRAM_CHAT_ID` — the private channel ID, e.g. `-100...`.
- `CRON_SECRET` — a long random secret used to protect the test endpoint. Generate one privately and keep it secret.

Enable the variables for Production (and Preview if needed), then redeploy.

## Test

Send a POST request to `/api/telegram-test` with header `x-setup-key` set to the exact value of `CRON_SECRET`.

Example (run locally in a terminal; do not put secrets into public messages):

```bash
curl -X POST "https://YOUR-PROJECT.vercel.app/api/telegram-test" \
  -H "x-setup-key: YOUR_CRON_SECRET"
```

A successful response is `{ "ok": true, "message": "Test message sent" }`.

Health check: `/api/health`.

## Safety

- No trading endpoints are included.
- No exchange API keys are required for this test.
- Never commit credentials to the repository.
