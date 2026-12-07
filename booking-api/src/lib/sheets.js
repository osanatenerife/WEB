const { google } = require('googleapis');
const { getAuth } = require('./googleCalendar');

// Convierte un índice de columna 1-indexado a su letra de columna de
// Sheets (1→A, 26→Z, 27→AA...) — String.fromCharCode(64+n) solo vale
// hasta la Z (26), y varias de nuestras pestañas ya la superan.
function colLetter(n) {
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// ============================================================
// Caché en memoria de muy corta duración para las lecturas completas de
// las pestañas más consultadas (reservas, bonos, faltas, saldo,
// presupuestos, seguimientos) — la agenda y la búsqueda del panel piden
// varias de golpe cada vez que se abren, y sin caché cada una vuelve a
// leer su pestaña entera de Sheets por su cuenta (la parte más lenta con
// diferencia de estas peticiones). El TTL es corto a propósito — no hay
// necesidad real de exactitud al segundo — y además se invalida a mano en
// cuanto se escribe esa pestaña, para que un cambio recién hecho se vea
// al momento sin esperar a que caduque solo.
// ============================================================
const READ_CACHE_TTL_MS = 25000;
const readCache = new Map(); // key -> { data, expiresAt }

async function cachedRead(key, fetchFn) {
  const hit = readCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  const data = await fetchFn();
  readCache.set(key, { data, expiresAt: Date.now() + READ_CACHE_TTL_MS });
  return data;
}

function invalidateCache(key) {
  readCache.delete(key);
}

// ============================================================
// Registro de reservas en una Google Sheet — hace de "base de datos"
// ligera para poder buscar/cancelar/reprogramar citas desde la web
// sin montar un servidor de base de datos aparte.
//
// Columnas (en este orden, fila 1 = cabecera):
// A bookingId · B createdAt · C status · D name · E phone · F email ·
// G serviceId · H serviceName · I employeeId · J employeeName ·
// K calendarId · L eventId · M date · N time · O durationMinutes ·
// P price · Q amountPaid · R paymentType · S paymentIntentId ·
// T lang · U reminderSent · V birthdate
// ============================================================

const COLUMNS = [
  'bookingId', 'createdAt', 'status', 'name', 'phone', 'email',
  'serviceId', 'serviceName', 'employeeId', 'employeeName',
  'calendarId', 'eventId', 'date', 'time', 'durationMinutes',
  'price', 'amountPaid', 'paymentType', 'paymentIntentId',
  'lang', 'reminderSent', 'birthdate', 'bonoId', 'sessionNumber', 'notes',
  // finalAmount = importe total real cobrado en la cita. El resto (finalAmount
  // - amountPaid, lo pagado online) puede venir dividido en hasta 2 formas de
  // pago (p.ej. mitad tarjeta, mitad efectivo): remainderPaidHow/remainderAmount2
  // cubre la 2ª parte; la 1ª parte es el resto menos remainderAmount2.
  'finalAmount', 'remainderPaidHow', 'remainderAmount2', 'remainderPaidHow2',
  // Saldo de fidelización aplicado como descuento al cerrar esta cita (se
  // resta del importe antes de repartirlo entre las formas de pago, y no
  // cuenta como facturación real en el informe).
  'redeemedAmount',
  // Fecha/hora en la que la clienta aceptó las condiciones de reserva al
  // pagar (queda como prueba frente a reclamaciones sobre cancelaciones,
  // bonos o el programa de fidelidad).
  'termsAcceptedAt',
  // Cómo se cobró "amountPaid" cuando se cobró en persona al dar de alta la
  // cita a mano (p.ej. clienta que paga por adelantado en el centro para una
  // cita futura) — vacío si amountPaid viene de un pago online por Stripe
  // (que siempre es tarjeta/Klarna, no hace falta guardarlo aparte). Sirve
  // para poder comprobar cobros en efectivo/bizum aunque la cita en sí
  // todavía no se haya "cerrado" (porque el tratamiento aún no ha pasado).
  'depositPaidHow',
  // Al marcar una falta: '1' si esta ausencia en concreto se perdonó (1ª
  // vez, con o sin bono), vacío si se penalizó de verdad — así la clienta
  // puede ver en "Mis reservas" el mensaje correcto según cuál fue su caso,
  // sin tener que adivinarlo a partir del status (que por sí solo es
  // ambiguo: tanto una falta perdonada con bono como una penalizada con
  // bono se guardan igual, como 'no_show' — la diferencia está en si se le
  // devolvió o no la sesión al bono).
  'noShowForgiven',
  // '1' si al eliminarla desde el panel el equipo marcó que fue un error
  // al registrarla (no una cancelación real) — esas se ocultan por
  // completo de la ficha de la clienta en "Todas las citas" en vez de
  // quedarse ahí como "Cancelada", para que no ensucien su historial con
  // algo que nunca debió existir. La fila se conserva (no se borra de la
  // Sheet) por si hiciera falta auditar más adelante.
  'deletedAsMistake',
  // Fecha real en la que se cobró "amountPaid" en persona (depositPaidHow),
  // cuando quien da de alta la cita a mano lo indica explícitamente — para
  // no asumir que el pago fue "hoy" (día en que se está tecleando la cita)
  // cuando en realidad la clienta pagó en otra fecha y el equipo lo está
  // registrando con retraso. Si viene vacío, se sigue usando el cálculo
  // anterior (fecha de creación de la fila, o la de la cita si ya pasó).
  'depositPaidDate',
  // '1' si el email de confirmación de reserva se llegó a mandar con éxito
  // — para que una tarea periódica pueda encontrar las citas confirmadas y
  // futuras que se quedaron sin él (por un fallo de envío puntual) y
  // reintentarlo sola, sin depender de que la clienta pregunte.
  'confirmationEmailSent',
  // Igual que remainderAmount2/remainderPaidHow2 pero para "amountPaid"
  // (el "ya pagado" que se cobra en persona antes de que la cita se pueda
  // cerrar) — por si esa clienta pagó esa parte dividida en dos formas de
  // pago (p.ej. mitad bizum, mitad efectivo). depositAmount2 es la 2ª
  // parte; la 1ª es amountPaid menos depositAmount2.
  'depositAmount2', 'depositPaidHow2',
];
const LAST_COL = colLetter(COLUMNS.length);

function getSheetsClient() {
  return google.sheets({ version: 'v4', auth: getAuth() });
}

function sheetId() {
  const id = process.env.GOOGLE_SHEET_ID;
  if (!id) throw new Error('Falta la variable de entorno GOOGLE_SHEET_ID');
  return id;
}

// Detectamos el nombre real de la primera pestaña (en vez de asumir
// "Sheet1", que no coincide si la hoja está en español y se llama
// "Hoja 1" o cualquier otro nombre). Se cachea en memoria del proceso.
let cachedTabName = null;
async function getTabName() {
  if (cachedTabName) return cachedTabName;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({
    spreadsheetId: sheetId(),
    fields: 'sheets.properties.title',
  });
  const title = res.data.sheets && res.data.sheets[0] && res.data.sheets[0].properties.title;
  if (!title) throw new Error('No se ha podido detectar el nombre de la pestaña de la Google Sheet');
  cachedTabName = title;
  return cachedTabName;
}

async function rangeAll() {
  const tab = await getTabName();
  return `'${tab}'!A:${LAST_COL}`;
}

// Reescribe siempre la fila de cabecera con las columnas actuales del
// código (barato e idempotente) — así, si se añade una columna nueva
// (como "birthdate"), aparece sola en una hoja que ya existía en
// producción, sin tener que tocar nada a mano en Google Sheets.
async function ensureHeader() {
  const sheets = getSheetsClient();
  const tab = await getTabName();
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${tab}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [COLUMNS] },
  });
}

