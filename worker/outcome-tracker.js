const fs = require("node:fs");
const path = require("node:path");
const states = new Map();
const SIGNAL_TTL_MS = 60 * 60 * 1000;
const MAX_QUOTE_AGE_MS = 30000;
let journalPath;
let telegramSender;
let requestQueue = Promise.resolve();
let lastRequestAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isOpen = s => s === "PENDING_ENTRY" || s === "ACTIVE";

function apply(record) {
  if (record.type === "signal" && record.signalId) {
    const sentMs = Date.parse(record.sentAt || "");
    states.set(record.signalId, {
      ...record,
      status: record.status === "OPEN_FOR_EVALUATION" ? "PENDING_ENTRY" : (record.status || "PENDING_ENTRY"),
      expiresAt: record.expiresAt || new Date(sentMs + SIGNAL_TTL_MS).toISOString(),
      lastProcessedCandleAt: record.lastProcessedCandleAt ?? Math.floor(sentMs / 60000) * 60000
    });
  } else if (record.type === "signal_update" && record.signalId) {
    const current = states.get(record.signalId);
    if (current) states.set(record.signalId, { ...current, ...record });
  }
}

function stats() {
  const rows = [...states.values()];
  const tp = rows.filter(x => x.status === "TP_HIT").length;
  const sl = rows.filter(x => x.status === "SL_HIT").length;
  return {
    sent: rows.filter(x => !["DISPATCH_PENDING", "DISPATCH_FAILED"].includes(x.status)).length,
    pending: rows.filter(x => x.status === "PENDING_ENTRY").length,
    active: rows.filter(x => x.status === "ACTIVE").length,
    tp, sl,
    cancelled: rows.filter(x => x.status === "CANCELLED").length,
    expired: rows.filter(x => x.status === "EXPIRED").length,
    ambiguous: rows.filter(x => x.status === "AMBIGUOUS").length,
    winRate: tp + sl ? Number((tp / (tp + sl) * 100).toFixed(2)) : null
  };
}

function saveStats() {
  try {
    fs.writeFileSync(journalPath + ".stats.json", JSON.stringify({ updatedAt: new Date().toISOString(), ...stats() }, null, 2));
  } catch (e) { console.error("Stats snapshot error:", e.message); }
}

function appendUpdate(signalId, patch) {
  const event = { type: "signal_update", signalId, updatedAt: new Date().toISOString(), ...patch };
  fs.appendFileSync(journalPath, JSON.stringify(event) + "\n");
  apply(event);
  saveStats();
}

function init(filePath, sendTelegram) {
  journalPath = filePath;
  telegramSender = sendTelegram;
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  try {
    for (const line of fs.readFileSync(journalPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === "signal" && !record.signalId) {
          record.signalId = "legacy-" + String(record.sentAt || "unknown") + "-" +
            String(record.signal?.symbol || "unknown") + "-" + String(record.signal?.side || "unknown");
        }
        apply(record);
      } catch (e) { console.error("Bad journal row skipped:", e.message); }
    }
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  const now = Date.now();
  for (const state of states.values()) {
    if (state.status === "PENDING_ENTRY" && Date.parse(state.expiresAt) <= now) {
      state.status = "EXPIRED";
      state.outcome = "NOT_ACTIVATED";
      state.resolvedAt = state.expiresAt;
      state.notificationSentAt = "legacy-expired";
    }
  }
  saveStats();
  console.log(JSON.stringify({ stage: "outcome_ledger_ready", signals: states.size, ...stats() }));
}

function onJournalEntry(record) {
  apply(record);
  saveStats();
}

