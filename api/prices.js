const fetch = require('node-fetch');

const COINGECKO_BASE = 'https://api.coingecko.com/api/v3';

/**
 * Obtiene el precio actual de BTC en USD desde CoinGecko
 * CoinGecko es gratuito y no requiere API key para endpoints básicos
 */
async function getBtcUsdPrice() {
  const res = await fetch(`${COINGECKO_BASE}/simple/price?ids=bitcoin&vs_currencies=usd`);
  const data = await res.json();
  return data.bitcoin?.usd || null;
}

/**
 * Obtiene el precio actual de USDT (should be ~1.0)
 */
async function getUsdtUsdPrice() {
  const res = await fetch(`${COINGECKO_BASE}/simple/price?ids=tether&vs_currencies=usd`);
  const data = await res.json();
  return data.tether?.usd || null;
}

module.exports = { getBtcUsdPrice, getUsdtUsdPrice };