const { getBtcUsdPrice, getUsdtUsdPrice } = require('./prices');

const DEFAULT_CONFIG = {
  initialBalanceArs: 50000,
  commissionRate: 0.001,
  slippageRate: 0.0005,
  minOrderArs: 500,
  maxDailyLossPct: 0.05,
  maxInvestedPct: 0.8,
  reservePct: 0.5,
  maxPositions: 3,
  positionSizePct: 0.25,
};

class TradingEngine {
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.balanceArs = this.config.initialBalanceArs;
    this.balanceUsdt = 0;
    this.capitalInvertido = 0;
    this.capitalDisponible = this.config.initialBalanceArs;
    this.gananciasNetasRealizadas = 0;
    this.reservaGanancias = 0;
    this.perdidasDiariasAcumuladas = 0;
    this.ultimaPerdidaDiaria = 0;
    this.posicionesAbiertas = [];
    this.historialOperaciones = [];
    this.ultimaFecha = null;
    this.estado = 'activo';
    this.meta = {
      ciclos: 0,
      precioArs: null,
      precioUsd: null,
      tendenciaPct: null,
      ultimaDecision: null,
      razon: null,
      ultimaEjecucion: null,
    };
  }

  serialize() {
    return {
      config: this.config,
      balanceArs: this.balanceArs,
      balanceUsdt: this.balanceUsdt,
      capitalInvertido: this.capitalInvertido,
      capitalDisponible: this.capitalDisponible,
      gananciasNetasRealizadas: this.gananciasNetasRealizadas,
      reservaGanancias: this.reservaGanancias,
      perdidasDiariasAcumuladas: this.perdidasDiariasAcumuladas,
      ultimaPerdidaDiaria: this.ultimaPerdidaDiaria,
      posicionesAbiertas: this.posicionesAbiertas,
      historialOperaciones: this.historialOperaciones,
      ultimaFecha: this.ultimaFecha,
      estado: this.estado,
      meta: this.meta,
    };
  }

  static deserialize(obj, baseConfig = {}) {
    const engine = new TradingEngine({ ...baseConfig, ...(obj.config || {}) });
    const fields = [
      'balanceArs', 'balanceUsdt', 'capitalInvertido', 'capitalDisponible',
      'gananciasNetasRealizadas', 'reservaGanancias', 'perdidasDiariasAcumuladas',
      'ultimaPerdidaDiaria', 'posicionesAbiertas', 'historialOperaciones',
      'ultimaFecha', 'estado',
    ];
    for (const f of fields) {
      if (obj[f] !== undefined) engine[f] = obj[f];
    }
    if (obj.meta) engine.meta = { ...engine.meta, ...obj.meta };
    return engine;
  }

  _checkOperar() {
    const razones = [];
    if (this.estado !== 'activo') razones.push('bot_pausado');
    if (this.perdidasDiariasAcumuladas >= this.config.maxDailyLossPct * this.config.initialBalanceArs)
      razones.push('limite_perdidas_diarias');
    if (this.capitalInvertido >= this.config.maxInvestedPct * this.config.initialBalanceArs)
      razones.push('capital_invertido_maximo');
    if (this.posicionesAbiertas.length >= this.config.maxPositions) razones.push('maximo_posiciones');
    const permitido = razones.length === 0;
    // Log para debugging
    // console.log('_checkOperar return:', { permitido, razones });
    return { permitted: permitido, razones };
  }

  _puedeComprar(montoArs) {
    const puede = this.capitalDisponible - montoArs >= this.config.minOrderArs;
    // console.log('_puedeComprar montoArs:', montoArs, 'capitalDisponible:', this.capitalDisponible, 'puede:', puede);
    if (!puede) {
      return { permitted: false, razon: 'monto_abajo_minimo' };
    }
    return { permitted: true };
  }

  async ejecutarCompra(simbolo, precioUsd, montoArs) {
    // Step 1: Check operar
    const check = this._checkOperar();
    // console.log('Step 1 check.permitted:', check.permitted, 'check.razones:', check.razones);
    if (check.permitted === false) {
      return { ok: false, razon: 'restriccion:' + check.razones.join('|') };
    }

    // Step 2: Check comprar
    const comprar = this._puedeComprar(montoArs);
    // console.log('Step 2 comprar.permitted:', comprar.permitted, 'comprar.razon:', comprar.razon);
    if (comprar.permitted === false) {
      return { ok: false, razon: 'restriccion:' + comprar.razon };
    }

    // Step 3: Execute purchase
    const comision = montoArs * this.config.commissionRate;
    const montoNeto = montoArs - comision;
    const precioConSlippage = precioUsd * (1 + this.config.slippageRate);
    const cantidadUsdt = montoNeto / precioConSlippage;

    this.balanceArs -= montoArs;
    this.balanceUsdt += cantidadUsdt;
    this.capitalInvertido += montoArs;
    this.capitalDisponible = this.balanceArs;

    this.posicionesAbiertas.push({
      simbolo,
      precioCompraUsd: precioUsd,
      precioCompraConSlippage: precioConSlippage,
      cantidadUsdt,
      montoArs,
      comision,
      fecha: new Date().toISOString(),
    });

    this.historialOperaciones.push({
      tipo: 'compra',
      simbolo,
      montoArs,
      cantidadUsdt,
      precioUsd,
      precioConSlippage,
      comision,
      balanceDespues: this.balanceArs,
      fecha: new Date().toISOString(),
    });

    // console.log('Step 3 purchase complete, balanceArs now:', this.balanceArs);
    return {
      ok: true,
      tipo: 'compra',
      cantidadUsdt,
      montoArs,
      comision,
      balanceDespues: this.balanceArs,
    };
  }

  async ejecutarVenta(simbolo, precioUsd, cantidadUsdt) {
    const posicion = this.posicionesAbiertas.find(
      p => p.simbolo === simbolo && Math.abs(p.cantidadUsdt - cantidadUsdt) < 0.0001
    );
    if (!posicion) {
      return { ok: false, razon: 'posicion_no_encontrada' };
    }

    const precioConSlippage = precioUsd * (1 - this.config.slippageRate);
    const montoVentaBruto = cantidadUsdt * precioConSlippage;
    const comisionVenta = montoVentaBruto * this.config.commissionRate;
    const montoVentaNeto = montoVentaBruto - comisionVenta;
    const precioCompra = posicion.precioCompraUsd;
    const gananciaUsdt = cantidadUsdt * (precioConSlippage - precioCompra);
    const gananciaArs = gananciaUsdt;

    this.balanceArs += montoVentaNeto;
    this.balanceUsdt -= cantidadUsdt;
    this.capitalInvertido -= posicion.montoArs;
    this.capitalDisponible = this.balanceArs;

    this.posicionesAbiertas = this.posicionesAbiertas.filter(
      p => !(p.simbolo === simbolo && Math.abs(p.cantidadUsdt - cantidadUsdt) < 0.0001)
    );

    this.gananciasNetasRealizadas += gananciaArs;
    if (gananciaArs < 0) {
      this.perdidasDiariasAcumuladas += Math.abs(gananciaArs);
    }
    this.ultimaPerdidaDiaria = this.perdidasDiariasAcumuladas;

    if (gananciaArs > 0) {
      const reservaMonto = gananciaArs * this.config.reservePct;
      this.reservaGanancias += reservaMonto;
      this.gananciasNetasRealizadas -= reservaMonto;
    }

    this.historialOperaciones.push({
      tipo: 'venta',
      simbolo,
      cantidadUsdt,
      montoVentaNeto,
      precioUsd,
      precioConSlippage,
      comision: comisionVenta,
      gananciaArs,
      reservaAsignada: gananciaArs > 0 ? gananciaArs * this.config.reservePct : 0,
      balanceDespues: this.balanceArs,
      fecha: new Date().toISOString(),
    });

    return {
      ok: true,
      tipo: 'venta',
      montoVentaNeto,
      comision: comisionVenta,
      gananciaArs,
      reservaAsignada: gananciaArs > 0 ? gananciaArs * this.config.reservePct : 0,
      balanceDespues: this.balanceArs,
    };
  }

  analizarYOperar(precioBtcUsd, precioBtcAnteriorUsd) {
    const check = this._checkOperar();
    if (check.permitted === false) {
      return { decision: 'no_operar', razon: 'limite_alcanzado|' + check.razones.join('|') };
    }

    const cambioPct = ((precioBtcUsd - precioBtcAnteriorUsd) / precioBtcAnteriorUsd) * 100;

    if (cambioPct < -3) {
      const montoCompra = this.balanceArs * this.config.positionSizePct;
      if (montoCompra < this.config.minOrderArs) {
        return { decision: 'no_operar', razon: 'monto_orden_abajo_minimo' };
      }
      return { decision: 'comprar', detalle: 'señal_baixa', montoSugerido: montoCompra };
    } else if (cambioPct > 3 && this.posicionesAbiertas.length > 0) {
      const primera = this.posicionesAbiertas[0];
      return { decision: 'vender', simbolo: 'BTC/USDT', cantidad: primera.cantidadUsdt };
    }

    return { decision: 'no_operar', razon: 'senal_mercado_no_activ' };
  }

  getEstado() {
    return {
      modo: 'SIMULACION',
      estado: this.estado,
      saldoDisponibleArs: this.balanceArs,
      saldoUsdt: this.balanceUsdt,
      capitalInvertido: this.capitalInvertido,
      gananciasNetasRealizadas: this.gananciasNetasRealizadas,
      reservaGanancias: this.reservaGanancias,
      perdidasDiariasAcumuladas: this.perdidasDiariasAcumuladas,
      maxInvertidoPct: this.config.maxInvestedPct * 100,
      maxPosiciones: this.config.maxPositions,
      posicionesAbiertas: this.posicionesAbiertas.length,
      posiciones: this.posicionesAbiertas,
      comisionesTotales: this.historialOperaciones.reduce((s, o) => s + (o.comision || 0), 0),
      totalOperaciones: this.historialOperaciones.length,
      ultimasOperaciones: this.historialOperaciones.slice(-8),
      fechaUltimaActualizacion: new Date().toISOString(),
      // Metadatos de actividad (para que se vea que el bot trabaja)
      ciclos: this.meta.ciclos,
      precioArs: this.meta.precioArs,
      precioUsd: this.meta.precioUsd,
      tendenciaPct: this.meta.tendenciaPct,
      ultimaDecision: this.meta.ultimaDecision,
      razonDecision: this.meta.razon,
      ultimaEjecucion: this.meta.ultimaEjecucion,
    };
  }
}

module.exports = { TradingEngine, DEFAULT_CONFIG };