const { normalizarOperacion } = require('./historial');

const DEFAULT_CONFIG = {
  initialBalanceArs: 50000,
  commissionRate: 0.001,
  slippageRate: 0.0005,
  minOrderArs: 500,
  maxDailyLossPct: 0.05,
  maxInvestedPct: 0.8,
  reservePct: 0.5,
  maxPositions: 1,
  positionSizePct: 0.25,
};

function migrarPosicion(p = {}) {
  return {
    simbolo: p.simbolo || 'BTC/ARS',
    precioCompraArs: p.precioCompraArs ?? p.precioCompraUsd ?? p.precio ?? 0,
    precioCompraConSlippage: p.precioCompraConSlippage ?? 0,
    cantidadBtc: p.cantidadBtc ?? p.cantidadUsdt ?? 0,
    montoArs: p.montoArs ?? 0,
    comision: p.comision ?? 0,
    fecha: p.fecha || null,
  };
}

function migrarOperacion(o = {}) {
  const cantidadBtc = o.cantidadBtc ?? o.cantidadUsdt ?? 0;
  const montoArs = o.montoArs ?? o.montoVentaNeto ?? 0;
  const precioArs = o.precioArs ?? o.precioUsd ?? o.precio ?? 0;
  const ganancia = o.gananciaArs ?? o.resultadoArs ?? null;
  return {
    tipo: o.tipo || '',
    simbolo: o.simbolo || 'BTC/ARS',
    fecha: o.fecha || null,
    montoArs,
    cantidadBtc,
    precioArs,
    precioConSlippage: o.precioConSlippage ?? o.precioConSlippageUsd ?? 0,
    comision: o.comision ?? 0,
    resultadoArs: ganancia,
    gananciaArs: ganancia,
    reservaAsignada: o.reservaAsignada ?? 0,
    balanceDespues: o.balanceDespues ?? 0,
  };
}

class TradingEngine {
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.config.maxPositions = 1;
    this.balanceArs = this.config.initialBalanceArs;
    this.balanceBtc = 0;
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
      balanceBtc: this.balanceBtc,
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

  static deserialize(obj = {}, baseConfig = {}) {
    const engine = new TradingEngine({ ...baseConfig, ...(obj.config || {}) });
    const btc = obj.balanceBtc ?? obj.balanceUsdt ?? obj.saldoBtc ?? obj.saldoUsdt;
    if (btc !== undefined) engine.balanceBtc = Number(btc) || 0;

    const fields = [
      'balanceArs',
      'capitalInvertido',
      'capitalDisponible',
      'gananciasNetasRealizadas',
      'reservaGanancias',
      'perdidasDiariasAcumuladas',
      'ultimaPerdidaDiaria',
      'ultimaFecha',
      'estado',
    ];
    for (const f of fields) {
      if (obj[f] !== undefined) engine[f] = obj[f];
    }
    if (Array.isArray(obj.posicionesAbiertas)) {
      engine.posicionesAbiertas = obj.posicionesAbiertas.map(migrarPosicion);
    }
    if (Array.isArray(obj.historialOperaciones)) {
      engine.historialOperaciones = obj.historialOperaciones.map(migrarOperacion);
    }
    if (obj.meta) engine.meta = { ...engine.meta, ...obj.meta };
    return engine;
  }

  _checkOperar() {
    const razones = [];
    if (this.estado !== 'activo') razones.push('bot_pausado');
    if (
      this.perdidasDiariasAcumuladas >=
      this.config.maxDailyLossPct * this.config.initialBalanceArs
    ) {
      razones.push('limite_perdidas_diarias');
    }
    if (
      this.capitalInvertido >=
      this.config.maxInvestedPct * this.config.initialBalanceArs
    ) {
      razones.push('capital_invertido_maximo');
    }
    if (this.posicionesAbiertas.length >= this.config.maxPositions) {
      razones.push('maximo_posiciones');
    }
    return { permitted: razones.length === 0, razones };
  }

  _puedeComprar(montoArs) {
    const puede = this.capitalDisponible - montoArs >= this.config.minOrderArs;
    if (!puede) return { permitted: false, razon: 'monto_abajo_minimo' };
    return { permitted: true };
  }

