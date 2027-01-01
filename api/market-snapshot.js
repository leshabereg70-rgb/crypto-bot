module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Use GET" });
  }

  const expected = process.env.CRON_SECRET;
  const auth = req.headers.authorization || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!expected || supplied !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const baseUrl = "https://api.bybit.com";
  try {
    const response = await fetch(`${baseUrl}/v5/market/tickers?category=linear`, {
      headers: { "Accept": "application/json" }
    });
    const payload = await response.json();
    if (!response.ok || payload.retCode !== 0 || !Array.isArray(payload.result?.list)) {
      return res.status(502).json({ ok: false, error: "Bybit market data unavailable", bybitCode: payload.retCode ?? null });
    }

    const markets = payload.result.list
      .filter(x => typeof x.symbol === "string" && x.symbol.endsWith("USDT") && Number(x.turnover24h) > 0)
      .sort((a, b) => Number(b.turnover24h) - Number(a.turnover24h))
      .slice(0, 200)
      .map(x => ({
        symbol: x.symbol,
        lastPrice: x.lastPrice,
        price24hPcnt: x.price24hPcnt,
        turnover24h: x.turnover24h,
        volume24h: x.volume24h,
        highPrice24h: x.highPrice24h,
        lowPrice24h: x.lowPrice24h,
        openInterest: x.openInterest,
        fundingRate: x.fundingRate
      }));

    return res.status(200).json({
      ok: true,
      source: "Bybit V5 public market data",
      category: "linear",
      count: markets.length,
      fetchedAt: new Date().toISOString(),
      mode: "market-data-only",
      realTrading: false,
      markets
    });
  } catch {
    return res.status(502).json({ ok: false, error: "Failed to fetch Bybit market data" });
  }
};
