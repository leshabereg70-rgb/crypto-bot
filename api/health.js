module.exports = async function handler(req, res) {
  res.status(200).json({
    ok: true,
    service: "CRYPTO Telegram Bot",
    mode: "notification-test-only",
    trading: "disabled"
  });
};
