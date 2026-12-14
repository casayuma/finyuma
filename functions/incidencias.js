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
// Día Festivo trabajado (DF) y Prima Dominical (PD) TAMBIÉN se derivan
// solos de Horarios (no hace falta capturarlos a mano): si el horario de
// ese día es un turno real (trae un horario tipo "07:00 - 15:00", no un
// código como DESCANSO/FALTA/etc.) y ese día cae en un día de descanso
// obligatorio (Art. 74 LFT) o en domingo, cuenta como DF o PD
// respectivamente — ver festivosLFT() y tallyAuto() más abajo.
//
// Lo que SÍ sigue siendo captura manual (todavía no hay de dónde
// derivarlo solo, porque Horarios no distingue "trabajó su descanso" ni
// cuántas horas de más hizo): Descanso trabajado (DT), Horas extra (HE) y
// Aguinaldo en días (AGUI).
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

// Un horario real siempre trae dígitos (p.ej. "07:00 - 15:00"); los
// códigos especiales (DESCANSO, FALTA, VACACIONES...) no. Igual que
// esTurno() en horarios.html/incidencias.html.
const ES_TURNO_RE = /\d/;
function esTurnoAuto(v) {
  return ES_TURNO_RE.test(v || "");
}

// n-ésimo "weekday" (0=domingo..6=sábado) de un mes dado, como fecha ISO.
function nthWeekdayOfMonth(anio, mes, weekday, n) {
  const first = new Date(Date.UTC(anio, mes - 1, 1));
  const firstWeekday = first.getUTCDay();
  let diff = weekday - firstWeekday;
  if (diff < 0) diff += 7;
  const day = 1 + diff + (n - 1) * 7;
  return `${anio}-${pad2(mes)}-${pad2(day)}`;
}

// Días de descanso obligatorio del Art. 74 LFT para un año dado (fechas
// ISO). No incluye la fracción excepcional del "1o. de diciembre de cada
// seis años" (transmisión del Poder Ejecutivo Federal) — ocurre una vez
// por sexenio (la próxima hacia 2030) y no afecta ninguna quincena actual;
// si alguna vez hace falta, se agrega aquí.
function festivosLFT(anio) {
  return [
    `${anio}-01-01`, // 1 de enero
    nthWeekdayOfMonth(anio, 2, 1, 1), // primer lunes de febrero (conmemora el 5 de febrero)
    nthWeekdayOfMonth(anio, 3, 1, 3), // tercer lunes de marzo (conmemora el 21 de marzo)
    `${anio}-05-01`, // 1 de mayo
    `${anio}-09-16`, // 16 de septiembre
    nthWeekdayOfMonth(anio, 11, 1, 3), // tercer lunes de noviembre (conmemora el 20 de noviembre)
    `${anio}-12-25`, // 25 de diciembre
  ];
}

function esDomingo(fechaISO) {
  const [y, m, d] = fechaISO.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
}

// Cuenta, para un colaborador de un departamento dado, cuántos días de
// cada código especial tuvo DENTRO del rango exacto del periodo (no de
// toda la semana del documento) usando los schedules ya traídos. También
// cuenta DF (día festivo trabajado) y PD (domingo trabajado) cuando ese
// día tiene un horario real capturado — no hace falta que el líder marque
// nada especial, basta con que ponga el horario normal de ese día.
function tallyAuto(clave, slug, scheduleDocsByKey, fechaInicio, fechaFin, weekStarts, anio) {
  const out = { faltas: 0, psg: 0, incEgRt: 0, vac: 0, df: 0, pd: 0 };
  const festivos = anio ? festivosLFT(anio) : [];
  weekStarts.forEach((ws) => {
    const doc = scheduleDocsByKey[slug + "__" + ws];
    if (!doc) return;
    const arr = (doc.shifts && doc.shifts[clave]) || [];
    for (let i = 0; i < 7; i++) {
      const fecha = addDaysISO(ws, i);
      if (fecha < fechaInicio || fecha > fechaFin) continue;
      const valor = arr[i];
      const field = AUTO_FIELD_BY_CODE[valor];
      if (field) out[field]++;
      if (esTurnoAuto(valor)) {
        if (festivos.indexOf(fecha) !== -1) out.df++;
        if (esDomingo(fecha)) out.pd++;
      }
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
  diasDetalle, festivosLFT,
};
