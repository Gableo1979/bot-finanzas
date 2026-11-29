const fetch = require('node-fetch');

const COINGECKO_BASE = process.env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3';

async function getBtcUsdPrice() {
  const res = await fetch(`${COINGECKO_BASE}/simple/price?ids=bitcoin&vs_currencies=usd`);
  const data = await res.json();
  return data.bitcoin?.usd || null;
}

async function getUsdtUsdPrice() {
  const res = await fetch(`${COINGECKO_BASE}/simple/price?ids=tether&vs_currencies=usd`);
  const data = await res.json();
  return data.tether?.usd || null;
}

// Historial horario de las últimas 24h para calcular promedios móviles reales
async function getBtcHistory(days = 1) {
  const res = await fetch(
    `${COINGECKO_BASE}/coins/bitcoin/market_chart?vs_currency=usd&days=${days}`
  );
  const data = await res.json();
  if (!data.prices) return null;
  return data.prices.map((p) => p[1]);
}

module.exports = { getBtcUsdPrice, getUsdtUsdPrice, getBtcHistory };
