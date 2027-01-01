module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Use POST" });
  }

  const setupKey = process.env.CRON_SECRET;
  const suppliedKey = req.headers["x-setup-key"];

  if (!setupKey || !suppliedKey || suppliedKey !== setupKey) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    return res.status(500).json({
      ok: false,
      error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID"
    });
  }

  const text = "✅ CRYPTO: Telegram-связь с сервером работает. Это тестовое сообщение.";
  const telegramUrl = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const response = await fetch(telegramUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true
      })
    });

    const data = await response.json();

    if (!response.ok || !data.ok) {
      return res.status(502).json({
        ok: false,
        error: "Telegram API rejected the message",
        telegram_description: data.description || "Unknown Telegram API error"
      });
    }

    return res.status(200).json({ ok: true, message: "Test message sent" });
  } catch (error) {
    return res.status(502).json({ ok: false, error: "Could not reach Telegram API" });
  }
};