function rowToObject(row) {
  const obj = {};
  COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  return obj;
}

function objectToRow(obj) {
  return COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}

/**
 * Añade una nueva reserva confirmada al registro.
 */
async function appendBooking(booking) {
  await ensureHeader();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: await rangeAll(),
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [objectToRow(booking)] },
  });
  invalidateCache('bookings');
}

/**
 * Devuelve todas las reservas con su número de fila real en la hoja
 * (necesario para poder actualizar la fila correcta después).
 */
async function getAllBookings() {
  return cachedRead('bookings', async () => {
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId(), range: await rangeAll() });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map((row, i) => ({ ...rowToObject(row), _sheetRow: i + 2 }));
  });
}

async function findBookingById(bookingId) {
  const all = await getAllBookings();
  return all.find((b) => b.bookingId === bookingId) || null;
}

/**
 * Actualiza campos concretos de una reserva ya existente (por su fila real).
 */
async function updateBookingRow(sheetRow, currentBooking, updates) {
  const sheets = getSheetsClient();
  const tab = await getTabName();
  const range = `'${tab}'!A${sheetRow}:${LAST_COL}${sheetRow}`;
  // Releemos la fila justo antes de escribir en vez de fiarnos del snapshot
  // que tenía quien nos llamó — si otra petición escribió esta misma fila
  // mientras tanto (p.ej. la clienta canceló mientras el equipo tenía
  // abierta la ficha para cerrarla), un campo que esta llamada no toca
  // (como "status") no se revierte sin querer a su valor viejo.
  const fresh = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId(), range });
  const freshRow = fresh.data.values && fresh.data.values[0];
  const base = freshRow ? rowToObject(freshRow) : currentBooking;
  const merged = { ...base, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range,
    valueInputOption: 'RAW',
    requestBody: { values: [objectToRow(merged)] },
  });
  invalidateCache('bookings');
}

