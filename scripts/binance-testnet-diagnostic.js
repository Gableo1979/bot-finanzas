#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  const values = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

const env = loadEnv(path.join(__dirname, '..', '.env'));
const baseUrl = env.BINANCE_BASE_URL;
const wsUrl = env.BINANCE_WS_URL;
const apiKey = env.BINANCE_API_KEY;
const apiSecret = env.BINANCE_API_SECRET;

if (!baseUrl || !wsUrl || !apiKey || !apiSecret || env.BINANCE_TESTNET !== 'true') {
  throw new Error('Configuracion Testnet incompleta o BINANCE_TESTNET no esta habilitado.');
}
if (env.LIVE_TRADING !== 'false' || env.TRADING_MODE !== 'testnet') {
  throw new Error('El diagnostico solo permite Binance Spot Testnet.');
}

let timeOffsetMs = 0;

async function request(method, endpoint, params = {}, signed = false) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) query.set(key, String(value));
  }
  if (signed) {
    query.set('timestamp', String(Date.now() + timeOffsetMs));
    query.set('recvWindow', '5000');
    query.set('signature', crypto.createHmac('sha256', apiSecret).update(query.toString()).digest('hex'));
  }
  const response = await fetch(`${baseUrl}/api${endpoint}?${query.toString()}`, {
    method,
    headers: signed ? { 'X-MBX-APIKEY': apiKey } : {},
  });
  const body = await response.json().catch(() => ({ message: 'Respuesta no JSON' }));
  if (!response.ok) {
    throw new Error(`Binance ${response.status}: ${body.code || 'UNKNOWN'} ${body.msg || body.message || 'error'}`);
  }
  return body;
}

function number(value) {
  return Number.parseFloat(value || '0');
}

function minNotional(symbol) {
  const filter = symbol.filters.find((item) => item.filterType === 'MIN_NOTIONAL' || item.filterType === 'NOTIONAL');
  return number(filter && (filter.minNotional || filter.minNotional));
}

async function receiveBookTicker(symbol) {
  const socket = new WebSocket(`${wsUrl}/${symbol.toLowerCase()}@bookTicker`);
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('Timeout esperando bookTicker por WebSocket.'));
    }, 10_000);
    socket.addEventListener('message', (event) => {
      clearTimeout(timeout);
      socket.close();
      const data = JSON.parse(event.data);
      resolve({ bid: data.b, ask: data.a, eventTime: data.E });
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('No fue posible recibir bookTicker por WebSocket.'));
    }, { once: true });
  });
}

async function main() {
  console.log('1. Verificando conectividad Testnet...');
  await request('GET', '/v3/ping');

  console.log('2. Sincronizando reloj...');
  const before = Date.now();
  const serverTime = await request('GET', '/v3/time');
  const after = Date.now();
  timeOffsetMs = serverTime.serverTime - Math.round((before + after) / 2);
  console.log(`   Diferencia estimada: ${timeOffsetMs} ms`);

  console.log('3. Verificando autenticacion HMAC y balances...');
  const accountBefore = await request('GET', '/v3/account', {}, true);
  const balancesBefore = accountBefore.balances.filter((balance) => number(balance.free) > 0 || number(balance.locked) > 0);
  const notableAssets = balancesBefore
    .filter((balance) => ['USDT', 'BTC', 'ETH', 'BNB', 'SOL', 'USDC', 'ARS'].includes(balance.asset))
    .map((balance) => `${balance.asset}=${balance.free}`);
  console.log(`   Activos virtuales con saldo: ${balancesBefore.length}; relevantes: ${notableAssets.join(', ') || 'ninguno'}`);

  console.log('4. Consultando pares y reglas de trading...');
  const exchange = await request('GET', '/v3/exchangeInfo');
  const symbol = exchange.symbols.find((item) => item.symbol === 'BTCUSDT' && item.status === 'TRADING')
    || exchange.symbols.find((item) => item.quoteAsset === 'USDT' && item.status === 'TRADING');
  if (!symbol) throw new Error('No hay pares USDT disponibles para una orden de prueba.');
  console.log(`   Par elegido: ${symbol.symbol}; importe minimo: ${minNotional(symbol) || 'no informado'} ${symbol.quoteAsset}`);

  console.log('5. Consultando comisiones de la cuenta...');
  let commissions;
  try {
    commissions = await request('GET', '/v3/account/commission', { symbol: symbol.symbol }, true);
    console.log(`   Comisiones: maker=${commissions.standardCommission?.maker ?? 'N/D'}, taker=${commissions.standardCommission?.taker ?? 'N/D'}`);
  } catch (error) {
    console.log(`   Endpoint no disponible para esta cuenta: ${error.message}`);
  }

  console.log('6. Verificando datos bid/ask mediante WebSocket...');
  const ticker = await receiveBookTicker(symbol.symbol);
  console.log(`   ${symbol.symbol}: bid=${ticker.bid}, ask=${ticker.ask}`);

  const usdt = balancesBefore.find((balance) => balance.asset === 'USDT');
  const minimum = Math.max(minNotional(symbol) || 0, 1);
  const testAmount = Math.ceil((minimum * 1.1) * 100) / 100;
  if (!usdt || number(usdt.free) < testAmount) {
    throw new Error(`Saldo USDT insuficiente para la orden de prueba: se requieren ${testAmount} y hay ${usdt?.free || '0'}.`);
  }

  console.log(`7. Enviando una orden MARKET BUY pequena de ${testAmount} USDT en ${symbol.symbol}...`);
  const clientOrderId = `bfai_diag_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const order = await request('POST', '/v3/order', {
    symbol: symbol.symbol,
    side: 'BUY',
    type: 'MARKET',
    quoteOrderQty: testAmount.toFixed(2),
    newClientOrderId: clientOrderId,
  }, true);
  console.log(`   Orden aceptada: orderId=${order.orderId}, estado=${order.status}, ejecutado=${order.executedQty}`);

  console.log('8. Consultando estado de la orden por API...');
  const status = await request('GET', '/v3/order', { symbol: symbol.symbol, orderId: order.orderId }, true);
  console.log(`   Estado confirmado: ${status.status}; cantidad ejecutada=${status.executedQty}; acumulado=${status.cummulativeQuoteQty}`);

  console.log('9. Verificando cambios de balance...');
  const accountAfter = await request('GET', '/v3/account', {}, true);
  const watchedAssets = new Set(['USDT', symbol.baseAsset]);
  for (const balance of accountAfter.balances.filter((item) => watchedAssets.has(item.asset))) {
    const previous = balancesBefore.find((item) => item.asset === balance.asset);
    console.log(`   ${balance.asset}: antes=${previous?.free || '0'}, despues=${balance.free}, bloqueado=${balance.locked}`);
  }

  console.log('Diagnostico Testnet completado correctamente.');
}

main().catch((error) => {
  console.error(`Diagnostico Testnet fallido: ${error.message}`);
  process.exitCode = 1;
});