function validateSignal(raw, candidate, ticker, quoteFetchedAt) {
  const reject = reason => ({ ok: false, reason });
  if (!candidate || !ticker) return reject("Инструмент отсутствует в свежем наборе Bybit");
  if (Date.now() - quoteFetchedAt > MAX_QUOTE_AGE_MS) return reject("Котировка старше 30 секунд");
  const symbol = String(raw.symbol || "").toUpperCase();
  const side = String(raw.side || "").toUpperCase();
  if (symbol !== candidate.symbol || !/^[A-Z0-9]+USDT$/.test(symbol)) return reject("Неизвестный символ");
  if (!["LONG", "SHORT"].includes(side)) return reject("Неверное направление");
  const score = Number(raw.score);
  if (!Number.isFinite(score) || score < 7 || score > 10) return reject("Score ниже 7 или некорректен");
  if (!Array.isArray(raw.confirmations) || raw.confirmations.length < 3) return reject("AI указал меньше 3 подтверждений");
  const lo = Number(raw.entry_low), hi = Number(raw.entry_high);
  const sl = Number(raw.stop_loss), tp = Number(raw.take_profit);
  const price = Number(ticker.lastPrice), bid = Number(ticker.bid1Price), ask = Number(ticker.ask1Price);
  const leverage = Number(raw.leverage);
  if (![lo, hi, sl, tp, price].every(x => Number.isFinite(x) && x > 0) || lo > hi) return reject("Некорректные ценовые уровни");
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 3) return reject("Плечо должно быть от 1x до 3x");
  const zonePct = (hi - lo) / ((hi + lo) / 2) * 100;
  if (zonePct > 0.75) return reject("Слишком широкая зона входа");
  const distancePct = price < lo ? (lo - price) / price * 100 : price > hi ? (price - hi) / price * 100 : 0;
  if (distancePct > 1.5) return reject("Цена далеко от зоны входа — догонять нельзя");
  if (bid > 0 && ask > 0 && (ask - bid) / ((ask + bid) / 2) * 100 > 0.3) return reject("Слишком широкий спред");
  if (side === "LONG" && !(sl < lo && hi < tp)) return reject("Для LONG нужно SL < вход < TP");
  if (side === "SHORT" && !(tp < lo && hi < sl)) return reject("Для SHORT нужно TP < вход < SL");
  const worstEntry = side === "LONG" ? hi : lo;
  const rr = Math.abs(tp - worstEntry) / Math.abs(worstEntry - sl);
  if (!Number.isFinite(rr) || rr < 2) return reject("Пересчитанный R:R меньше 1:2");
  const long = side === "LONG";
  const checks = [
    ["Тренд 1H", long ? candidate.tf1h.ema20 > candidate.tf1h.ema50 : candidate.tf1h.ema20 < candidate.tf1h.ema50],
    ["Тренд 15m", long ? candidate.tf15m.ema20 > candidate.tf15m.ema50 : candidate.tf15m.ema20 < candidate.tf15m.ema50],
    ["Импульс RSI 15m", long ? candidate.tf15m.rsi14 >= 50 && candidate.tf15m.rsi14 <= 70 : candidate.tf15m.rsi14 >= 30 && candidate.tf15m.rsi14 <= 50],
    ["Расширение объёма 15m", candidate.tf15m.volumeRatio >= 1.2],
    ["Цена относительно EMA20 15m", long ? price > candidate.tf15m.ema20 : price < candidate.tf15m.ema20]
  ];
  const confirmations = checks.filter(x => x[1]).map(x => x[0]);
  if (confirmations.length < 3) return reject("Bybit-данные не подтвердили 3 независимых условия");
  return {
    ok: true,
    signal: {
      ...raw, symbol, side, score, livePrice: price,
      grade: score >= 9 ? "A+" : "A",
      entry_low: lo, entry_high: hi, stop_loss: sl, take_profit: tp,
      leverage, rr: Number(rr.toFixed(2)), confirmations,
      invalidation: String(raw.invalidation || "Сценарий отменяется при нарушении структуры цены."),
      rationale: String(raw.rationale || "Технический сценарий прошёл автоматическую проверку.")
    }
  };
}

async function bybit(pathname) {
  if (typeof globalThis.__CRYPTO_BYBIT_REQUEST__ === "function") {
    return globalThis.__CRYPTO_BYBIT_REQUEST__(pathname);
  }
  const run = async () => {
    const wait = Math.max(0, 650 - (Date.now() - lastRequestAt));
    if (wait) await sleep(wait);
    lastRequestAt = Date.now();
    const response = await fetch("https://api.bybit.com" + pathname, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Bybit HTTP " + response.status);
    const body = await response.json();
    if (body.retCode !== 0) throw new Error("Bybit API " + body.retMsg);
    return body.result;
  };
  const next = requestQueue.then(run, run);
  requestQueue = next.catch(() => {});
  return next;
}

async function fetchTickers() {
  const result = await bybit("/v5/market/tickers?category=linear");
  return { at: Date.now(), map: new Map(result.list.map(x => [x.symbol, x])) };
}

async function fetchClosed1m(symbol) {
  const result = await bybit("/v5/market/kline?category=linear&symbol=" + encodeURIComponent(symbol) + "&interval=1&limit=100");
  return result.list.slice().reverse().map(x => ({ time: Number(x[0]), open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]) }))
    .filter(x => x.time + 60000 <= Date.now());
}

