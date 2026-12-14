/**
 * Cloud Functions de la Bitácora de Turnos — Casa Yuma.
 *
 * loginStart / loginSubmit / saveSchedule: llamadas desde el cliente
 * (Firebase Web SDK, httpsCallable). El PIN nunca sale del servidor, y
 * saveSchedule siempre vuelve a comprobar aquí — nunca confía en lo que el
 * navegador diga que es su "scope".
 *
 * syncNomina / syncOcupacion: corren solas, programadas (Cloud Scheduler),
 * igual que los triggers de las versiones anteriores.
 */
const crypto = require("crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { onCall } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineString } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

const { computeLoginUsers } = require("./departments");
const { DEFAULT_DEPARTMENTS } = require("./seed");
const { fetchNominaDepartments } = require("./nomina");
const { fetchOccupancyFromSheet } = require("./dashboardSheet");
const { fetchNominaPrivadaFromSheet } = require("./nominaPrivada");
const { mxTodayISO, addDaysISO, mondayOfISO } = require("./dates");
const {
  SLUGS: INC_SLUGS, n: incN, periodoRango, periodoId, weekStartsEnRango, deptRows: incDeptRows, esVacante, tallyAuto, diasDetalle,
} = require("./incidencias");

initializeApp();
const db = getFirestore();

function hashPin(clave, pin) {
  return crypto.createHash("sha256").update(clave + ":" + pin).digest("hex");
}

// Igual que Data.gs/Config.gs en las versiones anteriores: si el documento
// de configuración todavía no existe (proyecto recién desplegado, antes de
// la primera corrida de syncNomina), lo crea con la copia de respaldo —
// así el cliente (que lee este documento directo, en vivo) nunca se queda
// viendo "sin departamentos" mientras espera el primer sync.
async function getDepartments() {
  const ref = db.collection("config").doc("departments");
  const snap = await ref.get();
  if (snap.exists) return snap.data();
  await ref.set(DEFAULT_DEPARTMENTS);
  return DEFAULT_DEPARTMENTS;
}

/* ================= login ================= */

// Paso 1: el cliente ya eligió su nombre de una lista (nunca escribe
// libremente), esto solo confirma si ya tiene PIN o va a crear uno.
exports.loginStart = onCall(async (request) => {
  const clave = String((request.data && request.data.clave) || "");
  const departments = await getDepartments();
  const users = computeLoginUsers(departments);
  const u = users.find((x) => x.clave === clave);
  if (!u) return { ok: false, error: "Colaborador no encontrado." };

  const userRef = db.collection("users").doc(clave);
  const userSnap = await userRef.get();
  let rec;
  if (!userSnap.exists) {
    rec = { clave, nombre: u.nombre, scope: u.scope, pinHash: "" };
    await userRef.set(rec);
  } else {
    rec = userSnap.data();
  }
  return { ok: true, clave, nombre: rec.nombre || u.nombre, scope: rec.scope || u.scope, tienePin: !!rec.pinHash };
});

// Paso 2: verifica el PIN (o lo crea la primera vez). Nunca regresa el
// hash al cliente — solo ok/error y, si todo bien, la sesión.
exports.loginSubmit = onCall(async (request) => {
  const data = request.data || {};
  const clave = String(data.clave || "");
  const pin = String(data.pin || "");
  const pin2 = data.pin2 == null ? null : String(data.pin2);
  if (!/^\d{4,6}$/.test(pin)) return { ok: false, error: "El PIN debe ser de 4 a 6 dígitos." };

  const userRef = db.collection("users").doc(clave);
  const userSnap = await userRef.get();
  if (!userSnap.exists) return { ok: false, error: "Colaborador no encontrado, vuelve a intentar." };
  const rec = userSnap.data();

  if (rec.pinHash) {
    if (hashPin(clave, pin) !== rec.pinHash) return { ok: false, error: "PIN incorrecto." };
  } else {
    if (pin !== pin2) return { ok: false, error: "Los PIN no coinciden." };
    await userRef.update({ pinHash: hashPin(clave, pin) });
  }
  return { ok: true, session: { clave, nombre: rec.nombre, scope: rec.scope } };
});

/* ================= guardar horario ================= */

exports.saveSchedule = onCall(async (request) => {
  const data = request.data || {};
  const clave = String(data.clave || "");
  const slug = String(data.slug || "");
  const weekStart = String(data.weekStart || "");
  const shifts = data.shifts || {};
  const notes = data.notes || {};
  if (!clave || !slug || !weekStart) return { ok: false, error: "Solicitud incompleta." };

  const userSnap = await db.collection("users").doc(clave).get();
  if (!userSnap.exists) return { ok: false, error: "Sesión inválida — vuelve a iniciar sesión." };
  const rec = userSnap.data();
  if (rec.scope !== "all" && rec.scope !== slug) {
    return { ok: false, error: "No autorizado para editar este departamento." };
  }

  const updatedAt = new Date().toISOString();
  const docId = slug + "__" + weekStart;
  await db.collection("schedules").doc(docId).set({
    slug, weekStart, shifts, notes, updatedAt, updatedBy: rec.nombre,
  });
  return { ok: true, updatedAt, updatedBy: rec.nombre };
});

/* ================= sincronización programada ================= */

const NOMINA_CSV_URL = defineString("NOMINA_CSV_URL", { default: "" });

exports.syncNomina = onSchedule(
  { schedule: "every 24 hours", timeZone: "America/Mexico_City" },
  async () => {
    const url = NOMINA_CSV_URL.value();
    if (!url) { logger.info("NOMINA_CSV_URL no configurado — se omite."); return; }
    const deptRef = db.collection("config").doc("departments");
    const snap = await deptRef.get();
    const current = snap.exists ? snap.data() : null;
    let fresh;
    try {
      fresh = await fetchNominaDepartments(url);
    } catch (err) {
      logger.error("Error leyendo CSV de nómina: " + err);
      return;
    }
    if (current && JSON.stringify(current) === JSON.stringify(fresh)) {
      logger.info("Nómina sin cambios.");
      return;
    }
    await deptRef.set(fresh);
    logger.info("Nómina actualizada.");
  }
);

// Cuántas semanas COMPLETAS además de la actual se calculan cada corrida —
// para que un líder pueda ver la ocupación esperada al armar el horario de
// semanas que todavía no llegan (antes solo existía el dato de "esta
// semana", y navegar a futuro se quedaba sin nada). 8 = ~2 meses de
// margen. Nota: solo las primeras ~2 semanas traen dato real — ver
// dashboardSheet.js.
const OCC_WEEKS_AHEAD = 8;

// syncOcupacion YA NO le pide su propio token a Cloudbeds (ver
// dashboardSheet.js para el porqué: dos sistemas renovando el mismo
// refresh token se invalidan uno al otro). En vez de eso, lee la
// ocupación que el proyecto Apps Script "Dashboard" ya mantiene fresca en
// la hoja "Dashboard Status Hotel".
exports.syncOcupacion = onSchedule(
  { schedule: "every 5 minutes", timeoutSeconds: 240 },
  async () => {
    const todayIso = mxTodayISO();
    const firstWeekStart = mondayOfISO(todayIso);
    const totalWeeks = OCC_WEEKS_AHEAD + 1;
    const totalDays = totalWeeks * 7;
    const days = [];
    for (let i = 0; i < totalDays; i++) days.push(addDaysISO(firstWeekStart, i));

    let m;
    try {
      m = await fetchOccupancyFromSheet(days);
    } catch (err) {
      logger.error("Error leyendo la hoja 'Dashboard Status Hotel', no se modificó el historial: " + err);
      return;
    }

    const updatedAt = new Date().toISOString();
    try {
      const weekStarts = [];
      for (let w = 0; w < totalWeeks; w++) weekStarts.push(addDaysISO(firstWeekStart, w * 7));

      // "Dashboard" solo mantiene fresca una ventana corta de la hoja (ver
      // dashboardSheet.js) — un día que ya pasó hace más de un par de días,
      // o que todavía está lejos en el futuro, deja de traer capacidad ahí
      // aunque SÍ se haya registrado correctamente antes. Por eso antes de
      // escribir se lee lo que ya había guardado: un día sin dato fresco
      // (hasData[i] === false) conserva su valor anterior en vez de
      // pisarse con un 0% que no es real — así un lunes que ya pasó no se
      // "vuelve" 0% de ocupación solo porque la hoja ya lo dejó de rastrear.
      const existingSnaps = await Promise.all(
        weekStarts.map((ws) => db.collection("occupancy").doc(ws).get())
      );

      const writes = [];
      let currentWeekPct = null;
      for (let w = 0; w < totalWeeks; w++) {
        const weekStart = weekStarts[w];
        const start = w * 7, end = start + 7;
        const newPctWeek = m.pct.slice(start, end);
        const hasDataWeek = m.hasData.slice(start, end);
        const oldDoc = existingSnaps[w].exists ? existingSnaps[w].data() : null;
        const oldPctWeek = (oldDoc && Array.isArray(oldDoc.pct)) ? oldDoc.pct : [];
        const mergedPct = newPctWeek.map((v, i) => {
          if (hasDataWeek[i]) return v; // dato fresco de la hoja — siempre gana
          return oldPctWeek[i] != null ? oldPctWeek[i] : 0; // sin dato fresco — conserva lo que ya había
        });
        if (w === 0) currentWeekPct = mergedPct;
        writes.push(db.collection("occupancy").doc(weekStart).set({
          weekStart,
          pct: mergedPct,
          // arrivals/departures ya no están disponibles leyendo de la hoja
          // de Dashboard (no trae detalle por huésped) — se omiten a
          // propósito; el dashboard ya sabe no dibujar las flechas ↑/↓
          // cuando faltan.
          totalRooms: m.totalRooms,
          updatedAt,
        }));
      }
      await Promise.all(writes);
      logger.info("Ocupación actualizada (vía hoja Dashboard, con merge histórico) — " + totalWeeks + " semanas desde " + firstWeekStart + " — semana actual pct=[" + currentWeekPct.join(",") + "]");
    } catch (err) {
      logger.error("Error guardando ocupación en Firestore: " + err);
      return;
    }
  }
);

/* ================= Incidencias (V1 — solo conteos, sin nómina) =================
 * Solo administración (users/{clave}.scope === "all") puede leer o escribir
 * aquí — por eso NINGUNA de estas funciones se apoya en reglas de lectura
 * pública como "schedules"; todas verifican el scope del clave recibido
 * antes de tocar o devolver cualquier dato. Ver incidencias.js para la
 * lógica de conteo (cómo se deriva cada campo de los horarios). */

async function checkIncidenciasAdmin(clave) {
  if (!clave) return null;
  const snap = await db.collection("users").doc(clave).get();
  if (!snap.exists) return null;
  const rec = snap.data();
  if (rec.scope !== "all") return null;
  return rec;
}

exports.getIncidenciasPeriodo = onCall(async (request) => {
  const data = request.data || {};
  const admin = await checkIncidenciasAdmin(String(data.clave || ""));
  if (!admin) return { ok: false, error: "No autorizado — esta vista es solo para administración." };

  const anio = parseInt(data.anio, 10);
  const mes = parseInt(data.mes, 10);
  const quincena = data.quincena === "Q2" ? "Q2" : "Q1";
  const slugSel = INC_SLUGS.indexOf(data.slug) !== -1 ? data.slug : "todos";
  if (!anio || !mes || mes < 1 || mes > 12) return { ok: false, error: "Periodo inválido." };

  const { fechaInicio, fechaFin, diasPeriodo } = periodoRango(anio, mes, quincena);
  const pid = periodoId(anio, mes, quincena);
  const slugs = slugSel === "todos" ? INC_SLUGS : [slugSel];

  const periodoRef = db.collection("incidencias").doc(pid);
  const periodoSnap = await periodoRef.get();
  const periodoData = periodoSnap.exists ? periodoSnap.data() : null;
  const cerrado = !!(periodoData && periodoData.cerrado);

  const deptSnap = await db.collection("config").doc("departments").get();
  const departments = deptSnap.exists ? deptSnap.data() : {};

  // Estimado de sueldo (Stage 4) — lee SOLO Clave/Sueldo Neto/SD de la hoja
  // grande de nómina (ver nominaPrivada.js). Si la hoja no está compartida
  // con la cuenta de servicio, o cualquier otro error de lectura, el resto
  // de Incidencias sigue funcionando igual — solo no se muestran montos
  // (nominaOk:false) en vez de tronar toda la pantalla.
  let nominaPrivada = {};
  let nominaOk = true;
  try {
    nominaPrivada = await fetchNominaPrivadaFromSheet();
  } catch (err) {
    nominaOk = false;
    logger.error("Error leyendo la hoja privada de nómina (SD/Sueldo Neto) — se omiten montos: " + err);
  }

  const registrosSnap = await periodoRef.collection("registros").get();
  const registrosByClave = {};
  registrosSnap.forEach((d) => { registrosByClave[d.id] = d.data(); });

  // Si el periodo ya está cerrado (nómina ya pagada), nunca se vuelve a leer
  // el horario — los conteos quedan congelados tal como se guardaron la
  // última vez, para que sirvan de referencia histórica confiable aunque
  // alguien edite el horario de esas semanas después.
  let scheduleDocsByKey = {};
  let weekStarts = [];
  if (!cerrado) {
    weekStarts = weekStartsEnRango(fechaInicio, fechaFin);
    const scheduleKeys = [];
    slugs.forEach((slug) => weekStarts.forEach((ws) => scheduleKeys.push(slug + "__" + ws)));
    const scheduleSnaps = await Promise.all(scheduleKeys.map((id) => db.collection("schedules").doc(id).get()));
    scheduleSnaps.forEach((s, i) => { if (s.exists) scheduleDocsByKey[scheduleKeys[i]] = s.data(); });
  }

  const rows = [];
  const writes = [];
  slugs.forEach((slug) => {
    const deptoNombre = (departments[slug] && departments[slug].name) || slug;
    incDeptRows(departments, slug).forEach((r) => {
      if (esVacante(r.clave)) return;
      const manual = registrosByClave[r.clave] || {};
      let faltas, psg, incEgRt, vac, df, pd;
      if (cerrado) {
        faltas = incN(manual.faltas); psg = incN(manual.psg); incEgRt = incN(manual.incEgRt); vac = incN(manual.vac);
        df = incN(manual.df); pd = incN(manual.pd);
      } else {
        const auto = tallyAuto(r.clave, slug, scheduleDocsByKey, fechaInicio, fechaFin, weekStarts, anio);
        faltas = auto.faltas; psg = auto.psg; incEgRt = auto.incEgRt; vac = auto.vac;
        df = auto.df; pd = auto.pd;
        // Se guarda el conteo fresco en el registro — así el CSV y la
        // siguiente vez que se abra este periodo (incluso ya cerrado)
        // siempre reflejan lo último que había en el horario mientras
        // estuvo abierto.
        writes.push(periodoRef.collection("registros").doc(r.clave).set(
          { faltas, psg, incEgRt, vac, df, pd }, { merge: true }
        ));
      }
      const dt = incN(manual.dt), he = incN(manual.he), agui = incN(manual.agui);
      const diasTrabajados = diasPeriodo - faltas - psg - incEgRt - vac;

      // Detalle día a día (Stage 5 — cruce con reloj checador). Solo existe
      // mientras el periodo sigue abierto (si ya está cerrado no se vuelve a
      // leer el horario — ver comentario arriba — así que no hay de dónde
      // sacar el valor de cada día; el cliente simplemente no ofrece el
      // cruce para un periodo cerrado).
      const dias = cerrado ? null : diasDetalle(r.clave, slug, scheduleDocsByKey, fechaInicio, fechaFin, weekStarts);

      // Estimado de referencia — el proveedor de nómina calcula el monto
      // oficial con más detalle (ISR/IMSS/INFONAVIT). Base:
      //   sueldoFormal = SD × días trabajados
      //   complemento  = (Sueldo Neto pleno − SD × días del periodo),
      //                  reducido en la misma proporción que los días
      //                  trabajados (igual que el sueldo formal, a pedido
      //                  explícito: "se reduce proporcional")
      // Extras — fórmulas tomadas tal cual del archivo real de nómina de
      // Casa Yuma (pre-nómina que manda Cristian), para que el estimado SÍ
      // se mueva cuando cambian DF/DT/HE/PD/AGUI/VAC, como se pidió:
      //   Día Festivo trabajado  = SD × 2 × DF
      //   Descanso trabajado     = SD × 2 × DT
      //   Horas extra            = (SD/8) × HE — tarifa sencilla (no
      //                             doble/triple de ley): así está en el
      //                             archivo real de Cristian, se replica
      //                             igual para que coincida con lo que ya
      //                             calcula el proveedor de nómina.
      //   Vacaciones              = SD × VAC (repone el día, que ya se
      //                             restó de Días Trabajados) + 25% de
      //                             prima vacacional sobre ese monto.
      //   Prima dominical         = SD × 25% × PD
      //   Aguinaldo en días       = SD × AGUI (sin multiplicador)
      //   totalEstimado = sueldoFormal + complemento + todos los extras
      const nom = nominaPrivada[r.clave];
      let sd = null, sueldoNeto = null, sueldoFormal = null, complemento = null, totalEstimado = null;
      let extraDF = null, extraDT = null, extraHE = null, extraVac = null, extraPD = null, extraAgui = null;
      if (nom && (nom.sd || nom.sueldoNeto)) {
        sd = nom.sd || 0;
        sueldoNeto = nom.sueldoNeto || 0;
        sueldoFormal = sd * diasTrabajados;
        const complementoPleno = Math.max(0, sueldoNeto - sd * diasPeriodo);
        complemento = diasPeriodo > 0 ? complementoPleno * (diasTrabajados / diasPeriodo) : 0;

        extraDF = sd * 2 * df;
        extraDT = sd * 2 * dt;
        extraHE = (sd / 8) * he;
        const vacPago = sd * vac;
        extraVac = vacPago + vacPago * 0.25;
        extraPD = sd * 0.25 * pd;
        extraAgui = sd * agui;

        totalEstimado = sueldoFormal + complemento + extraDF + extraDT + extraHE + extraVac + extraPD + extraAgui;
      }

      rows.push({
        clave: r.clave, nombre: r.nombre, puesto: r.puesto, slug, deptoNombre,
        faltas, psg, incEgRt, vac, df, dt, he, pd, agui, diasTrabajados,
        observaciones: manual.observaciones || "",
        sd, sueldoNeto, sueldoFormal, complemento, totalEstimado,
        extraDF, extraDT, extraHE, extraVac, extraPD, extraAgui,
        dias,
      });
    });
  });
  if (writes.length) {
    await Promise.all(writes).catch((err) => logger.error("Error guardando conteos automáticos de incidencias: " + err));
    await periodoRef.set({
      periodoId: pid, anio, mes, quincena, fechaInicio, fechaFin, diasPeriodo, cerrado: false,
    }, { merge: true });
  }

  // Agrupado por departamento (mismo orden que el archivo de nómina:
  // Administración, Restaurante, Cocina, Mantenimiento, Ama de Llaves,
  // Recepción) y alfabético dentro de cada uno — no solo alfabético a secas.
  rows.sort((a, b) => {
    const da = INC_SLUGS.indexOf(a.slug), db = INC_SLUGS.indexOf(b.slug);
    if (da !== db) return da - db;
    return a.nombre.localeCompare(b.nombre, "es");
  });
  return {
    ok: true, periodoId: pid, fechaInicio, fechaFin, diasPeriodo, cerrado, rows, nominaOk,
    estimadoDisclaimer: "Estimado de referencia — el cálculo oficial lo hace el proveedor de nómina.",
  };
});

exports.saveIncidenciaRegistro = onCall(async (request) => {
  const data = request.data || {};
  const admin = await checkIncidenciasAdmin(String(data.clave || ""));
  if (!admin) return { ok: false, error: "No autorizado." };

  const pid = String(data.periodoId || "");
  const registroClave = String(data.registroClave || "");
  const campos = data.campos || {};
  if (!pid || !registroClave) return { ok: false, error: "Solicitud incompleta." };

  const periodoRef = db.collection("incidencias").doc(pid);
  const periodoSnap = await periodoRef.get();
  if (periodoSnap.exists && periodoSnap.data().cerrado) {
    return { ok: false, error: "Este periodo ya está cerrado — reábrelo antes de editar." };
  }

  const update = {};
  // DF y PD ya se derivan solos de Horarios (ver tallyAuto en
  // incidencias.js) — ya no se aceptan aquí como captura manual.
  ["dt", "he", "agui"].forEach((k) => { if (campos[k] !== undefined) update[k] = incN(campos[k]); });
  if (campos.observaciones !== undefined) update.observaciones = String(campos.observaciones).slice(0, 500);
  update.updatedAt = new Date().toISOString();
  update.updatedBy = admin.nombre || "";

  await periodoRef.collection("registros").doc(registroClave).set(update, { merge: true });
  return { ok: true };
});

exports.cerrarPeriodoIncidencias = onCall(async (request) => {
  const data = request.data || {};
  const admin = await checkIncidenciasAdmin(String(data.clave || ""));
  if (!admin) return { ok: false, error: "No autorizado." };
  const pid = String(data.periodoId || "");
  const cerrado = data.cerrado !== false;
  if (!pid) return { ok: false, error: "Solicitud incompleta." };
  await db.collection("incidencias").doc(pid).set({
    cerrado, cerradoAt: new Date().toISOString(), cerradoPor: admin.nombre || "",
  }, { merge: true });
  return { ok: true, cerrado };
});

exports.listIncidenciasPeriodos = onCall(async (request) => {
  const data = request.data || {};
  const admin = await checkIncidenciasAdmin(String(data.clave || ""));
  if (!admin) return { ok: false, error: "No autorizado." };
  const snap = await db.collection("incidencias").orderBy("periodoId", "desc").limit(60).get();
  const periodos = snap.docs.map((d) => {
    const v = d.data();
    return { periodoId: d.id, fechaInicio: v.fechaInicio, fechaFin: v.fechaFin, cerrado: !!v.cerrado };
  });
  return { ok: true, periodos };
});