// ============================================================
// Registro de bonos regalo, en una pestaña aparte ("Bonos") de la
// misma Google Sheet. El canje se lleva a mano: cuando alguien usa un
// bono, edita la columna "status" directamente en la hoja.
// ============================================================

const GIFT_TAB_TITLE = 'Bonos';
const GIFT_COLUMNS = [
  'bonoId', 'code', 'createdAt', 'status',
  'buyerName', 'buyerEmail', 'buyerPhone',
  'recipientName', 'giftType', 'serviceId', 'serviceName', 'amount',
  'message', 'expiryDate', 'paymentIntentId', 'lang', 'redeemedAt',
  // sessions: solo para giftType 'bono' (regalo de varias sesiones de un
  // mismo tratamiento, p.ej. "Mentón · 3 sesiones") — vacío para 'service'
  // (una sola sesión) y 'amount'. El equipo lo necesita visible al
  // canjear, para dar de alta el bono con el nº de sesiones correcto.
  'sessions',
];
const GIFT_LAST_COL = colLetter(GIFT_COLUMNS.length);

let giftTabReady = false;
async function ensureGiftTab() {
  if (giftTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === GIFT_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: GIFT_TAB_TITLE } } }] },
    });
  }
  // Reescribe siempre la cabecera (barato e idempotente) para que columnas
  // nuevas (como "redeemedAt") aparezcan solas en una pestaña que ya existía.
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${GIFT_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [GIFT_COLUMNS] },
  });
  giftTabReady = true;
}

function giftObjectToRow(obj) {
  return GIFT_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function giftRowToObject(row, index) {
  const obj = {};
  GIFT_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  obj._sheetRow = index + 2;
  return obj;
}

/**
 * Añade un bono regalo comprado al registro (pestaña "Bonos").
 */
async function appendGift(gift) {
  await ensureGiftTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${GIFT_TAB_TITLE}'!A:${GIFT_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [giftObjectToRow(gift)] },
  });
  invalidateCache('gifts');
}

async function getAllGifts() {
  return cachedRead('gifts', async () => {
    await ensureGiftTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${GIFT_TAB_TITLE}'!A:${GIFT_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(giftRowToObject);
  });
}

async function updateGiftRow(sheetRow, updates) {
  await ensureGiftTab();
  const sheets = getSheetsClient();
  const current = await getAllGifts();
  const existing = current.find((g) => g._sheetRow === sheetRow) || {};
  const merged = { ...existing, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${GIFT_TAB_TITLE}'!A${sheetRow}:${GIFT_LAST_COL}${sheetRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: [giftObjectToRow(merged)] },
  });
  invalidateCache('gifts');
}

// ============================================================
// Control de emails de cumpleaños, en una pestaña aparte
// ("Cumpleanos") — una fila por cliente, para no mandarle el email
// más de una vez el mismo año aunque tenga varias reservas.
// ============================================================

const BIRTHDAY_TAB_TITLE = 'Cumpleanos';
const BIRTHDAY_COLUMNS = ['emailNormalized', 'phoneNormalized', 'name', 'birthdate', 'lastSentYear'];
const BIRTHDAY_LAST_COL = colLetter(BIRTHDAY_COLUMNS.length);

