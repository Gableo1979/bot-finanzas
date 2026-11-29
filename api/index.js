const { TradingEngine, DEFAULT_CONFIG } = require('./trade');
const { getBtcPrice, getBtcHistoryArs } = require('./prices');

const config = {
  initialBalanceArs: parseInt(process.env.INITIAL_BALANCE_ARS || '50000'),
  commissionRate: parseFloat(process.env.COMMISSION_RATE || '0.001'),
  slippageRate: parseFloat(process.env.SLIPPAGE_RATE || '0.0005'),
  minOrderArs: parseInt(process.env.MIN_ORDER_ARS || '500'),
  maxDailyLossPct: parseFloat(process.env.MAX_DAILY_LOSS_PCT || '0.05'),
  maxInvestedPct: parseFloat(process.env.MAX_INVESTED_PCT || '0.8'),
  reservePct: parseFloat(process.env.RESERVE_PCT || '0.5'),
  maxPositions: parseInt(process.env.MAX_POSITIONS || '3'),
  positionSizePct: parseFloat(process.env.POSITION_SIZE_PCT || '0.25'),
};

const KV_URL = process.env.KV_REST_API_URL || process.env.VERCEL_KV_REST_API_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.VERCEL_KV_REST_API_TOKEN || '';
const KV_ENABLED = Boolean(KV_URL && KV_TOKEN);

async function kvGet(key) {
  if (!KV_ENABLED) return null;
  try {
    const res = await fetch(`${KV_URL}/get/${key}`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` },
    });
    const data = await res.json();
    return data.result ? JSON.parse(data.result) : null;
  } catch (e) {
    console.error('kvGet error:', e.message);
    return null;
  }
}

async function kvSet(key, value) {
  if (!KV_ENABLED) return;
  try {
    await fetch(`${KV_URL}/set/${key}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(value),
    });
  } catch (e) {
    console.error('kvSet error:', e.message);
  }
}

async function loadEngine() {
  const state = await kvGet('bot_state');
  if (state) return TradingEngine.deserialize(state, config);
  return new TradingEngine(config);
}

async function saveEngine(engine) {
  await kvSet('bot_state', engine.serialize());
}

function promedio(arr) {
  if (!arr || arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// Señal explicable: promedio corto (~1h) vs promedio largo (~24h), en ARS
function tomarDecision(engine, preciosArs) {
  const n = preciosArs.length;
  if (n < 12) return { decision: 'no_operar', razon: 'datos_insuficientes' };

  const longMA = promedio(preciosArs);
  const shortMA = promedio(preciosArs.slice(-12));
  const tendencia = (shortMA - longMA) / longMA;
  const tienePosiciones = engine.posicionesAbiertas.length > 0;

  if (!tienePosiciones && tendencia > 0.003) {
    return { decision: 'comprar', razon: `tendencia_alcista ${(tendencia * 100).toFixed(2)}%`, tendencia };
  }
  if (tienePosiciones && tendencia < -0.003) {
    return { decision: 'vender', razon: `tendencia_bajista ${(tendencia * 100).toFixed(2)}%`, tendencia };
  }
  return { decision: 'no_operar', razon: `sin_señal ${(tendencia * 100).toFixed(2)}%`, tendencia };
}

async function ejecutarCiclo(engine) {
  const [precio, preciosArs] = await Promise.all([
    getBtcPrice(),
    getBtcHistoryArs(1),
  ]);

  if (!precio || !preciosArs) {
    return { exito: false, error: 'no_precios', estado: engine.getEstado() };
  }

  const decision = tomarDecision(engine, preciosArs);
  let operacion = null;

  if (decision.decision === 'comprar') {
    const monto = Math.floor(engine.capitalDisponible * engine.config.positionSizePct);
    if (monto >= engine.config.minOrderArs) {
      operacion = await engine.ejecutarCompra('BTC/ARS', precio.ars, monto);
    } else {
      decision.razon += ' | monto_bajo_minimo';
    }
  } else if (decision.decision === 'vender') {
    const pos = engine.posicionesAbiertas[0];
    if (pos) {
      operacion = await engine.ejecutarVenta('BTC/ARS', precio.ars, pos.cantidadUsdt);
    }
  }

  // Actualizar metadatos de actividad
  engine.meta.ciclos = (engine.meta.ciclos || 0) + 1;
  engine.meta.precioArs = precio.ars;
  engine.meta.precioUsd = precio.usd;
  engine.meta.tendenciaPct = decision.tendencia !== undefined
    ? Number((decision.tendencia * 100).toFixed(3)) : null;
  engine.meta.ultimaDecision = decision.decision;
  engine.meta.razon = decision.razon;
  engine.meta.ultimaEjecucion = new Date().toISOString();

  return {
    exito: true,
    precioArs: precio.ars,
    precioUsd: precio.usd,
    decision: decision.decision,
    razon: decision.razon,
    operacion,
    estado: engine.getEstado(),
  };
}

async function handler(request, response) {
  try {
    const action = (request.query && request.query.action) || 'estado';
    const engine = await loadEngine();

    if (action === 'ejecutar') {
      const resultado = await ejecutarCiclo(engine);
      await saveEngine(engine);
      return response.status(200).json({ ...resultado, persistencia: KV_ENABLED });
    }

    if (action === 'pausar') {
      engine.estado = 'pausado';
      await saveEngine(engine);
      return response.status(200).json({ exito: true, mensaje: 'Bot pausado', estado: engine.getEstado(), persistencia: KV_ENABLED });
    }

    if (action === 'reanudar') {
      engine.estado = 'activo';
      await saveEngine(engine);
      return response.status(200).json({ exito: true, mensaje: 'Bot reanudado', estado: engine.getEstado(), persistencia: KV_ENABLED });
    }

    if (action === 'detener') {
      engine.estado = 'detenido';
      await saveEngine(engine);
      return response.status(200).json({ exito: true, mensaje: 'Bot detenido (posiciones conservadas)', estado: engine.getEstado(), persistencia: KV_ENABLED });
    }

    if (action === 'reiniciar') {
      const fresh = new TradingEngine(config);
      await saveEngine(fresh);
      return response.status(200).json({ exito: true, mensaje: 'Bot reiniciado', estado: fresh.getEstado(), persistencia: KV_ENABLED });
    }

    if (action === 'configurar') {
      const values = (request.body && request.body.values) || {};
      if (values.maxPositions !== undefined) engine.config.maxPositions = parseInt(values.maxPositions);
      if (values.positionSizePct !== undefined) engine.config.positionSizePct = parseFloat(values.positionSizePct);
      if (values.reservePct !== undefined) engine.config.reservePct = parseFloat(values.reservePct);
      if (values.maxInvestedPct !== undefined) engine.config.maxInvestedPct = parseFloat(values.maxInvestedPct);
      await saveEngine(engine);
      return response.status(200).json({ exito: true, mensaje: 'Configuración actualizada', estado: engine.getEstado(), persistencia: KV_ENABLED });
    }

    return response.status(200).json({
      exito: true,
      estado: engine.getEstado(),
      persistencia: KV_ENABLED,
    });
  } catch (err) {
    console.error('Error handler:', err);
    return response.status(500).json({ exito: false, error: err.message });
  }
}

module.exports = handler;
module.exports.handler = handler;
