const fetch = require('node-fetch');

const COINGECKO_BASE = process.env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3';

// Precio actual de BTC en ARS y USD (una sola fuente, coherente)
async function getBtcPrice() {
  const res = await fetch(`${COINGECKO_BASE}/simple/price?ids=bitcoin&vs_currencies=ars,usd`);
  const data = await res.json();
  if (!data.bitcoin) return null;
  return { ars: data.bitcoin.ars, usd: data.bitcoin.usd };
}

// Histórico de BTC en ARS (para promedios móviles). ~289 muestras en 24h.
async function getBtcHistoryArs(days = 1) {
  const res = await fetch(
    `${COINGECKO_BASE}/coins/bitcoin/market_chart?vs_currency=ars&days=${days}`
  );
  const data = await res.json();
  if (!data.prices) return null;
  return data.prices.map((p) => p[1]);
}

module.exports = { getBtcPrice, getBtcHistoryArs };
