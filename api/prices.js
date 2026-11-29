const fetch = require('node-fetch');

const COINGECKO_BASE = process.env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3';
const TIMEOUT_MS = 8000;

async function getBtcPrice() {
  try {
    const res = await fetch(
      `${COINGECKO_BASE}/simple/price?ids=bitcoin&vs_currencies=ars,usd`,
      { timeout: TIMEOUT_MS }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const bitcoin = data && data.bitcoin;
    if (!bitcoin) return null;
    const ars = bitcoin.ars;
    const usd = bitcoin.usd;
    if (typeof ars !== 'number' || !Number.isFinite(ars) || ars <= 0) return null;
    return { ars, usd: typeof usd === 'number' && Number.isFinite(usd) ? usd : null };
  } catch (err) {
    console.error('getBtcPrice error:', err.message);
    return null;
  }
}

async function getBtcHistoryArs(days = 1) {
  try {
    const res = await fetch(
      `${COINGECKO_BASE}/coins/bitcoin/market_chart?vs_currency=ars&days=${days}`,
      { timeout: TIMEOUT_MS }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.prices)) return null;
    const precios = data.prices
      .map((p) => p && p[1])
      .filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
    return precios.length ? precios : null;
  } catch (err) {
    console.error('getBtcHistoryArs error:', err.message);
    return null;
  }
}

module.exports = { getBtcPrice, getBtcHistoryArs };
