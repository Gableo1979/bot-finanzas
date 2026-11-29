const { TradingEngine } = require('./trade');
const { getBtcPrice, getBtcHistoryArs } = require('./prices');
const { paginarHistorial, generarCsv } = require('./historial');

const config = {
  initialBalanceArs: parseInt(process.env.INITIAL_BALANCE_ARS || '50000', 10),
  commissionRate: parseFloat(process.env.COMMISSION_RATE || '0.001'),
  slippageRate: parseFloat(process.env.SLIPPAGE_RATE || '0.0005'),
  minOrderArs: parseInt(process.env.MIN_ORDER_ARS || '500', 10),
  maxDailyLossPct: parseFloat(process.env.MAX_DAILY_LOSS_PCT || '0.05'),
  maxInvestedPct: parseFloat(process.env.MAX_INVESTED_PCT || '0.8'),
  reservePct: parseFloat(process.env.RESERVE_PCT || '0.5'),
  positionSizePct: parseFloat(process.env.POSITION_SIZE_PCT || '0.25'),
};

const KV_URL = process.env.KV_REST_API_URL || process.env.VERCEL_KV_REST_API_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.VERCEL_KV_REST_API_TOKEN || '';
const KV_ENABLED = Boolean(KV_URL && KV_TOKEN);

const LOCK_KEY = 'bot_ejecutar_lock';
const LOCK_TTL = 30;
let memoriaLock = 0;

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

async function kvGetRaw(key) {
  if (!KV_ENABLED) return null;
  try {
    const res = await fetch(`${KV_URL}/get/${key}`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` },
    });
    const data = await res.json();
    return data.result ?? null;
  } catch (e) {
    console.error('kvGetRaw error:', e.message);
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

async function kvDel(key) {
  if (!KV_ENABLED) return;
  try {
    await fetch(`${KV_URL}/del/${key}`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` },
    });
  } catch (e) {
    console.error('kvDel error:', e.message);
  }
}

// Bloqueo atómico en KV: SET key valor NX EX 30
async function adquirirLock(valor) {
  if (!KV_ENABLED) {
    const ahora = Date.now();
    if (memoriaLock && ahora - memoriaLock < LOCK_TTL * 1000) return false;
    memoriaLock = ahora;
    return true;
  }
  try {
    const res = await fetch(
      `${KV_URL}/set/${LOCK_KEY}/${encodeURIComponent(valor)}?NX&EX=${LOCK_TTL}`,
      { headers: { Authorization: `Bearer ${KV_TOKEN}` } }
    );
    const data = await res.json();
    return Boolean(data && data.result === 'OK');
  } catch (e) {
    console.error('adquirirLock error:', e.message);
    return false;
  }
}