let birthdayTabReady = false;
async function ensureBirthdayTab() {
  if (birthdayTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === BIRTHDAY_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: BIRTHDAY_TAB_TITLE } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId(),
      range: `'${BIRTHDAY_TAB_TITLE}'!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [BIRTHDAY_COLUMNS] },
    });
  }
  birthdayTabReady = true;
}

function birthdayRowToObject(row) {
  const obj = {};
  BIRTHDAY_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  return obj;
}
function birthdayObjectToRow(obj) {
  return BIRTHDAY_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}

async function getAllBirthdayRecords() {
  return cachedRead('birthdayRecords', async () => {
    await ensureBirthdayTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${BIRTHDAY_TAB_TITLE}'!A:${BIRTHDAY_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map((row, i) => ({ ...birthdayRowToObject(row), _sheetRow: i + 2 }));
  });
}

/**
 * Marca a un cliente como "ya felicitado este año" — actualiza su fila
 * si ya existía, o crea una nueva si es la primera vez.
 */
async function upsertBirthdayRecord(record, existingRow) {
  await ensureBirthdayTab();
  const sheets = getSheetsClient();
  if (existingRow) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId(),
      range: `'${BIRTHDAY_TAB_TITLE}'!A${existingRow._sheetRow}:${BIRTHDAY_LAST_COL}${existingRow._sheetRow}`,
      valueInputOption: 'RAW',
      requestBody: { values: [birthdayObjectToRow({ ...existingRow, ...record })] },
    });
  } else {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId(),
      range: `'${BIRTHDAY_TAB_TITLE}'!A:${BIRTHDAY_LAST_COL}`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [birthdayObjectToRow(record)] },
    });
  }
  invalidateCache('birthdayRecords');
}

// ============================================================
// Bajas de email comercial (newsletter/campañas), en una pestaña aparte
// ("Bajas") — un email por fila. Obligatorio por ley (LSSI-CE) ofrecer
// una forma fácil de darse de baja en comunicaciones comerciales; los
// emails transaccionales (confirmación de cita, recordatorios, pagos)
// no se filtran por esta lista, solo los de campaña/cumpleaños.
// ============================================================

const UNSUBSCRIBE_TAB_TITLE = 'Bajas';
const UNSUBSCRIBE_COLUMNS = ['emailNormalized', 'unsubscribedAt'];
const UNSUBSCRIBE_LAST_COL = colLetter(UNSUBSCRIBE_COLUMNS.length);

let unsubscribeTabReady = false;
async function ensureUnsubscribeTab() {
  if (unsubscribeTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === UNSUBSCRIBE_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: UNSUBSCRIBE_TAB_TITLE } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId(),
      range: `'${UNSUBSCRIBE_TAB_TITLE}'!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [UNSUBSCRIBE_COLUMNS] },
    });
  }
  unsubscribeTabReady = true;
}

async function getAllUnsubscribedEmails() {
  return cachedRead('unsubscribedEmails', async () => {
    await ensureUnsubscribeTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${UNSUBSCRIBE_TAB_TITLE}'!A:${UNSUBSCRIBE_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return new Set();
    return new Set(rows.slice(1).map((row) => row[0]).filter(Boolean));
  });
}

// No comprueba si ya estaba — darse de baja dos veces solo añade una fila
// de más, inofensivo, y así no hace falta leer toda la pestaña antes.
async function appendUnsubscribe(emailNormalized) {
  await ensureUnsubscribeTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${UNSUBSCRIBE_TAB_TITLE}'!A:${UNSUBSCRIBE_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[emailNormalized, new Date().toISOString()]] },
  });
  invalidateCache('unsubscribedEmails');
}

// ============================================================
// Bonos de sesiones (paquetes de 3 sesiones), en una pestaña aparte
// ("BonosSesiones"). La 1ª sesión se agenda al comprar el bono; el
// resto se agendan desde el panel interno, que descuenta de
// "sessionsRemaining" cada vez que se usa una.
// ============================================================

const SESSION_BONO_TAB_TITLE = 'BonosSesiones';
const SESSION_BONO_COLUMNS = [
  'bonoId', 'createdAt', 'clientName', 'clientPhone', 'clientEmail',
  'serviceId', 'serviceName', 'employeeId', 'totalSessions', 'sessionsUsed',
  'sessionsRemaining', 'totalPrice', 'amountPaidOnline', 'paymentType',
  'remainingAmount', 'remainingPaidHow', 'status', 'expiryDate',
  'paymentIntentId', 'lang',
  // Desglose de cómo se pagó lo ya cobrado al registrar el bono a mano desde
  // "Convertir esta cita en un bono" — amountPaidOnline sigue siendo el
  // total (para no romper nada que ya lo usa), esto es solo el detalle por
  // forma de pago, para la contabilidad. Vacío en bonos comprados online o
  // dados de alta antes de que existiera este desglose.
  'paidCash', 'paidBizum', 'paidCard',
];
const SESSION_BONO_LAST_COL = colLetter(SESSION_BONO_COLUMNS.length);

let sessionBonoTabReady = false;
async function ensureSessionBonoTab() {
  if (sessionBonoTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === SESSION_BONO_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: SESSION_BONO_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${SESSION_BONO_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [SESSION_BONO_COLUMNS] },
  });
  sessionBonoTabReady = true;
}

function sessionBonoRowToObject(row) {
  const obj = {};
  SESSION_BONO_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  return obj;
}
function sessionBonoObjectToRow(obj) {
  return SESSION_BONO_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}

async function appendSessionBono(bono) {
  await ensureSessionBonoTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${SESSION_BONO_TAB_TITLE}'!A:${SESSION_BONO_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [sessionBonoObjectToRow(bono)] },
  });
  invalidateCache('sessionBonos');
}

