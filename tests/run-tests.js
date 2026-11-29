const assert = require('assert');
const { TradingEngine, DEFAULT_CONFIG } = require('../api/trade');
const { normalizarOperacion, paginarHistorial, generarCsv, fechaArgentina } = require('../api/historial');
const api = require('../api/index');

let pasaron = 0;
let fallaron = 0;

async function test(nombre, fn) {
  try {
    await fn();
    pasaron += 1;
    console.log('OK   ' + nombre);
  } catch (err) {
    fallaron += 1;
    console.error('FAIL ' + nombre + ': ' + err.message);
  }
}

function engineNuevo() {
  const e = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: 50000 });
  e.estado = 'activo';
  return e;
}

(async () => {
  await test('inicializa con saldoBtc y una sola posición', () => {
    const e = engineNuevo();
    assert.strictEqual(e.balanceArs, 50000);
    assert.strictEqual(e.balanceBtc, 0);
    assert.strictEqual(e.config.maxPositions, 1);
    assert.strictEqual(e.posicionesAbiertas.length, 0);
    assert.strictEqual(e.estado, 'activo');
  });

  await test('compra en ARS calcula comisión y BTC', async () => {
    const e = engineNuevo();
    const r = await e.ejecutarCompra('BTC/ARS', 95000000, 1000);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(e.balanceArs, 49000);
    assert.strictEqual(r.comision, 1);
    assert.ok(e.balanceBtc > 0);
    assert.strictEqual(e.historialOperaciones[0].cantidadBtc > 0, true);
    assert.strictEqual(e.historialOperaciones[0].precioArs, 95000000);
  });

  await test('slippage reduce la cantidad de BTC', async () => {
    const e = engineNuevo();
    const r = await e.ejecutarCompra('BTC/ARS', 50000, 500);
    assert.ok(r.cantidadBtc < 500 / 50000);
  });

  await test('no compra si ya hay una posición abierta', async () => {
    const e = engineNuevo();
    const primera = await e.ejecutarCompra('BTC/ARS', 50000, 1000);
    const segunda = await e.ejecutarCompra('BTC/ARS', 50000, 1000);
    assert.strictEqual(primera.ok, true);
    assert.strictEqual(segunda.ok, false);
    assert.ok(segunda.razon.includes('posicion_abierta'));
    assert.strictEqual(e.posicionesAbiertas.length, 1);
  });

  await test('venta calcula comisión y resultado', async () => {
    const e = engineNuevo();
    await e.ejecutarCompra('BTC/ARS', 50000, 1000);
    const pos = e.posicionesAbiertas[0];
    const r = await e.ejecutarVenta('BTC/ARS', 55000, pos.cantidadBtc);
    assert.strictEqual(r.ok, true);
    assert.ok(r.comision > 0);
    assert.ok(r.gananciaArs > 0);
    assert.strictEqual(e.capitalInvertido, 0);
    assert.strictEqual(e.balanceBtc, 0);
    assert.ok(e.balanceArs > 49000);
    assert.strictEqual(e.historialOperaciones.length, 2);
    assert.strictEqual(e.historialOperaciones[1].tipo, 'venta');
  });

  await test('migración saldoUsdt/cantidadUsdt a saldoBtc/cantidadBtc', () => {
    const viejo = {
      config: { initialBalanceArs: 50000 },
      balanceArs: 37500,
      balanceUsdt: 0.00013067,
      capitalInvertido: 12500,
      capitalDisponible: 37500,
      posicionesAbiertas: [{
        simbolo: 'BTC/ARS',
        precioCompraUsd: 95519763,
        cantidadUsdt: 0.00013067,
        montoArs: 12500,
        comision: 12.5,
        fecha: '2026-11-29T05:53:26.271Z',
      }],
      historialOperaciones: [{
        tipo: 'compra',
        simbolo: 'BTC/ARS',
        cantidadUsdt: 0.00013067,
        montoArs: 12500,
        precioUsd: 95519763,
        comision: 12.5,
        balanceDespues: 37500,
        fecha: '2026-11-29T05:53:26.271Z',
      }],
      meta: { ciclos: 1 },
      estado: 'activo',
    };
    const e = TradingEngine.deserialize(viejo, {});
    assert.strictEqual(e.balanceBtc, 0.00013067);
    assert.strictEqual(e.posicionesAbiertas[0].cantidadBtc, 0.00013067);
    assert.strictEqual(e.posicionesAbiertas[0].precioCompraArs, 95519763);
    assert.strictEqual(e.historialOperaciones[0].cantidadBtc, 0.00013067);
    assert.strictEqual(e.historialOperaciones[0].precioArs, 95519763);
    assert.strictEqual(e.config.maxPositions, 1);
    assert.strictEqual(e.meta.ciclos, 1);
    const estado = e.getEstado();
    assert.strictEqual(estado.saldoBtc, 0.00013067);
    assert.strictEqual(estado.saldoUsdt, undefined);
  });

  await test('normalizarOperacion acepta campos viejos y nuevos', () => {
    const vieja = normalizarOperacion({
      tipo: 'venta', simbolo: 'BTC/ARS', cantidadUsdt: 0.0002,
      montoVentaNeto: 19000, precioUsd: 95000000, comision: 19,
      gananciaArs: 500, reservaAsignada: 250, balanceDespues: 57000,
      fecha: '2026-11-29T05:53:26.271Z',
    });
    assert.strictEqual(vieja.cantidadBtc, 0.0002);
    assert.strictEqual(vieja.montoArs, 19000);
    assert.strictEqual(vieja.precioArs, 95000000);
    assert.strictEqual(vieja.resultadoArs, 500);
    assert.strictEqual(vieja.activo, 'BTC/ARS');
  });

  await test('historial paginado del más reciente al más antiguo', () => {
    const e = engineNuevo();
    for (let i = 0; i < 5; i += 1) {
      e.historialOperaciones.push({
        tipo: 'compra', simbolo: 'BTC/ARS', fecha: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString(),
        montoArs: 1000 + i, cantidadBtc: 0.0001, precioArs: 95000000, comision: 1,
        resultadoArs: null, reservaAsignada: 0, balanceDespues: 49000,
      });
    }
    const p1 = paginarHistorial(e, 2, 0);
    const p2 = paginarHistorial(e, 2, 2);
    assert.strictEqual(p1.total, 5);
    assert.strictEqual(p1.items.length, 2);
    assert.strictEqual(p1.hayMas, true);
    assert.ok(p1.items[0].fecha > p1.items[1].fecha);
    assert.strictEqual(p2.items.length, 2);
    assert.ok(p2.items[0].montoArs < p1.items[1].montoArs);
  });

  await test('CSV con BOM, separador ; y fecha Argentina', async () => {
    const e = engineNuevo();
    await e.ejecutarCompra('BTC/ARS', 95000000, 1000);
    const csv = generarCsv(e);
    assert.strictEqual(csv.charCodeAt(0), 0xFEFF);
    assert.ok(csv.startsWith('\uFEFFTipo;Fecha (Argentina);Activo;Importe ARS;'));
    assert.ok(csv.includes(';'));
    assert.ok(csv.includes('COMPRA') === false);
    assert.ok(csv.includes('compra'));
    const linea = csv.split('\r\n')[1];
    const columnas = linea.split(';');
    assert.strictEqual(columnas.length, 10);
    assert.ok(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/.test(columnas[1]));
    assert.ok(columnas[3].includes(','));
  });

  await test('fechaArgentina usa zona horaria AR', () => {
    const f = fechaArgentina('2026-11-29T05:53:26.271Z');
    assert.ok(/^\d{2}\/\d{2}\/2026 0[23]:\d{2}:\d{2}$/.test(f));
  });

  await test('fallo de CoinGecko no modifica capital ni historial', async () => {
    const e = engineNuevo();
    const antes = e.serialize();
    const r = await api.ejecutarCiclo(e, {
      getBtcPrice: async () => null,
      getBtcHistoryArs: async () => null,
    });
    assert.strictEqual(r.exito, false);
    assert.strictEqual(r.error, 'no_precios');
    assert.ok(r.mensaje.includes('No se modificó el estado'));
    assert.strictEqual(e.balanceArs, antes.balanceArs);
    assert.strictEqual(e.balanceBtc, antes.balanceBtc);
    assert.strictEqual(e.historialOperaciones.length, antes.historialOperaciones.length);
    assert.strictEqual(e.meta.ciclos, 0);
  });

  await test('ciclo con precios válidos actualiza meta y decide', async () => {
    const e = engineNuevo();
    const precios = Array.from({ length: 30 }, (_, i) => 100 + i);
    const r = await api.ejecutarCiclo(e, {
      getBtcPrice: async () => ({ ars: 130, usd: 60000 }),
      getBtcHistoryArs: async () => precios,
    });
    assert.strictEqual(r.exito, true);
    assert.strictEqual(r.decision, 'comprar');
    assert.strictEqual(e.meta.ciclos, 1);
    assert.strictEqual(e.meta.precioArs, 130);
    assert.strictEqual(e.posicionesAbiertas.length, 1);
    assert.strictEqual(e.historialOperaciones.length, 1);
  });

  await test('bloqueo temporal evita doble ciclo (sin KV)', async () => {
    if (api.KV_ENABLED) return;
    const primero = await api.adquirirLock('a');
    const segundo = await api.adquirirLock('b');
    assert.strictEqual(primero, true);
    assert.strictEqual(segundo, false);
    await api.liberarLock('a');
    const tercero = await api.adquirirLock('c');
    assert.strictEqual(tercero, true);
    await api.liberarLock('c');
  });

  console.log('\n' + pasaron + ' pruebas pasaron, ' + fallaron + ' fallaron');
  if (fallaron > 0) process.exit(1);
})();
