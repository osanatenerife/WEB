// ============================================================
// Panel en local con datos INVENTADOS, para probarlo sin tocar nada real:
// hoja falsa en memoria, y calendario, emails y Stripe simulados.
//
//   node tools/panel-local.js   →  http://localhost:8130/panel.html  (clave: demo)
// ============================================================
const path = require('path');
const http = require('http');
const fs = require('fs');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const API = path.join(ROOT, 'booking-api');
process.env.PANEL_SECRET = 'demo';
process.env.PORT = process.env.PORT || '3101';
process.env.STRIPE_SECRET_KEY = 'sk_test_falsa';
delete process.env.DATA_BACKEND;

const { createFakeSpreadsheet, loadSheetsWithFake } = require('./lib/fake-sheets');
const { generate } = require('./fake-data');
const fake = createFakeSpreadsheet();
const sheets = loadSheetsWithFake(fake);
let latencyOn = false;
const LATENCY = Number(process.env.LATENCIA || 0); // ms por llamada a la hoja, para imitar a Google
if (LATENCY) {
  const v = fake.client.spreadsheets.values;
  for (const k of ['get', 'update', 'append']) {
    const orig = v[k].bind(v);
    v[k] = async (a) => { if (latencyOn) await new Promise((r) => setTimeout(r, LATENCY)); return orig(a); };
  }
}

const events = new Map();
let n = 0;
const outbox = [];
const stubs = {
  [path.join(API, 'src/lib/sheets.js')]: sheets,
  [path.join(API, 'src/lib/googleCalendar.js')]: {
    getBusyIntervals: async () => [], listEvents: async () => [], getAuth: () => null,
    createBookingEvent: async (cal, e) => { const id = `ev${++n}`; events.set(id, e); return { id }; },
    getEvent: async (cal, id) => events.get(id) || { id, description: '' },
    updateEvent: async (cal, id, p) => { events.set(id, { ...events.get(id), ...p }); return { id }; },
    deleteEvent: async (cal, id) => { events.delete(id); }, isEventUsable: async () => true,
  },
  [path.join(API, 'src/lib/email.js')]: { sendEmail: async (m) => { outbox.push({ to: m.to, subject: m.subject }); } },
};
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && /^\.\.?\//.test(request)) {
    const file = Module._resolveFilename(request, parent, isMain);
    if (stubs[file]) return stubs[file];
  }
  return load.apply(this, arguments);
};

// Agenda de ejemplo alrededor de hoy: una cita ya pasada, una para dentro de
// un rato, una visita de dos tratamientos, una sesión de bono y una de mañana.
async function seed() {
  const data = generate({ now: new Date() });
  for (const b of data.bookings.slice(0, 200)) await sheets.appendBooking(b);
  for (const b of data.sessionBonos.slice(0, 60)) await sheets.appendSessionBono(b);
  const tz = { timeZone: 'Atlantic/Canary' };
  const day = (d) => new Date(Date.now() + d * 864e5).toLocaleDateString('sv-SE', tz);
  const base = { createdAt: new Date().toISOString(), status: 'confirmed', employeeId: 'raquel', employeeName: 'Raquel', calendarId: 'cal', durationMinutes: 30, lang: 'es', paymentType: 'deposit' };
  const add = (o) => sheets.appendBooking({ ...base, email: 'demo@example.com', ...o });
  await add({ bookingId: 'pasada', eventId: 'e1', name: 'Pasada Prueba', phone: '+447700900901', serviceId: 'laser-axilas', serviceName: 'Axilas', date: day(0), time: '00:05', price: 35, amountPaid: 10.5 });
  await add({ bookingId: 'luego', eventId: 'e2', name: 'Llega Antes Demo', phone: '+447700900902', serviceId: 'laser-axilas', serviceName: 'Axilas', date: day(0), time: '23:50', price: 35, amountPaid: 10.5 });
  await add({ bookingId: 'grupo1', eventId: 'e3', name: 'Dos Tratamientos Demo', phone: '+447700900903', serviceId: 'limpieza-profunda', serviceName: 'Limpieza profunda', date: day(0), time: '23:00', price: 65, amountPaid: 19.5 });
  await add({ bookingId: 'grupo2', eventId: 'e3', name: 'Dos Tratamientos Demo', phone: '+447700900903', serviceId: 'laser-axilas', serviceName: 'Axilas', date: day(0), time: '23:00', price: 35, amountPaid: 10.5 });
  await add({ bookingId: 'manana', eventId: 'e4', name: 'Viene Un Día Antes Demo', phone: '+447700900904', serviceId: 'laser-axilas', serviceName: 'Axilas', date: day(1), time: '12:00', price: 35, amountPaid: 0, depositPaidHow: '' });
  await add({ bookingId: 'dividida', eventId: 'e5', name: 'Pago Dividido Demo', phone: '+447700900905', serviceId: 'limpieza-profunda', serviceName: 'Limpieza profunda', employeeId: 'vanessa', employeeName: 'Vanessa', date: day(0), time: '00:30', price: 65, amountPaid: 40, depositPaidHow: 'bizum', depositAmount2: 15, depositPaidHow2: 'efectivo' });
  await add({ bookingId: 'pagada', eventId: 'e6', name: 'Pagada Online Demo', phone: '+447700900906', serviceId: 'laser-axilas', serviceName: 'Axilas', date: day(1), time: '15:00', price: 35, amountPaid: 35, finalAmount: 35, paymentType: 'total' });
  await sheets.appendLoyaltyMovement({ date: day(0), phoneNormalized: '700900901', name: 'Pasada Prueba', type: 'earn', bookingId: 'x', amount: 12 });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg' };
seed().then(() => {
  latencyOn = true;
  sheets._resetReadCache();
  require(path.join(API, 'server.js'));
  http.createServer((req, res) => {
    const p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/__estado') return sheets.getAllBookings().then((b) => { res.end(JSON.stringify({ bookings: b, outbox })); });
    if (p === '/js/booking-config.js') { res.setHeader('Content-Type', TYPES['.js']); return res.end(`const BOOKING_API_BASE = "http://localhost:${process.env.PORT}/api"; window.BOOKING_LANG = 'es';`); }
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  }).listen(8130, '127.0.0.1', () => console.log('Panel de prueba: http://localhost:8130/panel.html (clave: demo)'));
});