async function getAllSessionBonos() {
  return cachedRead('sessionBonos', async () => {
    await ensureSessionBonoTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${SESSION_BONO_TAB_TITLE}'!A:${SESSION_BONO_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map((row, i) => ({ ...sessionBonoRowToObject(row), _sheetRow: i + 2 }));
  });
}

async function findSessionBonoById(bonoId) {
  const all = await getAllSessionBonos();
  return all.find((b) => b.bonoId === bonoId) || null;
}

async function updateSessionBonoRow(sheetRow, currentBono, updates) {
  await ensureSessionBonoTab();
  const sheets = getSheetsClient();
  const range = `'${SESSION_BONO_TAB_TITLE}'!A${sheetRow}:${SESSION_BONO_LAST_COL}${sheetRow}`;
  // Releemos la fila justo antes de escribir — ver el mismo comentario en
  // updateBookingRow. Aquí importa especialmente para sessionsUsed/
  // sessionsRemaining, que dos peticiones casi simultáneas podrían pisarse.
  const fresh = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId(), range });
  const freshRow = fresh.data.values && fresh.data.values[0];
  const base = freshRow ? sessionBonoRowToObject(freshRow) : currentBono;
  const merged = { ...base, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range,
    valueInputOption: 'RAW',
    requestBody: { values: [sessionBonoObjectToRow(merged)] },
  });
  invalidateCache('sessionBonos');
}

// ============================================================
// Faltas (ausencias sin preaviso / cancelaciones tardías), en una
// pestaña aparte ("Faltas") — una fila por clienta, cuenta GLOBAL
// (no por bono): la 1ª falta se perdona, a partir de la 2ª se
// descuenta sesión del bono correspondiente.
// ============================================================

const STRIKES_TAB_TITLE = 'Faltas';
const STRIKES_COLUMNS = ['phoneNormalized', 'emailNormalized', 'name', 'strikeCount', 'lastStrikeDate'];
const STRIKES_LAST_COL = colLetter(STRIKES_COLUMNS.length);

let strikesTabReady = false;
async function ensureStrikesTab() {
  if (strikesTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === STRIKES_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: STRIKES_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${STRIKES_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [STRIKES_COLUMNS] },
  });
  strikesTabReady = true;
}

function strikesRowToObject(row) {
  const obj = {};
  STRIKES_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  return obj;
}
function strikesObjectToRow(obj) {
  return STRIKES_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}

async function getAllStrikeRecords() {
  return cachedRead('strikes', async () => {
    await ensureStrikesTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${STRIKES_TAB_TITLE}'!A:${STRIKES_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map((row, i) => ({ ...strikesRowToObject(row), _sheetRow: i + 2 }));
  });
}

async function upsertStrikeRecord(record, existingRow) {
  await ensureStrikesTab();
  const sheets = getSheetsClient();
  if (existingRow) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId(),
      range: `'${STRIKES_TAB_TITLE}'!A${existingRow._sheetRow}:${STRIKES_LAST_COL}${existingRow._sheetRow}`,
      valueInputOption: 'RAW',
      requestBody: { values: [strikesObjectToRow({ ...existingRow, ...record })] },
    });
  } else {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId(),
      range: `'${STRIKES_TAB_TITLE}'!A:${STRIKES_LAST_COL}`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [strikesObjectToRow(record)] },
    });
  }
  invalidateCache('strikes');
}

// ============================================================
// Saldo de fidelización, en una pestaña aparte ("Saldo") — es un
// libro mayor (ledger): cada fila es un movimiento (earn/redeem), y
// el saldo de una clienta es la suma de sus filas. Así queda
// trazable de dónde sale cada euro acumulado (fecha, tratamiento,
// categoría contable, forma de pago, tasa aplicada).
// ============================================================

const LOYALTY_TAB_TITLE = 'Saldo';
const LOYALTY_COLUMNS = [
  'date', 'phoneNormalized', 'emailNormalized', 'name', 'type',
  'bookingId', 'serviceName', 'category', 'baseAmount', 'paidHow',
  'rateApplied', 'amount', 'note',
];
const LOYALTY_LAST_COL = colLetter(LOYALTY_COLUMNS.length);

let loyaltyTabReady = false;
async function ensureLoyaltyTab() {
  if (loyaltyTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === LOYALTY_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: LOYALTY_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${LOYALTY_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [LOYALTY_COLUMNS] },
  });
  loyaltyTabReady = true;
}

function loyaltyObjectToRow(obj) {
  return LOYALTY_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function loyaltyRowToObject(row) {
  const obj = {};
  LOYALTY_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  return obj;
}

async function appendLoyaltyMovement(movement) {
  await ensureLoyaltyTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${LOYALTY_TAB_TITLE}'!A:${LOYALTY_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [loyaltyObjectToRow(movement)] },
  });
  invalidateCache('loyaltyMovements');
}

