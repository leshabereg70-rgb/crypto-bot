module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Use POST" });
  }

  const setupKey = process.env.CRON_SECRET;
  const suppliedKey = req.headers["x-setup-key"];

  if (!setupKey || suppliedKey !== setupKey) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  const text = `🚀 CRYPTO | TRADE SIGNAL

BTCUSDT — LONG

Класс: A
Таймфрейм: 15m / 1H

Вход: 95 000 USDT
Stop Loss: 94 000 USDT
Take Profit: 97 000 USDT

R:R: 1:2
Плечо: 3x
Риск: $5
Размер позиции: $475

Подтверждения:
• Восходящий тренд на 1H
• Пробой локального сопротивления
• Рост объёма при пробое

Актуальность: 60 минут`;

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: text
        })
      }
    );

    const result = await response.json();

    if (!result.ok) {
      return res.status(502).json({ ok: false, error: result.description });
    }

    return res.status(200).json({ ok: true, message: "Signal sent" });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "Telegram request failed" });
  }
};
