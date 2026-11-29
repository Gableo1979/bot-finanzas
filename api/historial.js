const TZ_AR = 'America/Argentina/Buenos_Aires';

function numero(valor, decimales = 2) {
  const n = Number(valor);
  const seguro = Number.isFinite(n) ? n : 0;
  return seguro.toFixed(decimales).replace('.', ',');
}

function fechaArgentina(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const partes = new Intl.DateTimeFormat('es-AR', {
    timeZone: TZ_AR,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(d)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});
  return `${partes.day}/${partes.month}/${partes.year} ${partes.hour}:${partes.minute}:${partes.second}`;
}

// Normaliza operaciones nuevas y viejas (cantidadUsdt/montoVentaNeto/precioUsd)
function normalizarOperacion(o = {}) {
  const cantidadBtc = o.cantidadBtc ?? o.cantidadUsdt ?? 0;
  const montoArs = o.montoArs ?? o.montoVentaNeto ?? 0;
  const precioArs = o.precioArs ?? o.precioUsd ?? o.precio ?? 0;
  const ganancia = o.gananciaArs ?? o.resultadoArs ?? null;
  return {
    tipo: o.tipo || '',
    fecha: o.fecha || null,
    activo: o.simbolo || 'BTC/ARS',
    montoArs: Number(montoArs) || 0,
    cantidadBtc: Number(cantidadBtc) || 0,
    precioArs: Number(precioArs) || 0,
    precioConSlippage: Number(o.precioConSlippage ?? o.precioConSlippageUsd ?? 0) || 0,
    comision: Number(o.comision) || 0,
    resultadoArs: ganancia === null ? null : Number(ganancia) || 0,
    gananciaArs: ganancia === null ? null : Number(ganancia) || 0,
    reservaAsignada: Number(o.reservaAsignada) || 0,
    balanceDespues: Number(o.balanceDespues) || 0,
  };
}

// Historial paginado, del más reciente al más antiguo
function paginarHistorial(engine, limit = 20, offset = 0) {
  const total = engine.historialOperaciones.length;
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  const todas = engine.historialOperaciones
    .slice()
    .reverse()
    .map(normalizarOperacion);
  const items = todas.slice(off, off + lim);
  return {
    total,
    limit: lim,
    offset: off,
    hayMas: off + lim < total,
    items,
  };
}

function escaparCsv(valor) {
  const s = String(valor ?? '');
  if (/[;"\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// CSV compatible con Excel/LibreOffice en Argentina: BOM UTF-8, separador ";"
// y decimales con coma.
function generarCsv(engine) {
  const encabezados = [
    'Tipo',
    'Fecha (Argentina)',
    'Activo',
    'Importe ARS',
    'Cantidad BTC',
    'Precio ARS',
    'Comision ARS',
    'Resultado ARS',
    'Reserva ARS',
    'Saldo ARS',
  ];
  const filas = engine.historialOperaciones
    .slice()
    .reverse()
    .map(normalizarOperacion)
    .map((o) =>
      [
        o.tipo,
        fechaArgentina(o.fecha),
        o.activo,
        numero(o.montoArs),
        numero(o.cantidadBtc, 8),
        numero(o.precioArs),
        numero(o.comision),
        o.resultadoArs === null ? '' : numero(o.resultadoArs),
        numero(o.reservaAsignada),
        numero(o.balanceDespues),
      ]
        .map(escaparCsv)
        .join(';')
    );
  return '\uFEFF' + [encabezados.join(';'), ...filas].join('\r\n') + '\r\n';
}

module.exports = {
  normalizarOperacion,
  paginarHistorial,
  generarCsv,
  fechaArgentina,
  numero,
};