// Reutiliza la misma lectura cacheada de toda la pestaña en vez de pedirla
// aparte — antes duplicaba la llamada a Sheets solo para filtrar por teléfono.
async function getLoyaltyMovementsForPhone(phoneNormalized) {
  const all = await getAllLoyaltyMovements();
  return all.filter((m) => m.phoneNormalized === phoneNormalized);
}

async function getAllLoyaltyMovements() {
  return cachedRead('loyaltyMovements', async () => {
    await ensureLoyaltyTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${LOYALTY_TAB_TITLE}'!A:${LOYALTY_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map((row, i) => ({ ...loyaltyRowToObject(row), _sheetRow: i + 2 }));
  });
}

// Solo para corregir la identidad (teléfono/email/nombre) de movimientos ya
// guardados cuando se edita a una clienta desde el panel — nunca para tocar
// el importe/tipo, que son el historial real de lo ganado o canjeado.
async function updateLoyaltyMovementRow(sheetRow, currentMovement, updates) {
  await ensureLoyaltyTab();
  const merged = { ...currentMovement, ...updates };
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${LOYALTY_TAB_TITLE}'!A${sheetRow}:${LOYALTY_LAST_COL}${sheetRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: [loyaltyObjectToRow(merged)] },
  });
  invalidateCache('loyaltyMovements');
}

// ============================================================
// Ventas de producto sueltas (no ligadas a ninguna cita) — para que
// el informe trimestral también recoja la columna "Venta" del Excel.
// ============================================================

const PRODUCT_SALE_TAB_TITLE = 'VentasProducto';
const PRODUCT_SALE_COLUMNS = [
  'saleId', 'createdAt', 'date', 'product', 'amount', 'paidHow', 'notes',
  // category = una de las 5 categorías del informe trimestral (facial,
  // corporal, laser, cejas, venta) — antes todas las ventas de producto
  // contaban como "venta" a secas; ahora esto también sirve para las
  // "líneas extra" que se añaden a una cita sin pasar por el catálogo de
  // tratamientos (p.ej. algo hecho de más en cabina). bookingId, si lo
  // hay, engancha la línea a la cita desde la que se creó, para poder
  // mostrarla ahí. status permite "quitar" una línea sin borrar el rastro.
  'category', 'bookingId', 'status',
  // clientPhone/clientName/clientEmail: quién la compró, si se identificó
  // a la clienta al venderla — permite mostrar su historial de productos
  // comprados en su propia ficha, no solo dentro de la cita a la que
  // estuviera enganchada (columnas nuevas al final para no romper las
  // filas ya existentes, que las tendrán vacías).
  'clientPhone', 'clientName', 'clientEmail',
];
const PRODUCT_SALE_LAST_COL = colLetter(PRODUCT_SALE_COLUMNS.length);

let productSaleTabReady = false;
async function ensureProductSaleTab() {
  if (productSaleTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === PRODUCT_SALE_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: PRODUCT_SALE_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${PRODUCT_SALE_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [PRODUCT_SALE_COLUMNS] },
  });
  productSaleTabReady = true;
}

function productSaleObjectToRow(obj) {
  return PRODUCT_SALE_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function productSaleRowToObject(row, index) {
  const obj = {};
  PRODUCT_SALE_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  obj._sheetRow = index + 2;
  return obj;
}

async function appendProductSale(sale) {
  await ensureProductSaleTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${PRODUCT_SALE_TAB_TITLE}'!A:${PRODUCT_SALE_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [productSaleObjectToRow({ status: 'active', ...sale })] },
  });
  invalidateCache('productSales');
}

async function getAllProductSales() {
  return cachedRead('productSales', async () => {
    await ensureProductSaleTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${PRODUCT_SALE_TAB_TITLE}'!A:${PRODUCT_SALE_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    // Las filas antiguas no tienen "status" — se tratan como activas.
    return rows.slice(1).map(productSaleRowToObject).filter((s) => s.status !== 'deleted');
  });
}

async function updateProductSaleRow(sheetRow, currentSale, updates) {
  await ensureProductSaleTab();
  const sheets = getSheetsClient();
  const range = `'${PRODUCT_SALE_TAB_TITLE}'!A${sheetRow}:${PRODUCT_SALE_LAST_COL}${sheetRow}`;
  const fresh = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId(), range });
  const freshRow = fresh.data.values && fresh.data.values[0];
  const base = freshRow ? productSaleRowToObject(freshRow, sheetRow - 2) : currentSale;
  const merged = { ...base, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range,
    valueInputOption: 'RAW',
    requestBody: { values: [productSaleObjectToRow(merged)] },
  });
  invalidateCache('productSales');
}

