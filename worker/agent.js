const fs = require("node:fs");
const path = require("node:path");

const BYBIT = "https://api.bybit.com";
const INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS || 300000);
const TOP_N = 12;
const JOURNAL = process.env.JOURNAL_PATH || path.join(process.cwd(), "data", "signals.jsonl");
// Position sizing defaults to the user's agreed $1,000 reference balance and 0.5% risk.
const ACCOUNT_BALANCE_USD = Number(process.env.ACCOUNT_BALANCE_USD || 1000);
const RISK_PER_TRADE_PCT = Number(process.env.RISK_PER_TRADE_PCT || 0.5);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const outcomeTracker = require("./outcome-tracker");
let bybitQueue = Promise.resolve();
let lastBybitRequestAt = 0;

async function bybit(pathname) {
  const run = async () => {
    const wait = Math.max(0, 500 - (Date.now() - lastBybitRequestAt));
    if (wait) await sleep(wait);
    lastBybitRequestAt = Date.now();
    const response = await fetch(BYBIT + pathname, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("Bybit HTTP " + response.status);
    const body = await response.json();
    if (body.retCode !== 0) throw new Error("Bybit API " + body.retMsg);
    return body.result;
  };
  const next = bybitQueue.then(run, run);
  bybitQueue = next.catch(() => {});
  return next;
}
globalThis.__CRYPTO_BYBIT_REQUEST__ = bybit;

async function getMarket() {
  const result = await bybit("/v5/market/tickers?category=linear");
  return result.list
    .filter(x => x.symbol.endsWith("USDT") && Number(x.turnover24h) > 0)
    .sort((a, b) => Number(b.turnover24h) - Number(a.turnover24h))
    .slice(0, 200);
}

async function getCandles(symbol, interval) {
  const result = await bybit("/v5/market/kline?category=linear&symbol=" +
    encodeURIComponent(symbol) + "&interval=" + interval + "&limit=80");
  const intervalMs = Number(interval) * 60 * 1000;
  return result.list.slice().reverse().map(x => ({
    time: Number(x[0]), open: Number(x[1]), high: Number(x[2]),
    low: Number(x[3]), close: Number(x[4]), volume: Number(x[5])
  })).filter(c => c.time + intervalMs <= Date.now());
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let value = values[0];
  for (let i = 1; i < values.length; i++) value = values[i] * k + value * (1 - k);
  return value;
}

function rsi(values, period = 14) {
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function summarize(candles) {
  const closes = candles.map(x => x.close);
  const last = candles[candles.length - 1];
  const prior = candles.slice(-21, -1);
  const avgVolume = prior.reduce((s, x) => s + x.volume, 0) / Math.max(prior.length, 1);
  return {
    price: last.close,
    ema20: ema(closes.slice(-40), 20),
    ema50: ema(closes.slice(-60), 50),
    rsi14: rsi(closes),
    volumeRatio: avgVolume ? last.volume / avgVolume : 0,
    recentHigh: Math.max(...prior.map(x => x.high)),
    recentLow: Math.min(...prior.map(x => x.low)),
    candleTime: last.time
  };
}

function readJournal() {
  try {
    return fs.readFileSync(JOURNAL, "utf8").trim().split("\n").filter(Boolean).map(x => JSON.parse(x));
  } catch { return []; }
}

function appendJournal(entry) {
  fs.mkdirSync(path.dirname(JOURNAL), { recursive: true });
  if (entry.type === "signal" && !entry.signalId) {
    entry.signalId = "sig-" + Date.now() + "-" + entry.signal.symbol + "-" + entry.signal.side;
  }
  fs.appendFileSync(JOURNAL, JSON.stringify(entry) + "\n");
  outcomeTracker.onJournalEntry(entry);
}

async function askAnalyst(candidates) {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is missing");
  const model = process.env.OPENAI_MODEL || "gpt-4.1-mini";
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.OPENAI_API_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      input: [
        { role: "system", content: "You are the CRYPTO market analyst. Use only supplied market data. Return strict JSON only: {\"signals\":[...]}. Do not invent prices or facts. Emit only setups with at least 3 independent confirmations, score >=7/10, stop loss mandatory, reward/risk >=2.0. For each signal provide symbol, side (LONG/SHORT), score, grade (A+/A/B), timeframe, entry_low, entry_high, stop_loss, take_profit, leverage (max 3), rr, confirmations (array), invalidation, rationale. If no valid setup, return an empty signals array. Never suggest actual order execution." },
        { role: "user", content: JSON.stringify({ rules: "Bybit linear USDT perpetuals. Conservative technical setups only.", candidates }) }
      ],
      text: { format: { type: "json_object" } },
      max_output_tokens: 3000
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error("OpenAI API error: " + (data.error?.message || response.status));
  const text = (data.output || []).flatMap(x => x.content || []).filter(x => x.type === "output_text").map(x => x.text).join("");
  if (!text) throw new Error("OpenAI returned an empty analysis");
  return JSON.parse(text).signals || [];
}

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error("Telegram environment is incomplete");
  const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: message, disable_web_page_preview: true })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram error: " + (result.description || response.status));
  return result.result.message_id;
}