async function notifyOutcomes() {
  const terminal = [...states.values()].filter(x => ["TP_HIT", "SL_HIT", "CANCELLED", "EXPIRED", "AMBIGUOUS"].includes(x.status) && !x.notificationSentAt);
  for (const s of terminal) {
    const st = stats();
    const title = { TP_HIT: "✅ TAKE PROFIT — WIN", SL_HIT: "🛑 STOP LOSS — LOSS", CANCELLED: "🚫 СИГНАЛ ОТМЕНЁН — ЦЕНА УШЛА ОТ ВХОДА", EXPIRED: "⌛ СИГНАЛ ИСТЁК — ВХОДА НЕ БЫЛО", AMBIGUOUS: "⚠️ НЕОДНОЗНАЧНО: SL и TP в одной свече" }[s.status];
    const rate = st.winRate === null ? "н/д" : st.winRate.toFixed(1) + "%";
    const message = ["📒 CRYPTO — РЕЗУЛЬТАТ СИГНАЛА", title, s.signal.symbol + " | " + s.signal.side,
      "Вход: " + ((s.signal.entry_low + s.signal.entry_high) / 2), "SL: " + s.signal.stop_loss + " | TP: " + s.signal.take_profit,
      "Результат: " + (s.resolvedAt || new Date().toISOString()),
      "Статистика: " + st.sent + " сигналов | TP " + st.tp + " | SL " + st.sl + " | отменено " + st.cancelled + " | истекло " + st.expired + " | неоднозначно " + st.ambiguous,
      "Win rate по однозначным TP/SL: " + rate, "Это статистика сигналов, не личный P&L. Ордеров нет."].join("\n");
    try {
      const messageId = await telegramSender(message);
      appendUpdate(s.signalId, { notificationSentAt: new Date().toISOString(), outcomeTelegramMessageId: messageId });
    } catch (e) { console.error("Outcome notification failed:", e.message); }
  }
}

