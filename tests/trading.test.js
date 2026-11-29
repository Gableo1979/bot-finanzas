const { TradingEngine, DEFAULT_CONFIG } = require('./api/trade');

let engine;

beforeEach(() => {
  engine = new TradingEngine({ ...DEFAULT_CONFIG, initialBalanceArs: 50000 });
  engine.estado = 'activo';
});

describe('TradingEngine - Simulación', () => {
  test('inicializa correctamente', () => {
    expect(engine.balanceArs).toBe(50000);
    expect(engine.capitalInvertido).toBe(0);
    expect(engine.posicionesAbiertas.length).toBe(0);
    expect(engine.estado).toBe('activo');
    expect(engine.balanceUsdt).toBe(0);
  });

  test('compra exitosa modifica balances', async () => {
    const resultado = await engine.ejecutarCompra('BTC/USDT', 50000, 1000);
    expect(resultado.ok).toBe(true);
    expect(engine.balanceArs).toBe(49000); // 50000 - 1000
    expect(engine.capitalInvertido).toBe(1000);
    expect(resultado.comision).toBe(1); // 1000 * 0.001
    expect(engine.balanceUsdt).toBeGreaterThan(0); // Recibimos USDT
  });

  test('deslizamiento afecta cantidad Usdt', async () => {
    const resultado = await engine.ejecutarCompra('BTC/USDT', 50000, 500);
    expect(resultado.ok).toBe(true);
    expect(resultado.cantidadUsdt).toBeDefined();
    expect(typeof resultado.cantidadUsdt).toBe('number');
    // Con slippage 0.05%, cantidad debe ser ligeramente menor a 500/50000
    expect(resultado.cantidadUsdt).toBeLessThan(500 / 50000);
  });

  test('máximo 3 posiciones abiertas', async () => {
    await engine.ejecutarCompra('BTC/USDT', 50000, 500);
    await engine.ejecutarCompra('BTC/USDT', 50000, 500);
    await engine.ejecutarCompra('BTC/USDT', 50000, 500);
    const ultima = await engine.ejecutarCompra('BTC/USDT', 50000, 500);
    expect(ultima.ok).toBe(false);
    expect(engine.posicionesAbiertas.length).toBe(3);
    expect(ultima.razon).toContain('posiciones');
  });

  test('venta actualiza capital invertido', async () => {
    await engine.ejecutarCompra('BTC/USDT', 50000, 1000);
    const pos = engine.posicionesAbiertas[0];
    const resultado = await engine.ejecutarVenta('BTC/USDT', 55000, pos.cantidadUsdt);
    expect(resultado.ok).toBe(true);
    expect(engine.capitalInvertido).toBe(0);
    expect(engine.balanceArs).toBeGreaterThan(49000);
  });

  test('motor decide no operar sin señales', async () => {
    const resultado = await engine.analizarYOperar(50000, 50000);
    expect(resultado.decision).toBe('no_operar');
  });

  test('saldo USDT y ARS diferenciados', () => {
    expect(engine.balanceUsdt).toBe(0);
    expect(engine.balanceArs).toBe(50000);
  });

  test('ganancia después de venta', async () => {
    await engine.ejecutarCompra('BTC/USDT', 50000, 1000);
    const pos = engine.posicionesAbiertas[0];
    const resultadoVenta = await engine.ejecutarVenta('BTC/USDT', 53000, pos.cantidadUsdt);
    expect(resultadoVenta.ok).toBe(true);
    expect(resultadoVenta.gananciaArs).toBeDefined();
  });

  test('comisiones acumuladas en historial', () => {
    engine.ejecutarCompra('BTC/USDT', 50000, 1000); // sync para testing
    const estado = engine.getEstado();
    expect(estado.ultimasOperaciones.length).toBeGreaterThan(0);
  });

  test('límite de pérdida diaria impide operaciones', async () => {
    engine.perdidasDiariasAcumuladas = 0.05 * 50000 + 1; // Superar el límite 5%
    engine.estado = 'activo';
    const resultado = await engine.analizarYOperar(48000, 50000);
    expect(resultado.decision).toBe('no_operar');
  });

  test('configuración personalizada', () => {
    const enginePersonalizado = new TradingEngine({
      initialBalanceArs: 100000,
      maxPositions: 5,
      commissionRate: 0.002,
    });
    expect(enginePersonalizado.balanceArs).toBe(100000);
    expect(enginePersonalizado.maxPositions).toBe(5);
    expect(enginePersonalizado.commissionRate).toBe(0.002);
  });
});