// ============================================================
// Presupuestos personalizados — cuando en el centro se acuerda un
// importe especial con la clienta (fuera del catálogo) y se le manda
// un link de pago para que lo pague online (con opción de Klarna).
// ============================================================

const QUOTE_TAB_TITLE = 'Presupuestos';
const QUOTE_COLUMNS = [
  'quoteId', 'createdAt', 'clientName', 'clientPhone', 'clientEmail',
  'description', 'category', 'amount', 'status', 'paidDate', 'paymentIntentId', 'lang',
];
const QUOTE_LAST_COL = colLetter(QUOTE_COLUMNS.length);

let quoteTabReady = false;
async function ensureQuoteTab() {
  if (quoteTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === QUOTE_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: QUOTE_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${QUOTE_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [QUOTE_COLUMNS] },
  });
  quoteTabReady = true;
}

function quoteObjectToRow(obj) {
  return QUOTE_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function quoteRowToObject(row, index) {
  const obj = {};
  QUOTE_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  obj._sheetRow = index + 2;
  return obj;
}

async function appendCustomQuote(quote) {
  await ensureQuoteTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${QUOTE_TAB_TITLE}'!A:${QUOTE_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [quoteObjectToRow(quote)] },
  });
  invalidateCache('customQuotes');
}

async function getAllCustomQuotes() {
  return cachedRead('customQuotes', async () => {
    await ensureQuoteTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${QUOTE_TAB_TITLE}'!A:${QUOTE_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(quoteRowToObject);
  });
}

async function updateQuoteRow(sheetRow, updates) {
  await ensureQuoteTab();
  const sheets = getSheetsClient();
  const current = await getAllCustomQuotes();
  const existing = current.find((q) => q._sheetRow === sheetRow) || {};
  const merged = { ...existing, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${QUOTE_TAB_TITLE}'!A${sheetRow}:${QUOTE_LAST_COL}${sheetRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: [quoteObjectToRow(merged)] },
  });
  invalidateCache('customQuotes');
}

// ============================================================
// Códigos de descuento — creados a mano desde el panel, restringidos a
// ciertos tratamientos y a un rango de fechas concreto (p.ej. una promo
// de lanzamiento en Instagram). El código lo reparte el centro (por DM,
// email...); no aparece publicado en la web.
// ============================================================

const DISCOUNT_TAB_TITLE = 'Descuentos';
const DISCOUNT_COLUMNS = [
  'discountId', 'code', 'serviceIds', 'serviceNames', 'discountType', 'discountValue',
  'validFrom', 'validUntil', 'active', 'createdAt', 'note', 'emailSentAt',
  // 'loose' (solo sesiones sueltas), 'bono' (solo bonos) o 'both' — vacío se
  // trata como 'loose' (así los códigos creados antes de este campo siguen
  // funcionando exactamente igual que hasta ahora).
  'appliesTo',
];
const DISCOUNT_LAST_COL = colLetter(DISCOUNT_COLUMNS.length);

let discountTabReady = false;
async function ensureDiscountTab() {
  if (discountTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === DISCOUNT_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: DISCOUNT_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${DISCOUNT_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [DISCOUNT_COLUMNS] },
  });
  discountTabReady = true;
}

function discountObjectToRow(obj) {
  return DISCOUNT_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function discountRowToObject(row, index) {
  const obj = {};
  DISCOUNT_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  obj._sheetRow = index + 2;
  return obj;
}

async function appendDiscount(discount) {
  await ensureDiscountTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${DISCOUNT_TAB_TITLE}'!A:${DISCOUNT_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [discountObjectToRow(discount)] },
  });
  invalidateCache('discounts');
}

async function getAllDiscounts() {
  return cachedRead('discounts', async () => {
    await ensureDiscountTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${DISCOUNT_TAB_TITLE}'!A:${DISCOUNT_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(discountRowToObject);
  });
}

async function updateDiscountRow(sheetRow, updates) {
  await ensureDiscountTab();
  const sheets = getSheetsClient();
  const current = await getAllDiscounts();
  const existing = current.find((d) => d._sheetRow === sheetRow) || {};
  const merged = { ...existing, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${DISCOUNT_TAB_TITLE}'!A${sheetRow}:${DISCOUNT_LAST_COL}${sheetRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: [discountObjectToRow(merged)] },
  });
  invalidateCache('discounts');
}

// ============================================================
// Seguimientos de clientas — recordatorios que el equipo marca a mano
// ("llamar en 1 semana", "preguntar cómo le fue el tratamiento"...) con
// un plazo y una nota opcional, para que aparezcan en la agenda cuando
// se acerque la fecha.
// ============================================================