function money(value) {
  return "$" + Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function units(value) {
  return Number(value).toFixed(8).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

function formatSignal(s, fetchedAt) {
  // Use the less favourable edge of the entry zone so the planned stop risk
  // does not exceed the configured dollar risk before fees and slippage.
  const bank = Number.isFinite(ACCOUNT_BALANCE_USD) && ACCOUNT_BALANCE_USD > 0 ? ACCOUNT_BALANCE_USD : 1000;
  const riskPct = Number.isFinite(RISK_PER_TRADE_PCT) && RISK_PER_TRADE_PCT > 0 ? RISK_PER_TRADE_PCT : 0.5;
  const riskUsd = bank * riskPct / 100;
  const leverage = Number(s.leverage);
  const worstEntry = s.side === "LONG" ? Number(s.entry_high) : Number(s.entry_low);
  const stopDistance = Math.abs(worstEntry - Number(s.stop_loss));
  const quantity = stopDistance > 0 ? riskUsd / stopDistance : 0;
  const positionUsd = quantity * worstEntry;
  const marginUsd = leverage > 0 ? positionUsd / leverage : 0;
  const targetDistance = s.side === "LONG"
    ? Number(s.take_profit) - worstEntry
    : worstEntry - Number(s.take_profit);
  const targetProfitUsd = quantity * targetDistance;
  const targetRoiPct = marginUsd > 0 ? targetProfitUsd / marginUsd * 100 : 0;
  const stopLossUsd = quantity * stopDistance;

  return [
    "🚨 CRYPTO — ТОРГОВЫЙ СИГНАЛ",
    "",
    "🪙 " + s.symbol + " | " + s.side + " | " + s.grade + " (" + s.score + "/10)",
    "⏱ Таймфрейм: " + s.timeframe,
    "",
    "💰 ТОЧКА ВХОДА",
    "Вход: " + s.entry_low + " – " + s.entry_high,
    "🛑 Stop Loss: " + s.stop_loss,
    "🎯 Take Profit: " + s.take_profit,
    "⚖️ R:R: 1:" + s.rr + " | Плечо в расчёте: " + leverage + "x",
    "",
    "💵 РАЗМЕР ПОЗИЦИИ (расчётный)",
    "🏦 Банк: " + money(bank),
    "🛡 Риск: " + money(riskUsd) + " (" + riskPct + "%)",
    "📦 Объём позиции: " + money(positionUsd) + " (" + units(quantity) + " " + s.symbol.replace(/USDT$/, "") + ")",
    "⚙️ Маржа при " + leverage + "x: " + money(marginUsd),
    "🎯 Потенциал до TP: +" + money(targetProfitUsd) + " (+" + targetRoiPct.toFixed(2) + "% к марже)",
    "🔻 Убыток при SL: -" + money(stopLossUsd),
    "",
    "🔎 ПОДТВЕРЖДЕНИЯ",
    (s.confirmations || []).map(x => "• " + x).join("\n"),
    "❌ Отмена: " + s.invalidation,
    "",
    "📒 Сигнал автоматически записан в журнал; результат будет отслеживаться.",
    "Расчёт по худшей цене диапазона входа. Комиссии, funding, проскальзывание и шаг количества Bybit не учтены — количество округлять вниз.",
    "⚠️ Решение о входе принимаешь ты. Это аналитический сигнал, ордер автоматически не открывается.",
    "Цена Bybit при проверке: " + s.livePrice,
    "Время проверки: " + fetchedAt
  ].join("\n");
}

async function scanOnce() {
  const startedAt = new Date();
  const tickers = await getMarket();
  const selected = tickers.slice(0, TOP_N);
  const candidates = [];
  for (const ticker of selected) {
    try {
      const m15 = await getCandles(ticker.symbol, "15");
      const h1 = await getCandles(ticker.symbol, "60");
      if (m15.length < 60 || h1.length < 60) continue;
      candidates.push({
        symbol: ticker.symbol,
        turnover24h: Number(ticker.turnover24h),
        fundingRate: Number(ticker.fundingRate),
        openInterest: Number(ticker.openInterest),
        change24hPct: Number(ticker.price24hPcnt) * 100,
        tf15m: summarize(m15),
        tf1h: summarize(h1),
        quoteFetchedAt: new Date().toISOString()
      });
      await sleep(300);
    } catch (error) {
      console.error("Candle fetch failed", ticker.symbol, error.message);
    }
  }

  console.log(JSON.stringify({ stage: "bybit_scan_complete", tickers: tickers.length, deepAnalyzed: candidates.length, at: new Date().toISOString() }));
  const signals = await askAnalyst(candidates);
  const journal = readJournal();
  const recentKeys = new Set(journal.filter(x => x.type === "signal" && Date.now() - Date.parse(x.sentAt) < 60 * 60 * 1000)
    .map(x => x.signal.symbol + ":" + x.signal.side));
  // Refresh Bybit quotes after the model response. Only these quotes can authorize a signal.
  const freshTickersList = signals.length ? await getMarket() : [];
  const freshTickers = new Map(freshTickersList.map(x => [x.symbol, x]));
  const quoteFetchedAt = Date.now();
  let sent = 0;
  let rejected = 0;
  for (const rawSignal of signals) {
    const symbol = String(rawSignal?.symbol || "").toUpperCase();
    const candidate = candidates.find(x => x.symbol === symbol);
    const validation = outcomeTracker.validateSignal(rawSignal, candidate, freshTickers.get(symbol), quoteFetchedAt);
    if (!validation.ok) {
      rejected++;
      console.log(JSON.stringify({ stage: "signal_rejected", symbol, reason: validation.reason }));
      continue;
    }
    const signal = validation.signal;
    const currentStats = outcomeTracker.stats();
    if (currentStats.pending + currentStats.active >= 3) {
      rejected++;
      console.log(JSON.stringify({ stage: "signal_rejected", symbol, reason: "Достигнут лимит 3 открытых сигналов" }));
      continue;
    }
    const key = signal.symbol + ":" + signal.side;
    if (recentKeys.has(key)) {
      rejected++;
      console.log(JSON.stringify({ stage: "signal_rejected", symbol, reason: "Повтор того же направления в пределах 60 минут" }));
      continue;
    }
    const sentAt = new Date().toISOString();
    const quote = freshTickers.get(symbol);
    const messageId = await sendTelegram(formatSignal(signal, new Date(quoteFetchedAt).toISOString()));
    appendJournal({
      type: "signal", sentAt, telegramMessageId: messageId,
      signal,
      marketSnapshot: {
        ticker: quote,
        quoteFetchedAt: new Date(quoteFetchedAt).toISOString(),
        indicators: { tf15m: candidate.tf15m, tf1h: candidate.tf1h }
      },
      status: "OPEN_FOR_EVALUATION",
      note: "Signal is logged automatically regardless of the user's decision to enter."
    });
    recentKeys.add(key);
    sent++;
  }
  console.log(JSON.stringify({ ok: true, scanned: tickers.length, analyzed: candidates.length, proposed: signals.length, sent, rejected, at: startedAt.toISOString() }));
}

async function sendOneTimeSampleTelegram() {
  if (process.env.TELEGRAM_SAMPLE_ON_START !== "true") return;
  const marker = JOURNAL + ".telegram-sample-sent";
  if (fs.existsSync(marker)) {
    console.log("Telegram sample already sent; skipping duplicate.");
    return;
  }
  const sample = [
    "🧪 CRYPTO — ПРИМЕР ФОРМАТА СИГНАЛА",
    "Это демонстрация оформления, НЕ реальный торговый сигнал.",
    "",
    "🪙 ETHUSDT | LONG | A (8/10)",
    "⏱ Таймфрейм: 1H",
    "",
    "💰 ТОЧКА ВХОДА",
    "Вход: 1545 – 1555",
    "🛑 Stop Loss: 1530",
    "🎯 Take Profit: 1610",
    "⚖️ R:R: 1:2.20 | Плечо в расчёте: 3x",
    "Цена Bybit: демонстрационные данные",
    "",
    "💵 РАЗМЕР ПОЗИЦИИ (расчётный)",
    "🏦 Банк: $1,000.00",
    "🛡 Риск: $5.00 (0.5%)",
    "📦 Объём позиции: $311.00 (0.2 ETH)",
    "⚙️ Маржа при 3x: $103.67",
    "🎯 Потенциал до TP: +$11.00 (+10.61% к марже)",
    "🔻 Убыток при SL: -$5.00",
    "",
    "🔎 ПОДТВЕРЖДЕНИЯ",
    "• Тренд 1H",
    "• Подтверждение тренда 15m",
    "• Импульс RSI и объём",
    "❌ Отмена: демонстрационное условие отмены",
    "",
    "📒 Так будет выглядеть сообщение с реальными данными после проверок.",
    "Количество в реальном сигнале необходимо округлить вниз по шагу количества Bybit; комиссии, funding и проскальзывание не включены.",
    "⚠️ Пример не является рекомендацией. Ордер автоматически не открывается."
  ].join("\\n");
  const sentAt = new Date().toISOString();
  const messageId = await sendTelegram(sample);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ sentAt, messageId }), { flag: "wx" });
  console.log(JSON.stringify({ stage: "telegram_sample_delivered", messageId, sentAt }));
}

