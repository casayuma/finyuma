// Lógica de "Incidencias" (V1 — solo conteos, sin nómina en dinero todavía).
//
// Idea central: un líder YA está poniendo las incidencias cuando captura el
// horario de su quincena en la Bitácora de Turnos (Horarios) — si marca a
// alguien como FALTA, PSG, INC o VACACIONES en vez de un horario real, eso
// ES la incidencia. Esta función lee esos mismos documentos de
// "schedules" y cuenta, por colaborador y por quincena, cuántos días tuvo
// de cada código. Así administración ya no pide un archivo aparte: solo
// entra aquí y descarga lo que los líderes ya capturaron.
//
// Lo que SÍ sigue siendo captura manual (todavía no hay de dónde
// derivarlo solo): Días Festivo trabajado (DF), Descanso trabajado (DT),
// Horas extra (HE), Prima dominical (PD) y Aguinaldo en días (AGUI). Y
// todo lo que es dinero (sueldo, bono, préstamos...) se deja para un
// siguiente paso — ahí ni siquiera tenemos el sueldo mensual de cada
// quien, a propósito (ver nota de privacidad en nomina.js).
//
// Nota conocida y no resuelta aquí: SUSPENSIÓN (suspensión disciplinaria,
// sin goce) no tiene columna propia — igual que en el Excel original de
// Casa Yuma — así que por ahora no resta de "días trabajados". Si se
// necesita, es un campo nuevo a agregar más adelante.
const { addDaysISO, mondayOfISO } = require("./dates");

const SLUGS = ["administracion", "restaurante", "cocina", "mantenimiento", "amadellaves", "recepcion"];

// Debe coincidir exactamente con los códigos de SHIFT_PRESETS en
// horarios.html — si ahí cambia el texto de un código, hay que
// actualizarlo aquí también.
const AUTO_FIELD_BY_CODE = {
  FALTA: "faltas",
  PSG: "psg",
  INC: "incEgRt",
  VACACIONES: "vac",
};

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

function pad2(x) {
  return String(x).padStart(2, "0");
}

// Día 0 del mes siguiente == último día de "mes" (1-12).
function daysInMonth(anio, mes) {
  return new Date(Date.UTC(anio, mes, 0)).getUTCDate();
}

function periodoRango(anio, mes, quincena) {
  const mm = pad2(mes);
  if (quincena === "Q2") {
    const ultimo = daysInMonth(anio, mes);
    return { fechaInicio: `${anio}-${mm}-16`, fechaFin: `${anio}-${mm}-${pad2(ultimo)}`, diasPeriodo: ultimo - 15 };
  }
  return { fechaInicio: `${anio}-${mm}-01`, fechaFin: `${anio}-${mm}-15`, diasPeriodo: 15 };
}

function periodoId(anio, mes, quincena) {
  return `${anio}-${pad2(mes)}-${quincena === "Q2" ? "Q2" : "Q1"}`;
}

// Lunes de cada semana que toca el rango [fechaInicio, fechaFin].
function weekStartsEnRango(fechaInicio, fechaFin) {
  const starts = [];
  let cur = mondayOfISO(fechaInicio);
  while (cur <= fechaFin) {
    starts.push(cur);
    cur = addDaysISO(cur, 7);
  }
  return starts;
}

// Misma forma que deptRows() en horarios.html — un colaborador por fila,
// sin importar si el departamento usa "employees" o "groups".
function deptRows(departments, slug) {
  const d = departments[slug];
  if (!d) return [];
  if (d.groups) {
    const out = [];
    d.groups.forEach((g) => {
      (g.employees || []).forEach((e) => out.push({ clave: e.clave, nombre: e.nombre, puesto: e.puesto }));
    });
    return out;
  }
  return (d.employees || []).map((e) => ({ clave: e.clave, nombre: e.nombre, puesto: e.puesto }));
}

function esVacante(clave) {
  return String(clave || "").indexOf("VAC-") === 0;
}

// Cuenta, para un colaborador de un departamento dado, cuántos días de
// cada código especial tuvo DENTRO del rango exacto del periodo (no de
// toda la semana del documento) usando los schedules ya traídos.
function tallyAuto(clave, slug, scheduleDocsByKey, fechaInicio, fechaFin, weekStarts) {
  const out = { faltas: 0, psg: 0, incEgRt: 0, vac: 0 };
  weekStarts.forEach((ws) => {
    const doc = scheduleDocsByKey[slug + "__" + ws];
    if (!doc) return;
    const arr = (doc.shifts && doc.shifts[clave]) || [];
    for (let i = 0; i < 7; i++) {
      const fecha = addDaysISO(ws, i);
      if (fecha < fechaInicio || fecha > fechaFin) continue;
      const field = AUTO_FIELD_BY_CODE[arr[i]];
      if (field) out[field]++;
    }
  });
  return out;
}

// Para el cruce con el reloj checador (Stage 5): a diferencia de tallyAuto
// (que solo CUENTA los códigos especiales), esto regresa el valor crudo de
// cada día del periodo tal como está en Horarios (un horario real tipo
// "07:00 - 15:00", o un código como DESCANSO/FALTA/VACACIONES/etc., o "" si
// no hay nada capturado todavía) — así el cliente puede comparar, día por
// día, contra las marcas del reloj checador.
function diasDetalle(clave, slug, scheduleDocsByKey, fechaInicio, fechaFin, weekStarts) {
  const out = {};
  weekStarts.forEach((ws) => {
    const doc = scheduleDocsByKey[slug + "__" + ws];
    const arr = doc && doc.shifts && doc.shifts[clave];
    for (let i = 0; i < 7; i++) {
      const fecha = addDaysISO(ws, i);
      if (fecha < fechaInicio || fecha > fechaFin) continue;
      out[fecha] = (arr && arr[i]) || "";
    }
  });
  return out;
}

module.exports = {
  SLUGS, n, daysInMonth, periodoRango, periodoId, weekStartsEnRango, deptRows, esVacante, tallyAuto, AUTO_FIELD_BY_CODE,
  diasDetalle,
};