  async ejecutarCompra(simbolo, precioArs, montoArs) {
    if (this.posicionesAbiertas.length > 0) {
      return { ok: false, razon: 'restriccion:ya_existe_posicion_abierta' };
    }
    const check = this._checkOperar();
    if (!check.permitted) {
      return { ok: false, razon: 'restriccion:' + check.razones.join('|') };
    }
    if (!(precioArs > 0) || !(montoArs > 0)) {
      return { ok: false, razon: 'parametros_invalidos' };
    }
    const comprar = this._puedeComprar(montoArs);
    if (!comprar.permitted) {
      return { ok: false, razon: 'restriccion:' + comprar.razon };
    }

    const comision = montoArs * this.config.commissionRate;
    const montoNeto = montoArs - comision;
    const precioConSlippage = precioArs * (1 + this.config.slippageRate);
    const cantidadBtc = montoNeto / precioConSlippage;
    const fecha = new Date().toISOString();

    this.balanceArs -= montoArs;
    this.balanceBtc += cantidadBtc;
    this.capitalInvertido += montoArs;
    this.capitalDisponible = this.balanceArs;

    this.posicionesAbiertas.push({
      simbolo,
      precioCompraArs: precioArs,
      precioCompraConSlippage: precioConSlippage,
      cantidadBtc,
      montoArs,
      comision,
      fecha,
    });

    this.historialOperaciones.push({
      tipo: 'compra',
      simbolo,
      fecha,
      montoArs,
      cantidadBtc,
      precioArs,
      precioConSlippage,
      comision,
      resultadoArs: null,
      gananciaArs: null,
      reservaAsignada: 0,
      balanceDespues: this.balanceArs,
    });

    return {
      ok: true,
      tipo: 'compra',
      cantidadBtc,
      montoArs,
      comision,
      balanceDespues: this.balanceArs,
    };
  }

  async ejecutarVenta(simbolo, precioArs, cantidadBtc) {
    const epsilon = Math.max(1e-12, Math.abs(cantidadBtc) * 1e-9);
    const posicion = this.posicionesAbiertas.find(
      (p) => p.simbolo === simbolo && Math.abs(p.cantidadBtc - cantidadBtc) <= epsilon
    );
    if (!posicion) return { ok: false, razon: 'posicion_no_encontrada' };
    if (!(precioArs > 0) || !(cantidadBtc > 0)) {
      return { ok: false, razon: 'parametros_invalidos' };
    }

    const precioConSlippage = precioArs * (1 - this.config.slippageRate);
    const montoVentaBruto = cantidadBtc * precioConSlippage;
    const comisionVenta = montoVentaBruto * this.config.commissionRate;
    const montoVentaNeto = montoVentaBruto - comisionVenta;
    const gananciaArs = montoVentaNeto - posicion.montoArs;

    this.balanceArs += montoVentaNeto;
    this.balanceBtc -= cantidadBtc;
    if (Math.abs(this.balanceBtc) < 1e-12) this.balanceBtc = 0;
    this.capitalInvertido -= posicion.montoArs;
    if (this.capitalInvertido < 0) this.capitalInvertido = 0;
    this.capitalDisponible = this.balanceArs;
    this.posicionesAbiertas = this.posicionesAbiertas.filter((p) => p !== posicion);

    this.gananciasNetasRealizadas += gananciaArs;
    if (gananciaArs < 0) {
      this.perdidasDiariasAcumuladas += Math.abs(gananciaArs);
    }
    this.ultimaPerdidaDiaria = this.perdidasDiariasAcumuladas;

    const reservaAsignada = gananciaArs > 0 ? gananciaArs * this.config.reservePct : 0;
    if (reservaAsignada > 0) {
      this.reservaGanancias += reservaAsignada;
      this.gananciasNetasRealizadas -= reservaAsignada;
    }

    const fecha = new Date().toISOString();
    this.historialOperaciones.push({
      tipo: 'venta',
      simbolo,
      fecha,
      montoArs: montoVentaNeto,
      cantidadBtc,
      precioArs,
      precioConSlippage,
      comision: comisionVenta,
      resultadoArs: gananciaArs,
      gananciaArs,
      reservaAsignada,
      balanceDespues: this.balanceArs,
    });

    return {
      ok: true,
      tipo: 'venta',
      montoVentaNeto,
      comision: comisionVenta,
      gananciaArs,
      reservaAsignada,
      balanceDespues: this.balanceArs,
    };
  }

  getEstado() {
    return {
      modo: 'SIMULACION',
      estado: this.estado,
      saldoDisponibleArs: this.balanceArs,
      saldoBtc: this.balanceBtc,
      capitalInvertido: this.capitalInvertido,
      gananciasNetasRealizadas: this.gananciasNetasRealizadas,
      reservaGanancias: this.reservaGanancias,
      perdidasDiariasAcumuladas: this.perdidasDiariasAcumuladas,
      maxInvertidoPct: this.config.maxInvestedPct * 100,
      maxPosiciones: this.config.maxPositions,
      posicionesAbiertas: this.posicionesAbiertas.length,
      posiciones: this.posicionesAbiertas,
      comisionesTotales: this.historialOperaciones.reduce(
        (s, o) => s + (o.comision || 0),
        0
      ),
      totalOperaciones: this.historialOperaciones.length,
      ultimasOperaciones: this.historialOperaciones
        .slice(-8)
        .map(normalizarOperacion),
      fechaUltimaActualizacion: new Date().toISOString(),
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