async function trackOnce() {
  const open = [...states.values()].filter(x => isOpen(x.status));
  if (!open.length) { await notifyOutcomes(); return; }
  const snapshot = await fetchTickers();
  for (const old of open) {
    let s = states.get(old.signalId);
    if (!s || !isOpen(s.status)) continue;
    const now = Date.now();
    const expiresAt = Date.parse(s.expiresAt);
    const quote = snapshot.map.get(s.signal.symbol);
    const price = Number(quote?.lastPrice);
    let pendingTooFar = false;
    if (s.status === "PENDING_ENTRY" && Number.isFinite(price)) {
      const distancePct = price < s.signal.entry_low
        ? (s.signal.entry_low - price) / price * 100
        : price > s.signal.entry_high
          ? (price - s.signal.entry_high) / price * 100
          : 0;
      pendingTooFar = distancePct > 1.5;
      if (!pendingTooFar && distancePct === 0) {
        const minute = Math.floor(now / 60000) * 60000;
        appendUpdate(s.signalId, { status: "ACTIVE", activatedAt: new Date(now).toISOString(), activationPrice: price, activationSource: "live_ticker", activatedCandleAt: minute, lastProcessedCandleAt: minute - 60000 });
        s = states.get(s.signalId);
      }
    }
    let candles;
    try { candles = await fetchClosed1m(s.signal.symbol); }
    catch (e) { console.error("Outcome candles failed", s.signal.symbol, e.message); continue; }
    let lastProcessed = Number(s.lastProcessedCandleAt || 0);
    for (const c of candles) {
      if (c.time <= lastProcessed) continue;
      const candleClose = c.time + 60000;
      if (s.status === "PENDING_ENTRY") {
        if (candleClose <= expiresAt && c.high >= s.signal.entry_low && c.low <= s.signal.entry_high) {
          appendUpdate(s.signalId, { status: "ACTIVE", activatedAt: new Date(candleClose).toISOString(), activationPrice: (s.signal.entry_low + s.signal.entry_high) / 2, activationSource: "closed_1m_candle_overlap", activatedCandleAt: c.time, lastProcessedCandleAt: c.time });
          s = states.get(s.signalId);
          const isLong = s.signal.side === "LONG";
          const sameCandleStop = isLong ? c.low <= s.signal.stop_loss : c.high >= s.signal.stop_loss;
          const sameCandleTarget = isLong ? c.high >= s.signal.take_profit : c.low <= s.signal.take_profit;
          if (sameCandleStop || sameCandleTarget) {
            appendUpdate(s.signalId, { status: "AMBIGUOUS", outcome: "AMBIGUOUS_ENTRY_CANDLE", resolvedAt: new Date(candleClose).toISOString(), resolutionCandleAt: c.time, resolutionReason: "В свече касания зоны входа также затронут SL или TP; порядок неизвестен" });
            s = states.get(s.signalId);
          }
          lastProcessed = c.time;
          break; // Never infer the order of entry and target/stop within one candle.
        }
        lastProcessed = c.time;
      } else if (s.status === "ACTIVE" && c.time === Number(s.activatedCandleAt || 0)) {
        const isLong = s.signal.side === "LONG";
        const sameCandleStop = isLong ? c.low <= s.signal.stop_loss : c.high >= s.signal.stop_loss;
        const sameCandleTarget = isLong ? c.high >= s.signal.take_profit : c.low <= s.signal.take_profit;
        if (sameCandleStop || sameCandleTarget) {
          appendUpdate(s.signalId, { status: "AMBIGUOUS", outcome: "AMBIGUOUS_ENTRY_CANDLE", resolvedAt: new Date(c.time + 60000).toISOString(), resolutionCandleAt: c.time, resolutionReason: "В минутной свече активации достигнут SL или TP; точный порядок неизвестен" });
          s = states.get(s.signalId); break;
        }
        lastProcessed = c.time;
      } else if (s.status === "ACTIVE" && c.time > Number(s.activatedCandleAt || 0)) {
        const isLong = s.signal.side === "LONG";
        const stop = isLong ? c.low <= s.signal.stop_loss : c.high >= s.signal.stop_loss;
        const target = isLong ? c.high >= s.signal.take_profit : c.low <= s.signal.take_profit;
        if (stop && target) {
          appendUpdate(s.signalId, { status: "AMBIGUOUS", outcome: "AMBIGUOUS_SAME_CANDLE", resolvedAt: new Date(candleClose).toISOString(), resolutionCandleAt: c.time, resolutionReason: "В одной 1m свече были затронуты SL и TP; порядок неизвестен" });
          s = states.get(s.signalId); break;
        }
        if (stop || target) {
          appendUpdate(s.signalId, { status: stop ? "SL_HIT" : "TP_HIT", outcome: stop ? "LOSS" : "WIN", resolvedAt: new Date(candleClose).toISOString(), resolutionCandleAt: c.time, resolutionCandle: c });
          s = states.get(s.signalId); break;
        }
        lastProcessed = c.time;
      } else lastProcessed = c.time;
    }
    s = states.get(old.signalId);
    if (s && isOpen(s.status) && lastProcessed > Number(s.lastProcessedCandleAt || 0)) {
      appendUpdate(s.signalId, { lastProcessedCandleAt: lastProcessed, lastCheckedAt: new Date().toISOString(), lastObservedPrice: Number.isFinite(price) ? price : null });
    }
    s = states.get(old.signalId);
    if (s?.status === "PENDING_ENTRY" && pendingTooFar) {
      appendUpdate(s.signalId, { status: "CANCELLED", outcome: "CANCELLED_NO_ENTRY", resolvedAt: new Date().toISOString(), resolutionReason: "После проверки минутных свечей цена ушла дальше 1.5% от зоны входа; догонять нельзя" });
      continue;
    }
    if (s?.status === "PENDING_ENTRY" && Date.now() >= expiresAt) {
      appendUpdate(s.signalId, { status: "EXPIRED", outcome: "NOT_ACTIVATED", resolvedAt: new Date().toISOString(), resolutionReason: "Зона входа не достигнута за 60 минут" });
    }
  }
  await notifyOutcomes();
}

module.exports = { init, onJournalEntry, validateSignal, trackOnce, stats };