async function liberarLock(valor) {
  if (!KV_ENABLED) {
    memoriaLock = 0;
    return;
  }
  try {
    const actual = await kvGetRaw(LOCK_KEY);
    if (actual === valor) await kvDel(LOCK_KEY);
  } catch (e) {
    console.error('liberarLock error:', e.message);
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

// Señal: promedio corto (~1h) vs promedio largo (~24h), en ARS
function tomarDecision(engine, preciosArs) {
  const n = preciosArs.length;
  if (n < 12) return { decision: 'no_operar', razon: 'datos_insuficientes' };

  const longMA = promedio(preciosArs);
  const shortMA = promedio(preciosArs.slice(-12));
  const tendencia = (shortMA - longMA) / longMA;
  const tienePosiciones = engine.posicionesAbiertas.length > 0;

  if (!tienePosiciones && tendencia > 0.003) {
    return {
      decision: 'comprar',
      razon: `tendencia_alcista ${(tendencia * 100).toFixed(2)}%`,
      tendencia,
    };
  }
  if (tienePosiciones && tendencia < -0.003) {
    return {
      decision: 'vender',
      razon: `tendencia_bajista ${(tendencia * 100).toFixed(2)}%`,
      tendencia,
    };
  }
  return {
    decision: 'no_operar',
    razon: `sin_señal ${(tendencia * 100).toFixed(2)}%`,
    tendencia,
  };
}

async function ejecutarCiclo(engine, deps = {}) {
  const proveedor = {
    getBtcPrice: deps.getBtcPrice || getBtcPrice,
    getBtcHistoryArs: deps.getBtcHistoryArs || getBtcHistoryArs,
  };
  const [precio, preciosArs] = await Promise.all([
    proveedor.getBtcPrice(),
    proveedor.getBtcHistoryArs(1),
  ]);

  if (
    !precio ||
    typeof precio.ars !== 'number' ||
    !Number.isFinite(precio.ars) ||
    precio.ars <= 0 ||
    !Array.isArray(preciosArs) ||
    preciosArs.length < 12
  ) {
    return {
      exito: false,
      error: 'no_precios',
      mensaje:
        'No se pudo obtener un precio válido de CoinGecko. No se modificó el estado ni se registraron operaciones.',
      estado: engine.getEstado(),
    };
  }

  const decision = tomarDecision(engine, preciosArs);
  let operacion = null;

  if (decision.decision === 'comprar') {
    const monto = Math.floor(engine.capitalDisponible * engine.config.positionSizePct);
    if (monto >= engine.config.minOrderArs) {
      operacion = await engine.ejecutarCompra('BTC/ARS', precio.ars, monto);
      if (operacion.ok === false) decision.razon += ' | ' + operacion.razon;
    } else {
      decision.razon += ' | monto_bajo_minimo';
    }
  } else if (decision.decision === 'vender') {
    const pos = engine.posicionesAbiertas[0];
    if (pos) {
      operacion = await engine.ejecutarVenta('BTC/ARS', precio.ars, pos.cantidadBtc);
    }
  }

  engine.meta.ciclos = (engine.meta.ciclos || 0) + 1;
  engine.meta.precioArs = precio.ars;
  engine.meta.precioUsd = precio.usd ?? null;
  engine.meta.tendenciaPct =
    decision.tendencia !== undefined
      ? Number((decision.tendencia * 100).toFixed(3))
      : null;
  engine.meta.ultimaDecision = decision.decision;
  engine.meta.razon = decision.razon;
  engine.meta.ultimaEjecucion = new Date().toISOString();

  return {
    exito: true,
    precioArs: precio.ars,
    precioUsd: precio.usd ?? null,
    decision: decision.decision,
    razon: decision.razon,
    operacion,
    estado: engine.getEstado(),
  };
}

async function handler(request, response) {
  try {
    const action = (request.query && request.query.action) || 'estado';

    if (action === 'exportar_csv') {
      const engine = await loadEngine();
      const csv = generarCsv(engine);
      if (typeof response.setHeader === 'function') {
        response.setHeader('Content-Type', 'text/csv; charset=utf-8');
        response.setHeader(
          'Content-Disposition',
          'attachment; filename="historial-bot-finanzas.csv"'
        );
      }
      if (typeof response.send === 'function') {
        return response.status(200).send(csv);
      }
      return response.status(200).json({ exito: true, csv });
    }

    if (action === 'historial') {
      const engine = await loadEngine();
      const limit = request.query && request.query.limit;
      const offset = request.query && request.query.offset;
      const historial = paginarHistorial(engine, limit, offset);
      return response.status(200).json({
        exito: true,
        ...historial,
        persistencia: KV_ENABLED,
      });
    }

    if (action === 'ejecutar') {
      const lockValue = String(Date.now());
      const acquired = await adquirirLock(lockValue);
      if (!acquired) {
        const engineActual = await loadEngine();
        return response.status(200).json({
          exito: false,
          error: 'ciclo_en_curso',
          mensaje: 'Ya hay un ciclo en ejecución. Esperá unos segundos e intentá de nuevo.',
          estado: engineActual.getEstado(),
          persistencia: KV_ENABLED,
        });
      }
      try {
        const engine = await loadEngine();
        const resultado = await ejecutarCiclo(engine);
        if (resultado.exito) await saveEngine(engine);
        return response.status(200).json({ ...resultado, persistencia: KV_ENABLED });
      } finally {
        await liberarLock(lockValue);
      }
    }

    const engine = await loadEngine();

    if (action === 'pausar') {
      engine.estado = 'pausado';
      await saveEngine(engine);
      return response.status(200).json({
        exito: true,
        mensaje: 'Bot pausado',
        estado: engine.getEstado(),
        persistencia: KV_ENABLED,
      });
    }

    if (action === 'reanudar') {
      engine.estado = 'activo';
      await saveEngine(engine);
      return response.status(200).json({
        exito: true,
        mensaje: 'Bot reanudado',
        estado: engine.getEstado(),
        persistencia: KV_ENABLED,
      });
    }

    if (action === 'detener') {
      engine.estado = 'detenido';
      await saveEngine(engine);
      return response.status(200).json({
        exito: true,
        mensaje: 'Bot detenido (posiciones conservadas)',
        estado: engine.getEstado(),
        persistencia: KV_ENABLED,
      });
    }

    if (action === 'reiniciar') {
      const fresh = new TradingEngine(config);
      await saveEngine(fresh);
      return response.status(200).json({
        exito: true,
        mensaje: 'Bot reiniciado',
        estado: fresh.getEstado(),
        persistencia: KV_ENABLED,
      });
    }

    if (action === 'configurar') {
      const values = (request.body && request.body.values) || {};
      if (values.positionSizePct !== undefined) {
        engine.config.positionSizePct = parseFloat(values.positionSizePct);
      }
      if (values.reservePct !== undefined) {
        engine.config.reservePct = parseFloat(values.reservePct);
      }
      if (values.maxInvestedPct !== undefined) {
        engine.config.maxInvestedPct = parseFloat(values.maxInvestedPct);
      }
      engine.config.maxPositions = 1;
      await saveEngine(engine);
      return response.status(200).json({
        exito: true,
        mensaje: 'Configuración actualizada (una sola posición abierta)',
        estado: engine.getEstado(),
        persistencia: KV_ENABLED,
      });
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
module.exports.ejecutarCiclo = ejecutarCiclo;
module.exports.tomarDecision = tomarDecision;
module.exports.adquirirLock = adquirirLock;
module.exports.liberarLock = liberarLock;
module.exports.KV_ENABLED = KV_ENABLED;
