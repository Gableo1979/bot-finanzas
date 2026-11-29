const { TradingEngine, DEFAULT_CONFIG } = require('./trade');
const { getBtcUsdPrice, getUsdtUsdPrice } = require('./prices');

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

let engine;

try {
  const storedState = loadFromKV('engine_state');
  if (storedState) {
    engine = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: config.initialBalanceArs });
    engine.balanceArs = storedState.balanceArs || config.initialBalanceArs;
    engine.balanceUsdt = storedState.balanceUsdt || 0;
    engine.capitalInvertido = storedState.capitalInvertido || 0;
    engine.gananciasNetasRealizadas = storedState.gananciasNetasRealizadas || 0;
    engine.reservaGanancias = storedState.reservaGanancias || 0;
    engine.perdidasDiariasAcumuladas = storedState.perdidasDiariasAcumuladas || 0;
    engine.posicionesAbiertas = storedState.posicionesAbiertas || [];
    engine.historialOperaciones = storedState.historialOperaciones || [];
    engine.ultimaFecha = storedState.ultimaFecha;
    engine.estado = storedState.estado || 'activo';
  } else {
    engine = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: config.initialBalanceArs });
    engine.estado = 'activo';
  }
} catch (e) {
  console.error('Error loading state from KV:', e.message);
  engine = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: config.initialBalanceArs });
  engine.estado = 'activo';
}

async function saveToKV(key, data) {
  console.log('[KV] Guardando', key, ':', JSON.stringify(data).substring(0, 200));
  // Vercel: return await kv.set(key, JSON.stringify(data));
  // Local: no persiste entre invocaciones
}

async function loadFromKV(key) {
  // Vercel: return JSON.parse(await kv.get(key));
  // Local: null
  return null;
}

// Endpoint principal - Vercel serverless function
async function handler(request, response) {
  try {
    const action = request.query.action || 'estado';

    if (action === 'estado') {
      return response.json({
        exito: true,
        precioBtcUsd: engine.getEstado().saldoDisponibleArs, // placeholder
        precioUsdtUsd: 1,
        estado: engine.getEstado(),
      });
    }

    if (action === 'ejecutar') {
      // Ejecutar un ciclo del bot
      const [btcUsd, usdtUsd] = await Promise.all([
        getBtcUsdPrice(),
        getUsdtUsdPrice(),
      ]);

      if (btcUsd === null) {
        return response.status(500).json({
          exito: false,
          error: 'No se pudieron obtener precios de mercado',
        });
      }

      // Ejecutar análisis
      const decision = engine.analizarYOperar(btcUsd, 
        engine.posicionesAbiertas.length > 0 ? engine.posicionesAbiertas[0].precioCompraUsd : btcUsd);

      // Ejecutar operación si hay señal
      if (decision.decision === 'comprar' && decision.montoSugerido) {
        const resultado = await engine.ejecutarCompra(
          'BTC/USDT', btcUsd, decision.montoSugerido
        );
        await saveToKV('engine_state', engine.getEstado());
        return response.json({
          exito: true,
          tipo: 'compra',
          precioBtcUsd: btcUsd,
          precioUsdtUsd: usdtUsd,
          decision: 'compra_ejecutada',
          estado: engine.getEstado(),
          resultado: resultado,
        });
      }

      if (decision.decision === 'vender' && decision.cantidad) {
        const posicion = engine.posicionesAbiertas.find(
          p => p.cantidadUsdt === decision.cantidad
        );
        if (posicion) {
          const resultado = await engine.ejecutarVenta(
            'BTC/USDT', btcUsd, decision.cantidad
          );
          await saveToKV('engine_state', engine.getEstado());
          return response.json({
            exito: true,
            tipo: 'venta',
            precioBtcUsD: btcUsd,
            precioUsdtUsd: usdtUsd,
            decision: 'venta_ejecutada',
            estado: engine.getEstado(),
            resultado: resultado,
          });
        }
      }

      // Sin operación esta vez
      await saveToKV('engine_state', engine.getEstado());
      return response.json({
        exito: true,
        decision: 'no_operar',
        razon: decision.razon,
        estado: engine.getEstado(),
      });
    }

    if (action === 'reiniciar') {
      engine = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: config.initialBalanceArs });
      engine.estado = 'activo';
      await saveToKV('engine_state', engine.getEstado());
      return response.json({ exito: true, mensaje: 'Bot reiniciado' });
    }

    if (action === 'pausar') {
      engine.estado = 'pausado';
      await saveToKV('engine_state', engine.getEstado());
      return response.json({ exito: true, mensaje: 'Bot pausado' });
    }

    if (action === 'reanudar') {
      engine.estado = 'activo';
      await saveToKV('engine_state', engine.getEstado());
      return response.json({ exito: true, mensaje: 'Bot reanudado' });
    }

    if (action === 'configurar') {
      const { values } = request.body || {};
      if (values) {
        if (values.initialBalanceArs !== undefined) {
          engine.balanceArs = parseInt(values.initialBalanceArs);
          engine.capitalInvertido = 0;
          engine.capitalDisponible = parseInt(values.initialBalanceArs);
        }
        if (values.maxPositions !== undefined) {
          engine.config.maxPositions = parseInt(values.maxPositions);
        }
        if (values.positionSizePct !== undefined) {
          engine.config.positionSizePct = parseFloat(values.positionSizePct);
        }
        await saveToKV('engine_state', engine.getEstado());
      }
      return response.json({ exito: true, mensaje: 'Configuración actualizada', estado: engine.getEstado() });
    }

    // Default: retornar estado
    return response.json({
      exito: true,
      estado: engine.getEstado(),
    });
  } catch (err) {
    console.error('Error en ciclo de bot:', err);
    return response.status(500).json({
      exito: false,
      error: err.message,
    });
  }
}

module.exports = { handler };