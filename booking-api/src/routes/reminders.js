const express = require('express');
const { getAllBookings, updateBookingRow } = require('../lib/sheets');
const { sendEmail } = require('../lib/email');
const { catalogueBlockFor } = require('../lib/emailCatalogue');
const { sendWhatsAppTemplate } = require('../lib/whatsapp');
const { localToISO } = require('../lib/timezone');
const hours = require('../config/hours');
const { sendBookingConfirmationEmail } = require('./webhook');

const router = express.Router();

// Ventana real: recordatorio entre 36 y 60h antes de la cita (~48h).
// Tiene que ser ancha porque GitHub Actions no garantiza que el cron
// dispare cada hora en punto — en la práctica, en cuentas normales, puede
// retrasarse varias horas cuando hay mucha carga en GitHub (a veces hasta
// 8-9h entre una ejecución y la siguiente, aunque esté puesto "cada hora").
// Con la ventana antigua (47-49h, solo 2h de margen) muchas citas se
// quedaban sin recordatorio porque su ventana se abría y cerraba entera
// en el hueco entre dos ejecuciones reales — nunca llegaba a dispararse.
const WINDOW_MIN_HOURS = 36;
const WINDOW_MAX_HOURS = 60;

function appointmentDateTime(booking) {
  const time = booking.time.length === 5 ? booking.time : `${booking.time}:00`;
  return new Date(localToISO(booking.date, time, hours.timezone));
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Varios tratamientos reservados juntos en la misma visita (p.ej. íntimo +
// axilas + piernas) comparten el mismo evento de Google Calendar, pero son
// filas independientes en la Sheet — sin agrupar, cada una mandaba su
// propio recordatorio (2-3 emails/WhatsApp casi idénticos para UNA sola
// cita) y el importe pendiente que mostraba cada uno era solo el de esa
// línea, no el total real que queda por cobrar en esa visita.
function groupKey(b) {
  return (b.calendarId && b.eventId) ? `${b.calendarId}|${b.eventId}` : `solo:${b.bookingId}`;
}

// Saldo pendiente de pago en el centro para TODA la visita (suma de las
// líneas del grupo), para el recordatorio de WhatsApp.
function pendingBalanceFor(group) {
  const total = group.reduce((sum, b) => sum + (Number(b.price) || 0), 0);
  const paid = group.reduce((sum, b) => sum + (Number(b.amountPaid) || 0), 0);
  const remainder = Math.max(0, round2(total - paid));
  return `${remainder.toFixed(2)} €`;
}

function serviceNamesFor(group) {
  return group.map((b) => b.serviceName).filter(Boolean).join(' + ');
}

// Un envío de confirmación puede fallar puntualmente (Resend caído, un
// email raro que rebota...) y antes eso se quedaba así para siempre — la
// clienta solo se enteraba si preguntaba. Esta función, llamada en cada
// pasada de "send-reminders" (ya se dispara sola de forma periódica), busca
// citas confirmadas y futuras cuyo email de confirmación nunca se marcó
// como enviado con éxito, y lo reintenta sola.
const CONFIRMATION_RETRY_MIN_AGE_MINUTES = 10;

async function retryMissingConfirmations(all, now) {
  const groupsMap = new Map();
  all
    .filter((b) => b.status === 'confirmed' && b.email && b.confirmationEmailSent !== '1')
    .forEach((b) => {
      const key = groupKey(b);
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(b);
    });

  const dueGroups = Array.from(groupsMap.values()).filter((group) => {
    const first = group[0];
    // Solo futuras — no tiene sentido "confirmar" una cita que ya pasó.
    if (appointmentDateTime(first).getTime() <= now) return false;
    // Deja pasar un margen desde que se creó, para no pisar un envío que
    // todavía está en curso justo al dar de alta la reserva (el envío
    // normal es síncrono, pero por si acaso).
    const createdMs = first.createdAt ? new Date(first.createdAt).getTime() : 0;
    if (createdMs && (now - createdMs) < CONFIRMATION_RETRY_MIN_AGE_MINUTES * 60000) return false;
    return true;
  });

  let retried = 0;
  const errors = [];
  for (const group of dueGroups) {
    const first = group[0];
    const combinedServiceName = serviceNamesFor(group);
    const combinedDuration = group.reduce((sum, b) => sum + (Number(b.durationMinutes) || 0), 0);
    const combinedPrice = group.reduce((sum, b) => sum + (Number(b.price) || 0), 0);
    const combinedPaid = group.reduce((sum, b) => sum + (Number(b.amountPaid) || 0), 0);
    try {
      const ok = await sendBookingConfirmationEmail({
        clientEmail: first.email, clientName: first.name, clientPhone: first.phone,
        serviceName: combinedServiceName, primaryServiceId: first.serviceId,
        date: first.date, time: first.time, employeeName: first.employeeName,
        amountPaid: combinedPaid, price: combinedPrice, lang: first.lang,
        durationMinutes: combinedDuration,
        bookingIds: group.map((b) => b.bookingId),
      });
      if (ok) retried++;
    } catch (err) {
      console.error(`Error reintentando confirmación para ${first.email}:`, err.message);
      errors.push({ bookingIds: group.map((b) => b.bookingId), error: err.message });
    }
  }
  return { checked: dueGroups.length, retried, errors };
}

// Mismo límite que FREE_CANCEL_HOURS en myBookings.js.
const FREE_CANCEL_HOURS = 48;

const EMAIL_STRINGS = {
  es: {
    subject: 'Recordatorio: tu próxima cita en Osana',
    locale: 'es-ES',
    title: (name, weekday) => (name ? `${name}, nos vemos el ${weekday}.` : `Nos vemos el ${weekday}.`),
    when: (day, time) => `${day}, a las ${time}`,
    withWho: (service, who) => (who ? `${service}, con ${who}` : service),
    manageUrl: 'https://osana.es/mis-reservas.html',
    manageBtn: 'Cambiar o cancelar mi cita',
    freeUntil: (limit) => `Puedes cancelar sin coste hasta el ${limit}.`,
    late: 'Faltan menos de 48 horas: si cancelas ahora, el importe pagado no se reembolsa.',
    pending: 'Pendiente de pago en el centro',
  },
  en: {
    subject: 'Reminder: your upcoming Osana appointment',
    locale: 'en-GB',
    title: (name, weekday) => (name ? `${name}, see you on ${weekday}.` : `See you on ${weekday}.`),
    when: (day, time) => `${day}, at ${time}`,
    withWho: (service, who) => (who ? `${service}, with ${who}` : service),
    manageUrl: 'https://osana.es/en/mis-reservas.html',
    manageBtn: 'Change or cancel my appointment',
    freeUntil: (limit) => `You can cancel free of charge until ${limit}.`,
    late: 'There are less than 48 hours to go: if you cancel now, the amount paid will not be refunded.',
    pending: 'Amount pending at the centre',
  },
  it: {
    subject: 'Promemoria: il tuo prossimo appuntamento da Osana',
    locale: 'it-IT',
    title: (name, weekday) => (name ? `${name}, ci vediamo ${weekday}.` : `Ci vediamo ${weekday}.`),
    when: (day, time) => `${day}, alle ${time}`,
    withWho: (service, who) => (who ? `${service}, con ${who}` : service),
    manageUrl: 'https://osana.es/it/mis-reservas.html',
    manageBtn: 'Modifica o cancella il mio appuntamento',
    freeUntil: (limit) => `Puoi cancellare gratuitamente fino a ${limit}.`,
    late: "Mancano meno di 48 ore: se cancelli ora, l'importo pagato non viene rimborsato.",
    pending: 'Importo da saldare in centro',
  },
};

// El recordatorio sale entre 60 y 36h antes, así que a veces llega cuando ya
// ha pasado el límite de cancelación sin coste: se dice la fecha límite
// exacta, o que ya ha pasado — nunca se promete algo que la web no cumplirá.
function reminderHtml(group, lang, now, catalogue) {
  const t = EMAIL_STRINGS[lang] || EMAIL_STRINGS.es;
  const first = group[0];
  const at = appointmentDateTime(first);
  const fmt = (date, options) => date.toLocaleString(t.locale, { timeZone: hours.timezone, ...options });
  const limit = new Date(at.getTime() - FREE_CANCEL_HOURS * 3600000);
  const cancelLine = limit.getTime() > now
    ? t.freeUntil(t.when(fmt(limit, { weekday: 'long', day: 'numeric', month: 'long' }), fmt(limit, { hour: '2-digit', minute: '2-digit', hour12: false })))
    : t.late;
  const firstName = escapeHtml(String(first.name || '').trim().split(/\s+/)[0]);

  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;background:#ffffff;color:#2e1d1c;">
    <div style="padding:32px 24px 30px;">
      <img src="https://osana.es/images/logo-full-negro.png" alt="Osana" height="24" style="display:block;height:24px;width:auto;border:0;margin:0 0 26px;">
      <h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:400;">${t.title(firstName, fmt(at, { weekday: 'long' }))}</h1>
      <p style="margin:0 0 22px;font-size:17px;line-height:1.5;">${t.when(fmt(at, { day: 'numeric', month: 'long' }), escapeHtml(first.time))}<br>${escapeHtml(t.withWho(serviceNamesFor(group), first.employeeName))}</p>
      <a href="${t.manageUrl}" style="display:inline-block;background:#2e191b;color:#ffffff;text-decoration:none;padding:14px 24px;font-size:15px;">${t.manageBtn}</a>
      <p style="margin:20px 0 0;color:#6b5a50;font-size:14px;line-height:1.6;">${cancelLine}<br>${t.pending}: ${pendingBalanceFor(group)}<br>Calle Manuel Bello Ramos, 56, Adeje</p>
    </div>
    ${catalogue}
  </div>`;
}

router.get('/send-reminders', async (req, res) => {
  const expected = process.env.REMINDER_CRON_SECRET;
  if (!expected || req.query.secret !== expected) {
    return res.status(403).json({ error: 'No autorizado' });
  }

  try {
    const all = await getAllBookings();
    const now = Date.now();

    // Aprovecha esta misma llamada periódica (ya se dispara sola) para
    // reintentar también las confirmaciones de reserva que fallaron al
    // mandarse — así no hace falta configurar otro disparador aparte.
    const confirmationRetry = await retryMissingConfirmations(all, now);

    const groupsMap = new Map();
    all.filter((b) => b.status === 'confirmed' && b.email).forEach((b) => {
      const key = groupKey(b);
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(b);
    });

    // Un grupo está "pendiente" si le toca (está en la ventana de 47-49h) y
    // le queda al menos una línea sin recordatorio enviado (por si un envío
    // anterior falló a medias). Todas las líneas de un mismo grupo comparten
    // fecha/hora, así que basta con mirar la primera para calcular cuánto
    // falta para la cita.
    const dueGroups = Array.from(groupsMap.values()).filter((group) => {
      const hrs = (appointmentDateTime(group[0]).getTime() - now) / 3600000;
      return hrs >= WINDOW_MIN_HOURS && hrs <= WINDOW_MAX_HOURS && group.some((b) => b.reminderSent !== 'sent');
    });

    let sent = 0;
    const errors = [];
    for (const group of dueGroups) {
      const first = group[0];
      const lang = first.lang === 'en' ? 'en' : first.lang === 'it' ? 'it' : 'es';
      const strings = EMAIL_STRINGS[lang];
      const locale = lang === 'en' ? 'en-GB' : lang === 'it' ? 'it-IT' : 'es-ES';
      const dateLabel = appointmentDateTime(first).toLocaleDateString(locale, {
        weekday: 'long', day: 'numeric', month: 'long',
      });
      // Email y WhatsApp son canales independientes: un fallo en uno (por
      // ejemplo, un email mal configurado) no debe impedir que el otro se
      // intente igualmente.
      let emailOk = true;
      try {
        await sendEmail({
          to: first.email,
          subject: strings.subject,
          html: reminderHtml(group, lang, now, await catalogueBlockFor(first.email, lang)),
        });
      } catch (emailErr) {
        emailOk = false;
        console.error(`Error enviando email a ${first.email}:`, emailErr.message);
        errors.push({ bookingIds: group.map((b) => b.bookingId), channel: 'email', error: emailErr.message });
      }
      // El WhatsApp es un extra: si Twilio no está configurado todavía,
      // sendWhatsAppTemplate no hace nada; si falla el envío, no debe
      // impedir que el recordatorio quede marcado como intentado.
      if (first.phone) {
        try {
          await sendWhatsAppTemplate({
            to: first.phone,
            variables: {
              1: first.name || '', 2: dateLabel, 3: first.time, 4: serviceNamesFor(group),
              5: pendingBalanceFor(group),
            },
          });
        } catch (waErr) {
          console.error(`Error enviando WhatsApp a ${first.phone}:`, waErr.message);
          errors.push({ bookingIds: group.map((b) => b.bookingId), channel: 'whatsapp', error: waErr.message });
        }
      }
      // Si el email falló (p.ej. se llegó al límite diario de envíos), NO se
      // marca como enviado — así esta cita se vuelve a intentar en la
      // siguiente pasada, en vez de quedarse para siempre sin recordatorio
      // por un fallo que nada tiene que ver con la cita en sí.
      if (emailOk) {
        for (const b of group) {
          try {
            await updateBookingRow(b._sheetRow, b, { reminderSent: 'sent' });
          } catch (err) {
            console.error(`Error marcando recordatorio como enviado para ${b.bookingId}:`, err.message);
            errors.push({ bookingId: b.bookingId, error: err.message });
          }
        }
        sent++;
      }
    }

    res.json({ checked: all.length, due: dueGroups.length, sent, errors, confirmationRetry });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'No se pudieron enviar los recordatorios.' });
  }
});

// ── Prueba manual: manda la plantilla de recordatorio ya mismo a un
// teléfono concreto, sin esperar a que una cita real entre en la ventana
// de 47-49h — solo para verificar que Twilio/WhatsApp están bien
// configurados (nuevo número, plantilla aprobada...) antes de confiar en
// el envío automático.
router.get('/test-whatsapp', async (req, res) => {
  const expected = process.env.REMINDER_CRON_SECRET;
  if (!expected || req.query.secret !== expected) {
    return res.status(403).json({ error: 'No autorizado' });
  }
  if (!req.query.phone) {
    return res.status(400).json({ error: 'Indica ?phone=612345678' });
  }
  try {
    const data = await sendWhatsAppTemplate({
      to: req.query.phone,
      variables: { 1: 'Prueba', 2: 'hoy', 3: '12:00', 4: 'Mensaje de prueba', 5: '0.00 €' },
    });
    res.json({ ok: true, sid: data.sid, status: data.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'No se pudo enviar el WhatsApp de prueba.' });
  }
});

module.exports = router;