async function sendStartupTelegramTest() {
  if (process.env.TELEGRAM_TEST_ON_START !== "true") return;
  const marker = JOURNAL + ".telegram-test-sent";
  if (fs.existsSync(marker)) {
    console.log("Telegram startup test already sent; skipping duplicate.");
    return;
  }
  const sentAt = new Date().toISOString();
  const messageId = await sendTelegram(
    "✅ CRYPTO — ТЕСТ TELEGRAM\n\nСервер Railway запущен, бот успешно доставляет сообщения в канал.\nЭто только проверка связи, не торговый сигнал.\nАвтоматические ордера отключены."
  );
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ sentAt, messageId }), { flag: "wx" });
  appendJournal({ type: "system_test", sentAt, telegramMessageId: messageId, status: "DELIVERED" });
  console.log(JSON.stringify({ stage: "telegram_test_delivered", messageId, sentAt }));
}

async function main() {
  outcomeTracker.init(JOURNAL, sendTelegram);
  console.log("CRYPTO agent starting; scan interval(ms):", INTERVAL_MS);
  await sendStartupTelegramTest();
  await sendOneTimeSampleTelegram();

  // Monitor open signals independently of the five-minute market scan.
  (async function outcomeLoop() {
    const trackingInterval = Math.max(15000, Number(process.env.TRACK_INTERVAL_MS || 30000));
    for (;;) {
      try { await outcomeTracker.trackOnce(); }
      catch (error) { console.error("Outcome tracking cycle failed:", error.message); }
      await sleep(trackingInterval);
    }
  })();

  for (;;) {
    try { await scanOnce(); }
    catch (error) { console.error("Scan cycle failed:", error.message); }
    await sleep(INTERVAL_MS);
  }
}

main().catch(error => { console.error(error); process.exit(1); });