const FOLLOWUP_TAB_TITLE = 'Seguimientos';
const FOLLOWUP_COLUMNS = [
  'followupId', 'createdAt', 'clientName', 'clientPhone', 'clientEmail',
  'note', 'dueDate', 'status',
];
const FOLLOWUP_LAST_COL = colLetter(FOLLOWUP_COLUMNS.length);

let followupTabReady = false;
async function ensureFollowupTab() {
  if (followupTabReady) return;
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: sheetId(), fields: 'sheets.properties' });
  const exists = (res.data.sheets || []).some((s) => s.properties.title === FOLLOWUP_TAB_TITLE);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: FOLLOWUP_TAB_TITLE } } }] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${FOLLOWUP_TAB_TITLE}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [FOLLOWUP_COLUMNS] },
  });
  followupTabReady = true;
}

function followupObjectToRow(obj) {
  return FOLLOWUP_COLUMNS.map((col) => (obj[col] !== undefined && obj[col] !== null ? String(obj[col]) : ''));
}
function followupRowToObject(row, index) {
  const obj = {};
  FOLLOWUP_COLUMNS.forEach((col, i) => { obj[col] = row[i] !== undefined ? row[i] : ''; });
  obj._sheetRow = index + 2;
  return obj;
}

async function appendFollowup(followup) {
  await ensureFollowupTab();
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range: `'${FOLLOWUP_TAB_TITLE}'!A:${FOLLOWUP_LAST_COL}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [followupObjectToRow(followup)] },
  });
  invalidateCache('followups');
}

async function getAllFollowups() {
  return cachedRead('followups', async () => {
    await ensureFollowupTab();
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId(),
      range: `'${FOLLOWUP_TAB_TITLE}'!A:${FOLLOWUP_LAST_COL}`,
    });
    const rows = res.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(followupRowToObject);
  });
}

async function updateFollowupRow(sheetRow, updates) {
  await ensureFollowupTab();
  const sheets = getSheetsClient();
  const current = await getAllFollowups();
  const existing = current.find((f) => f._sheetRow === sheetRow) || {};
  const merged = { ...existing, ...updates };
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `'${FOLLOWUP_TAB_TITLE}'!A${sheetRow}:${FOLLOWUP_LAST_COL}${sheetRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: [followupObjectToRow(merged)] },
  });
  invalidateCache('followups');
}

const sheetsBackend = {
  appendBooking, getAllBookings, findBookingById, updateBookingRow, COLUMNS, appendGift,
  getAllGifts, updateGiftRow,
  getAllBirthdayRecords, upsertBirthdayRecord,
  appendSessionBono, getAllSessionBonos, findSessionBonoById, updateSessionBonoRow,
  getAllStrikeRecords, upsertStrikeRecord,
  appendLoyaltyMovement, getLoyaltyMovementsForPhone, getAllLoyaltyMovements, updateLoyaltyMovementRow,
  appendProductSale, getAllProductSales, updateProductSaleRow,
  appendFollowup, getAllFollowups, updateFollowupRow,
  appendCustomQuote, getAllCustomQuotes, updateQuoteRow,
  appendDiscount, getAllDiscounts, updateDiscountRow,
  getAllUnsubscribedEmails, appendUnsubscribe,
  // Solo para tools/ (benchmark, compare): medir sin caché.
  _resetReadCache: () => readCache.clear(),
};

// ============================================================
// Interruptor de "base de datos": DATA_BACKEND=sheets (por defecto, lo de
// siempre) o DATA_BACKEND=supabase (mismas funciones, guardado en
// Supabase — ver db-supabase.js). Cualquier otro valor para el arranque,
// para no escribir sin querer en el sitio equivocado.
// ============================================================
const DATA_BACKEND = String(process.env.DATA_BACKEND || 'sheets').trim().toLowerCase();
if (DATA_BACKEND !== 'sheets' && DATA_BACKEND !== 'supabase') {
  throw new Error(`DATA_BACKEND="${process.env.DATA_BACKEND}" no es válido: usa "sheets" o "supabase".`);
}
const backend = DATA_BACKEND === 'supabase' ? require('./db-supabase') : sheetsBackend;

// Modo solo lectura (DATA_READONLY=1, ver readOnly.js): segunda red por si
// alguna escritura llegara hasta aquí — se rechaza en vez de escribir.
if (require('./readOnly').isReadOnly()) {
  const guarded = { ...backend };
  for (const name of Object.keys(backend)) {
    if (/^(append|update|upsert)/.test(name) && typeof backend[name] === 'function') {
      guarded[name] = async () => {
        throw new Error(`Modo solo lectura (DATA_READONLY=1): ${name} no puede escribir.`);
      };
    }
  }
  module.exports = guarded;
} else {
  module.exports = backend;
}
