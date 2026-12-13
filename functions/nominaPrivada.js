// Lee ÚNICAMENTE 3 columnas de la pestaña "Nómina Yuma" (la hoja grande y
// delicada de nómina, la misma que ya tiene Clave/RFC/CURP/NSS/banco/etc.):
// Clave (columna C), Sueldo Neto (columna L), SD / salario diario (columna M).
//
// A propósito se piden como 3 rangos de una sola columna cada uno — NUNCA
// el rango completo de la fila (eso traería de paso RFC, CURP, NSS, correo,
// fecha de nacimiento, número de cuenta, CLABE y banco) — para que ni
// siquiera en tránsito, por un instante, pase por este servidor ninguna
// columna sensible de esa hoja que no sea estrictamente necesaria para el
// cálculo. Nada de lo que se lee aquí se escribe en Firestore ni en ningún
// otro lado más que en la memoria de esta misma invocación.
//
// Requiere que la hoja "Casa Yuma - Nómina" esté compartida como
// Visualizador con la cuenta de servicio del proyecto (la misma que ya usa
// dashboardSheet.js para leer "Dashboard Status Hotel").

const { google } = require("googleapis");

const NOMINA_SHEET_ID = "1qU0r6v2RneVI04sVAICcGBZ7_E0OSf4nSQ8PNIZVWFM"; // "Casa Yuma - Nómina"
const NOMINA_TAB = "Nómina Yuma";

// Se reusa el cliente entre invocaciones — misma idea que dashboardSheet.js.
let sheetsClientPromise = null;
function getSheetsClient() {
  if (!sheetsClientPromise) {
    const auth = new google.auth.GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    sheetsClientPromise = auth.getClient().then((authClient) =>
      google.sheets({ version: "v4", auth: authClient })
    );
  }
  return sheetsClientPromise;
}

/**
 * Regresa { [clave]: { sueldoNeto, sd } } — un registro por cada fila con
 * clave no vacía. La fila 1 (encabezados) se salta siempre.
 */
async function fetchNominaPrivadaFromSheet() {
  const sheets = await getSheetsClient();
  const resp = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: NOMINA_SHEET_ID,
    ranges: [
      `'${NOMINA_TAB}'!C:C`, // Clave
      `'${NOMINA_TAB}'!L:L`, // Sueldo Neto
      `'${NOMINA_TAB}'!M:M`, // SD (salario diario)
    ],
    valueRenderOption: "UNFORMATTED_VALUE",
  });

  const vr = resp.data.valueRanges || [];
  const claveCol = (vr[0] && vr[0].values) || [];
  const netoCol = (vr[1] && vr[1].values) || [];
  const sdCol = (vr[2] && vr[2].values) || [];

  const total = Math.max(claveCol.length, netoCol.length, sdCol.length);
  const porClave = {};
  for (let i = 1; i < total; i++) { // i=0 es el encabezado
    const clave = String((claveCol[i] && claveCol[i][0]) || "").trim();
    if (!clave) continue;
    const sueldoNeto = Number(netoCol[i] && netoCol[i][0]) || 0;
    const sd = Number(sdCol[i] && sdCol[i][0]) || 0;
    porClave[clave] = { sueldoNeto, sd };
  }
  return porClave;
}

module.exports = { fetchNominaPrivadaFromSheet };
