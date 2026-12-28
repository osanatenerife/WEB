const express = require('express');
const crypto = require('crypto');
const { constructWebhookEvent } = require('../lib/stripeClient');
const { getEvent, updateEvent, deleteEvent } = require('../lib/googleCalendar');
const { appendBooking, appendGift, getAllGifts, appendSessionBono, getAllSessionBonos, getAllBookings, getAllCustomQuotes, updateQuoteRow, appendLoyaltyMovement, getLoyaltyMovementsForPhone, findBookingById, updateBookingRow } = require('../lib/sheets');
const { earnRateFor, computeLoyaltyBalance, currentExpiryDate, MIN_REDEEM_AMOUNT } = require('../config/loyalty');
const { accountingCategoryFor } = require('../config/accountingCategories');
const { normalizePhone, normalizeEmail } = require('../lib/clientId');
const { earnLoyalty } = require('../lib/loyaltyEarn');
const { sendEmail } = require('../lib/email');
const { catalogueBlockFor } = require('../lib/emailCatalogue');
const { generateGiftCardBuffer } = require('../lib/giftCard');
const { withLock } = require('../lib/asyncLock');
const { googleCalendarLink } = require('../lib/calendarLink');
const services = require('../config/services');
const employees = require('../config/employees');
const bonos = require('../config/bonos');

const router = express.Router();

const GIFT_VALIDITY_MONTHS = 6;
const BONO_VALIDITY_MONTHS = 12;
const SALON_EMAIL = process.env.GIFT_NOTIFY_EMAIL || 'osanatenerife@gmail.com';

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function randomVoucherCode() {
  return 'OSANA-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// Línea con el saldo de fidelización, para incluir en la confirmación de
// reserva (así la clienta se entera de cuánto tiene sin tener que entrar
// a "Mis reservas").
async function loyaltyBalanceLine(clientPhone, lang) {
  if (!clientPhone) return '';
  try {
    const movements = await getLoyaltyMovementsForPhone(normalizePhone(clientPhone));
    const balance = computeLoyaltyBalance(movements);
    if (balance <= 0) return '';
    const locale = lang === 'en' ? 'en-GB' : lang === 'it' ? 'it-IT' : 'es-ES';
    const expiryLabel = currentExpiryDate().toLocaleDateString(locale, {
      day: 'numeric', month: 'long', year: 'numeric',
    });
    if (lang === 'en') return `<p>💶 <strong>Your loyalty balance: ${balance.toFixed(2)} €</strong> — usable as a discount on your next single treatment paid at the centre. Expires ${expiryLabel}.</p>`;
    if (lang === 'it') return `<p>💶 <strong>Il tuo credito fedeltà: ${balance.toFixed(2)} €</strong> — utilizzabile come sconto sul tuo prossimo trattamento singolo pagato in centro. Scade il ${expiryLabel}.</p>`;
    return `<p>💶 <strong>Tu saldo acumulado: ${balance.toFixed(2)} €</strong> — puedes usarlo como descuento en tu próximo tratamiento suelto pagado en el centro. Caduca el ${expiryLabel}.</p>`;
  } catch (e) {
    console.error('No se pudo calcular el saldo para el email de confirmación:', e);
    return '';
  }
}

function formatDateLabel(dateStr, lang) {
  try {
    const d = new Date(`${dateStr}T12:00:00`);
    const locale = lang === 'en' ? 'en-GB' : lang === 'it' ? 'it-IT' : 'es-ES';
    return d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
  } catch (e) {
    return dateStr;
  }
}

// Puntos ganados por la parte ya pagada online (siempre "tarjeta") — es una
// estimación en el momento de la reserva, no la cifra final: el resto que
// se pague en el centro se calcula aparte al cerrar la cita (y puede ganar
// más si se paga en efectivo).
function estimatedEarnLine(primaryServiceId, paidOnline, lang) {
  if (!primaryServiceId || paidOnline <= 0) return '';
  const category = accountingCategoryFor(primaryServiceId);
  if (!category) return '';
  const earned = round2(paidOnline * earnRateFor(category, 'tarjeta'));
  if (earned <= 0) return '';
  if (lang === 'en') return `<p style="margin:0 0 4px;color:#f6eeda;font-size:14px;font-weight:600;">+${earned.toFixed(2)} € earned from this booking</p>`;
  if (lang === 'it') return `<p style="margin:0 0 4px;color:#f6eeda;font-size:14px;font-weight:600;">+${earned.toFixed(2)} € guadagnati con questa prenotazione</p>`;
  return `<p style="margin:0 0 4px;color:#f6eeda;font-size:14px;font-weight:600;">+${earned.toFixed(2)} € ganados con esta reserva</p>`;
}

const BOOKING_EMAIL_STRINGS = {
  es: {
    manageUrl: 'https://osana.es/mis-reservas.html',
    reason: 'Motivo de reserva', date: 'Fecha', time: 'Hora', specialist: 'Esteticista',
    paidOnline: 'Pagado online', remaining: 'Resto a pagar en el centro',
    title: 'Reserva confirmada', hi: 'Hola',
    thanks: 'gracias por confiar en nosotras. Aquí tienes los detalles de tu cita:',
    manageBtn: 'Gestionar mi reserva',
    addToCalendar: '📅 Añadir a Google Calendar',
    cancelNote: 'Puedes cancelar o reprogramar hasta 48h antes sin coste.',
    loyaltyTitle: 'Programa de fidelidad',
    subject: 'Reserva confirmada — Osana',
    purchaseTitle: 'Compra confirmada', purchaseSubject: 'Compra confirmada — Osana',
    purchaseThanks: 'gracias por tu compra. Aquí tienes el resumen:',
    purchased: 'Has comprado',
    pendingTitle: 'Sesiones pagadas pendientes de agendar',
    pendingItem: (name, n) => `${name} — ${n} ${n === 1 ? 'sesión' : 'sesiones'}`,
    pendingHelp: 'Resérvalas cuando quieras desde "Mis reservas" con tu teléfono y tu email: eliges el tratamiento, el día y la hora, sin volver a pagar. Tienes 12 meses para usarlas.',
    bookSessionsBtn: 'Reservar mis sesiones',
    conditions: [
      'Se acumula un 4% de tus compras (tratamientos, bonos de sesiones o productos), un 6% si pagas en efectivo.',
      'Importe mínimo de canje: 10 €.',
      'Se canjea en tratamientos sueltos y en bonos de sesiones (no en productos ni en bonos regalo).',
      'No se puede canjear en masajes, maderoterapia ni drenaje linfático, ni en promociones.',
      'No se puede combinar con un código de descuento en la misma reserva.',
      'El saldo generado caduca cada 31 de diciembre — la cuenta empieza de cero cada 1 de enero.',
      'No es transferible entre clientas ni canjeable por dinero en efectivo — solo como descuento en un tratamiento o bono.',
    ],
  },
  en: {
    manageUrl: 'https://osana.es/en/mis-reservas.html',
    reason: 'Reason for booking', date: 'Date', time: 'Time', specialist: 'Specialist',
    paidOnline: 'Paid online', remaining: 'Remaining at the centre',
    title: 'Booking confirmed', hi: 'Hi',
    thanks: 'thank you for booking with us. Here are your appointment details:',
    manageBtn: 'Manage my booking',
    addToCalendar: '📅 Add to Google Calendar',
    cancelNote: 'Free cancellation or rescheduling up to 48h before.',
    loyaltyTitle: 'Loyalty program',
    subject: 'Booking confirmed — Osana',
    purchaseTitle: 'Purchase confirmed', purchaseSubject: 'Purchase confirmed — Osana',
    purchaseThanks: 'thank you for your purchase. Here is your summary:',
    purchased: 'You bought',
    pendingTitle: 'Paid sessions ready to book',
    pendingItem: (name, n) => `${name} — ${n} session${n === 1 ? '' : 's'}`,
    pendingHelp: 'Book them whenever you like from "My bookings" with your phone and email: choose the treatment, day and time, with nothing more to pay. You have 12 months to use them.',
    bookSessionsBtn: 'Book my sessions',
    conditions: [
      'You earn 4% of your purchases (treatments, session packages or products), 6% if paid in cash.',
      'Minimum redemption amount: €10.',
      'Redeemable on single treatments and session packages (not on products or gift vouchers).',
      "Can't be redeemed on massages, wood therapy, lymphatic drainage, or promotions.",
      "Can't be combined with a discount code on the same booking.",
      'Balance earned expires every December 31st — the count starts fresh each January 1st.',
      'Not transferable between clients or redeemable for cash — only as a discount on a treatment or package.',
    ],
  },
  it: {
    manageUrl: 'https://osana.es/it/mis-reservas.html',
    reason: 'Motivo della prenotazione', date: 'Data', time: 'Ora', specialist: 'Specialista',
    paidOnline: 'Pagato online', remaining: 'Da saldare in centro',
    title: 'Prenotazione confermata', hi: 'Ciao',
    thanks: 'grazie per averci scelto. Ecco i dettagli del tuo appuntamento:',
    manageBtn: 'Gestisci la mia prenotazione',
    addToCalendar: '📅 Aggiungi a Google Calendar',
    cancelNote: 'Cancellazione o riprogrammazione gratuite fino a 48h prima.',
    loyaltyTitle: 'Programma fedeltà',
    subject: 'Prenotazione confermata — Osana',
    purchaseTitle: 'Acquisto confermato', purchaseSubject: 'Acquisto confermato — Osana',
    purchaseThanks: 'grazie per il tuo acquisto. Ecco il riepilogo:',
    purchased: 'Hai acquistato',
    pendingTitle: 'Sedute pagate da prenotare',
    pendingItem: (name, n) => `${name} — ${n} sedut${n === 1 ? 'a' : 'e'}`,
    pendingHelp: 'Prenotale quando vuoi da "Le mie prenotazioni" con il tuo telefono e la tua email: scegli il trattamento, il giorno e l\'ora, senza pagare di nuovo. Hai 12 mesi per usarle.',
    bookSessionsBtn: 'Prenota le mie sedute',
    conditions: [
      'Accumuli il 4% dei tuoi acquisti (trattamenti, pacchetti di sedute o prodotti), il 6% se paghi in contanti.',
      'Importo minimo di utilizzo: 10 €.',
      'Utilizzabile su trattamenti singoli e pacchetti di sedute (non su prodotti o buoni regalo).',
      'Non utilizzabile su massaggi, maderoterapia, drenaggio linfatico o promozioni.',
      'Non è combinabile con un codice sconto nella stessa prenotazione.',
      'Il credito accumulato scade ogni 31 dicembre — il conteggio riparte da zero ogni 1° gennaio.',
      'Non è trasferibile tra clienti né convertibile in denaro — solo come sconto su un trattamento o pacchetto.',
    ],
  },
};

// pendingSessions: [{ name, sessions }] — sesiones ya pagadas que quedan por
// agendar (resto de un bono, o tratamientos comprados "para después"); se
// explica en el email cómo reservarlas desde "Mis reservas".
// noAppointment: compra sin cita (todo para agendar después).
async function sendBookingConfirmationEmail({ clientEmail, clientName, clientPhone, serviceName, primaryServiceId, date, time, employeeName, amountPaid, price, lang, durationMinutes, bookingIds, pendingSessions, noAppointment }) {
  if (!clientEmail) return false;
  const t = BOOKING_EMAIL_STRINGS[lang] || BOOKING_EMAIL_STRINGS.es;
  const pendingList = Array.isArray(pendingSessions) ? pendingSessions.filter((p) => p && p.sessions > 0) : [];
  const total = Number(price) || 0;
  const paid = Number(amountPaid) || 0;
  const pending = Math.max(0, round2(total - paid));
  const dateLabel = formatDateLabel(date, lang);
  const manageUrl = t.manageUrl;
  const calendarUrl = noAppointment ? '' : googleCalendarLink({
    title: serviceName || 'Cita Osana', dateStr: date, timeStr: time, durationMinutes,
    details: employeeName ? `${t.specialist}: ${employeeName}` : '',
  });

  const rows = [
    [noAppointment ? t.purchased : t.reason, escapeHtml(serviceName || '')],
    ...(noAppointment ? [] : [
      [t.date, escapeHtml(dateLabel)],
      [t.time, escapeHtml(time || '')],
      [t.specialist, escapeHtml(employeeName || '')],
    ]),
    [t.paidOnline, `${paid.toFixed(2)} €`],
    ...(pending > 0 ? [[t.remaining, `${pending.toFixed(2)} €`]] : []),
  ];
  const rowsHtml = rows.map(([label, value], i) => `
    <tr>
      <td style="padding:10px 0;${i < rows.length - 1 ? 'border-bottom:1px solid #e8e2d8;' : ''}color:#8a8178;font-size:13px;">${label}</td>
      <td style="padding:10px 0;${i < rows.length - 1 ? 'border-bottom:1px solid #e8e2d8;' : ''}text-align:right;font-weight:600;color:#1a1612;font-size:14px;">${value}</td>
    </tr>`).join('');

  const earnedLine = estimatedEarnLine(primaryServiceId, paid, lang);
  const loyaltyLine = await loyaltyBalanceLine(clientPhone, lang);
  const loyaltyConditionsHtml = `<ul style="margin:10px 0 0;padding:0 0 0 16px;text-align:left;color:#cbbfae;font-size:11px;line-height:1.7;">${t.conditions.map((c) => `<li>${c}</li>`).join('')}</ul>`;

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;background:#f6eeda;">
    <div style="background:#1a1612;padding:30px 24px 26px;text-align:center;">
      <img src="https://osana.es/images/logo-full-blanco.png" alt="Osana" style="height:36px;width:auto;display:inline-block;margin:0 0 16px;border:0;">
      <h1 style="margin:0;color:#f6eeda;font-size:20px;font-weight:600;">${noAppointment ? t.purchaseTitle : t.title} ✓</h1>
    </div>
    <div style="padding:28px 24px;">
      <p style="margin:0 0 20px;color:#1a1612;font-size:15px;">${t.hi} ${escapeHtml(clientName || '')}, ${noAppointment ? t.purchaseThanks : t.thanks}</p>
      <table style="width:100%;border-collapse:collapse;">${rowsHtml}</table>
      ${pendingList.length ? `<div style="margin:24px 0 0;padding:16px 18px;background:#fff;border:1px solid #ac977e;">
        <p style="margin:0 0 8px;color:#1a1612;font-size:13px;font-weight:700;">${t.pendingTitle}</p>
        <ul style="margin:0 0 10px;padding:0 0 0 18px;color:#1a1612;font-size:13.5px;line-height:1.7;">${pendingList.map((p) => `<li>${escapeHtml(t.pendingItem(p.name, p.sessions))}</li>`).join('')}</ul>
        <p style="margin:0;color:#5c544b;font-size:12.5px;line-height:1.6;">${t.pendingHelp}</p>
      </div>` : ''}
      <div style="text-align:center;margin:28px 0 8px;">
        <a href="${manageUrl}" style="display:inline-block;background:#ac977e;color:#1a1612;text-decoration:none;padding:13px 32px;font-size:12px;letter-spacing:1px;text-transform:uppercase;font-weight:600;">${pendingList.length ? t.bookSessionsBtn : t.manageBtn}</a>
      </div>
      ${calendarUrl ? `<div style="text-align:center;margin:0 0 20px;"><a href="${calendarUrl}" style="color:#ac977e;text-decoration:underline;font-size:12.5px;">${t.addToCalendar}</a></div>` : ''}
      ${noAppointment ? '' : `<p style="text-align:center;color:#8a8178;font-size:12px;margin:0;">${t.cancelNote}</p>`}
    </div>
    ${await catalogueBlockFor(clientEmail, lang)}
    <div style="background:#1a1612;padding:24px;text-align:center;">
      <p style="margin:0 0 10px;color:#ac977e;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;">${t.loyaltyTitle}</p>
      ${earnedLine}
      ${loyaltyLine.replace(/<p>/, '<p style="margin:0 0 8px;color:#f6eeda;font-size:13px;">').replace('💶 ', '')}
      ${loyaltyConditionsHtml}
    </div>
  </div>`;

  try {
    await sendEmail({ to: clientEmail, subject: noAppointment ? t.purchaseSubject : t.subject, html });
    // Marca cada fila de esta visita como "ya confirmada" — así la tarea
    // periódica de reintentos (ver reminders.js) no vuelve a intentarlo ni
    // manda una confirmación duplicada.
    if (Array.isArray(bookingIds) && bookingIds.length) {
      for (const id of bookingIds) {
        try {
          const b = await findBookingById(id);
          if (b) await updateBookingRow(b._sheetRow, b, { confirmationEmailSent: '1' });
        } catch (markErr) {
          console.error('No se pudo marcar confirmationEmailSent:', markErr);
        }
      }
    }
    return true;
  } catch (emailErr) {
    console.error('No se pudo enviar el email de confirmación de reserva:', emailErr);
    // Este fallo se tragaba en silencio — nadie se enteraba de que una
    // clienta se había quedado sin su email de confirmación hasta que ella
    // misma preguntaba. Avisamos al salón para que pueda escribirle a mano
    // mientras se investiga la causa real. La tarea periódica de reintentos
    // (reminders.js) volverá a intentarlo sola más adelante, así que no
    // hace falta hacer nada más aquí que avisar.
    try {
      await sendEmail({
        to: SALON_EMAIL,
        subject: `⚠️ No se pudo mandar la confirmación a ${clientName || 'una clienta'}`,
        html: `<p>Ha fallado el envío del email de confirmación de reserva a <strong>${escapeHtml(clientEmail)}</strong> (${escapeHtml(clientName || '')}, ${escapeHtml(clientPhone || '')}).</p><p>Tratamiento: ${escapeHtml(serviceName || '')} · ${escapeHtml(date || '')} ${escapeHtml(time || '')}</p><p>Motivo: ${escapeHtml(emailErr.message || String(emailErr))}</p><p>Se reintentará automáticamente más tarde — no hace falta que hagas nada, salvo que quieras avisarla ya por WhatsApp de que su cita quedó confirmada igualmente.</p>`,
      });
    } catch (alertErr) {
      console.error('Tampoco se pudo mandar el aviso de fallo al salón:', alertErr);
    }
    return false;
  }
}

// Aviso interno a Osana cada vez que se confirma una reserva/pago — antes
// solo se veía en Google Calendar, así que si no se está mirando el
// calendario en ese momento, una reserva nueva podía pasar desapercibida.
async function notifySalonNewBooking({ clientName, clientPhone, clientEmail, serviceName, date, time, employeeName, amountPaid, price, laterNote }) {
  const total = Number(price) || 0;
  const paid = Number(amountPaid) || 0;
  const pending = Math.max(0, round2(total - paid));
  const noAppointment = !date;
  try {
    await sendEmail({
      to: SALON_EMAIL,
      subject: noAppointment
        ? `🛍️ Nueva compra sin cita: ${serviceName || ''}`
        : `📅 Nueva reserva: ${serviceName || ''} — ${date} ${time}`,
      html: `
        <p><strong>${escapeHtml(serviceName || '')}</strong></p>
        <p>${noAppointment ? 'Sin cita — la clienta agendará las sesiones desde Mis reservas (o podéis agendárselas desde el panel).' : `${date} a las ${time} · con ${escapeHtml(employeeName || '')}`}</p>
        ${laterNote ? `<p>${escapeHtml(laterNote)}</p>` : ''}
        <p>Clienta: ${escapeHtml(clientName || '')} · ${escapeHtml(clientPhone || '')}${clientEmail ? ` · ${escapeHtml(clientEmail)}` : ''}</p>
        <p>Pagado online: <strong>${paid.toFixed(2)} €</strong>${pending > 0 ? ` · Pendiente en el centro: <strong>${pending.toFixed(2)} €</strong>` : ' (pago completo)'}</p>
      `,
    });
  } catch (e) {
    console.error('No se pudo mandar el aviso de nueva reserva al salón:', e);
  }
}

async function handleBookingPayment(session) {
  const {
    bookingId, calendarId, eventId, serviceId, employeeId, date, time,
    durationMinutes, clientName, clientPhone, clientEmail, clientBirthdate, price, amount, paymentType, lang,
    extraServiceIds, termsAcceptedAt, redeemAmount,
  } = session.metadata || {};

  // Stripe puede reenviar el mismo evento más de una vez (reintentos si la
  // respuesta tarda, reenvíos manuales...). Si esta reserva ya se registró,
  // no volvemos a crear nada ni a mandar los emails otra vez.
  if (bookingId && await findBookingById(bookingId)) {
    console.log(`checkout.session.completed repetido para bookingId ${bookingId} — se omite (ya procesado).`);
    return;
  }

  // Si el cliente aplicó un cupón en Stripe, lo realmente cobrado
  // (session.amount_total) puede ser menor que el "amount" que calculamos
  // antes de pagar — usamos el importe real para no descuadrar las cuentas.
  const discountCents = (session.total_details && session.total_details.amount_discount) || 0;
  const realAmountPaid = typeof session.amount_total === 'number'
    ? Math.round(session.amount_total) / 100
    : Number(amount) || 0;
  const couponNote = discountCents > 0 ? ` (cupón aplicado: -${(discountCents / 100).toFixed(2)} €)` : '';

  if (calendarId && eventId) {
    const current = await getEvent(calendarId, eventId).catch(() => null);
    const newDescription = current
      ? (current.description || '').replace(
          '⏳ PENDIENTE DE PAGO — se confirma automáticamente al completar el pago.',
          `✅ PAGADO — ${realAmountPaid.toFixed(2)} € (${paymentType}) recibido correctamente por Stripe.${couponNote}`
        )
      : undefined;

    await updateEvent(calendarId, eventId, {
      summary: `✅ Confirmada — ${clientName || ''}`.trim(),
      colorId: '10', // verde en Google Calendar
      ...(newDescription ? { description: newDescription } : {}),
    });
  }

  // Guardamos la reserva confirmada en la Sheet para que "Mis reservas" pueda encontrarla
  const service = services.find((s) => s.id === serviceId);
  const employee = employees.find((e) => e.id === employeeId);
  const additionalServiceIds = (extraServiceIds || '').split(',').filter(Boolean);
  const additionalServices = additionalServiceIds.map((id) => services.find((s) => s.id === id)).filter(Boolean);
  const combinedServiceId = [serviceId, ...additionalServiceIds].filter(Boolean).join(',');
  const combinedServiceName = [service ? service.name : null, ...additionalServices.map((s) => s.name)].filter(Boolean).join(' + ');

  if (bookingId) {
    try {
      await appendBooking({
        bookingId,
        createdAt: new Date().toISOString(),
        status: 'confirmed',
        name: clientName || '',
        phone: clientPhone || '',
        email: clientEmail || '',
        serviceId: combinedServiceId,
        serviceName: combinedServiceName,
        employeeId: employeeId || '',
        employeeName: employee ? employee.name : '',
        calendarId: calendarId || '',
        eventId: eventId || '',
        date: date || '',
        time: time || '',
        durationMinutes: durationMinutes || '',
        price: price || '',
        amountPaid: realAmountPaid,
        paymentType: paymentType || '',
        paymentIntentId: session.payment_intent || '',
        lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
        reminderSent: '',
        birthdate: clientBirthdate || '',
        termsAcceptedAt: termsAcceptedAt || '',
      });

      // Si se pagó el 100% online (no queda nada por cobrar en el centro),
      // se cierra sola y se acumulan los puntos de fidelidad al momento —
      // así la clienta no depende de que pase la fecha de la cita ni de que
      // alguien la cierre a mano desde el panel (eso solo hace falta cuando
      // queda un resto por cobrar en efectivo/tarjeta en el centro).
      if (paymentType === 'total') {
        const saved = await findBookingById(bookingId);
        if (saved) {
          await updateBookingRow(saved._sheetRow, saved, { finalAmount: realAmountPaid, remainderPaidHow: '' });
          await earnLoyalty({ booking: saved, portionAmount: realAmountPaid, paidHow: 'tarjeta' });
        }
      }

      // Si la clienta canjeó saldo de fidelidad al reservar, el pago ya se
      // cobró con ese descuento aplicado — ahora que la reserva está
      // confirmada de verdad, restamos el saldo gastado. Se vuelve a
      // comprobar el saldo real dentro de un bloqueo (por si dos pagos del
      // mismo saldo se confirmasen casi a la vez) en vez de fiarnos del
      // importe guardado en el pago — si por lo que sea ya no hay saldo
      // suficiente, no bloqueamos la reserva (el cobro ya se hizo), pero se
      // deja constancia en los logs para revisarlo a mano.
      const redeemRequested = round2(Number(redeemAmount) || 0);
      if (redeemRequested > 0) {
        try {
          await withLock(`loyalty:${normalizePhone(clientPhone)}`, async () => {
            const movements = await getLoyaltyMovementsForPhone(normalizePhone(clientPhone));
            const balance = computeLoyaltyBalance(movements);
            const toRedeem = round2(Math.min(redeemRequested, balance));
            if (toRedeem <= 0) {
              console.error(`Canje de fidelidad no aplicado para la reserva ${bookingId}: saldo ya agotado al confirmar el pago (se pidieron ${redeemRequested} €).`);
              return;
            }
            await appendLoyaltyMovement({
              date: new Date().toISOString().slice(0, 10),
              phoneNormalized: normalizePhone(clientPhone),
              emailNormalized: normalizeEmail(clientEmail || ''),
              name: clientName || '',
              type: 'redeem',
              bookingId,
              serviceName: combinedServiceName,
              category: '',
              baseAmount: '',
              paidHow: '',
              rateApplied: '',
              amount: toRedeem,
            });
            if (toRedeem < redeemRequested) {
              console.error(`Canje parcial para la reserva ${bookingId}: se pidieron ${redeemRequested} € pero solo había ${toRedeem} € de saldo disponible al confirmar el pago.`);
            }
          });
        } catch (redeemErr) {
          console.error('No se pudo registrar el canje de saldo de fidelidad:', redeemErr);
        }
      }
    } catch (sheetErr) {
      // No bloqueamos la confirmación de la cita si falla el registro en la Sheet
      console.error('No se pudo guardar la reserva en la Sheet:', sheetErr);
    }
  }

  await sendBookingConfirmationEmail({
    clientEmail, clientName, clientPhone,
    serviceName: combinedServiceName, primaryServiceId: serviceId, date, time,
    employeeName: employee ? employee.name : '',
    amountPaid: realAmountPaid, price, lang, durationMinutes,
    bookingIds: bookingId ? [bookingId] : [],
  });

  await notifySalonNewBooking({
    clientName, clientPhone, clientEmail,
    serviceName: combinedServiceName, date, time,
    employeeName: employee ? employee.name : '',
    amountPaid: realAmountPaid, price,
  });
}

function addMonthsISO(months) {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  return d.toISOString().slice(0, 10);
}

async function handleBonoSessionPayment(session) {
  const {
    bonoItems, singleItems, calendarId, eventId, employeeId, date, time,
    clientName, clientPhone, clientEmail, clientBirthdate,
    totalPrice, amount, paymentType, lang, termsAcceptedAt,
  } = session.metadata || {};

  // Stripe puede reenviar el mismo evento más de una vez. Aquí no hay un
  // bookingId estable en el metadata (se genera uno nuevo por cada sesión
  // creada más abajo), así que comprobamos por el payment_intent, que es
  // único por cada pago realmente cobrado.
  if (session.payment_intent) {
    // Las compras "para agendar después" no crean reservas, solo bonos —
    // por eso se mira también en BonosSesiones.
    const [allBk, allBo] = await Promise.all([getAllBookings(), getAllSessionBonos()]);
    const already = allBk.some((b) => b.paymentIntentId === session.payment_intent)
      || allBo.some((bo) => bo.paymentIntentId === session.payment_intent);
    if (already) {
      console.log(`checkout.session.completed (bono) repetido para payment_intent ${session.payment_intent} — se omite.`);
      return;
    }
  }

  // Combinación libre en la misma cita: uno o varios bonos (cada uno con su
  // propio bonoId/sesiones/precio) y, opcionalmente, tratamientos sueltos
  // añadidos junto a ellos (p.ej. bono pierna + masaje suelto).
  let bonoList = [];
  let singleList = [];
  try {
    bonoList = JSON.parse(bonoItems || '[]');
  } catch (e) {
    console.error('No se pudo leer bonoItems del metadata:', e);
  }
  try {
    singleList = JSON.parse(singleItems || '[]');
  } catch (e) {
    console.error('No se pudo leer singleItems del metadata:', e);
  }
  if (!bonoList.length) {
    // Este webhook solo se dispara para compras de tipo bono_session, que
    // bonoCheckout.js nunca crea sin al menos un bonoItem — si llegamos aquí
    // vacíos es que el metadata no se pudo leer (JSON corrupto/truncado), y
    // la clienta YA ha pagado. Avisamos a la salón por email para que no se
    // pierda el registro de un pago real sin cita/bono asociados.
    try {
      await sendEmail({
        to: SALON_EMAIL,
        subject: '⚠️ Pago de bono recibido sin poder registrarlo — revisar manualmente',
        html: `<p>Se ha recibido un pago (sesión de Stripe: ${session.id}) de tipo bono_session pero no se pudo leer el detalle de los tratamientos del metadata. Revisa el pago en el panel de Stripe y registra la reserva a mano.</p>
               <p>Cliente: ${clientName || 'desconocido'} · Teléfono: ${clientPhone || '-'} · Email: ${clientEmail || '-'}</p>`,
      });
    } catch (e) {
      console.error('No se pudo enviar el email de alerta de bono sin registrar:', e);
    }
    return;
  }

  const discountCents = (session.total_details && session.total_details.amount_discount) || 0;
  const realAmountPaid = typeof session.amount_total === 'number'
    ? Math.round(session.amount_total) / 100
    : Number(amount) || 0;
  const couponNote = discountCents > 0 ? ` (cupón aplicado: -${(discountCents / 100).toFixed(2)} €)` : '';

  const allRaw = [
    ...bonoList.map((it) => ({ ...it, isBono: true })),
    ...singleList.map((it) => ({ ...it, isBono: false })),
  ];
  const combinedTotal = Number(totalPrice) || allRaw.reduce((sum, it) => sum + Number(it.price || 0), 0);
  const employee = employees.find((e) => e.id === employeeId);

  // Repartimos el pago online proporcionalmente al precio de cada tratamiento
  // (bono o suelto); el último se lleva el resto de céntimos para que la
  // suma cuadre exacta.
  let assigned = 0;
  const itemsWithShare = allRaw.map((it, i) => {
    const itemService = services.find((s) => s.id === it.serviceId);
    let share;
    if (i === allRaw.length - 1) {
      share = round2(realAmountPaid - assigned);
    } else {
      share = round2(realAmountPaid * (Number(it.price) / combinedTotal || 0));
      assigned = round2(assigned + share);
    }
    return { ...it, service: itemService, amountPaidOnline: Math.max(0, share) };
  });

  const allNames = itemsWithShare.filter((it) => !it.later).map((it) => (it.service ? it.service.name : it.serviceId)).join(' + ');

  if (calendarId && eventId) {
    const current = await getEvent(calendarId, eventId).catch(() => null);
    const newDescription = current
      ? (current.description || '').replace(
          '⏳ PENDIENTE DE PAGO — se confirma automáticamente al completar el pago.',
          `✅ PAGADO — ${realAmountPaid.toFixed(2)} € (${paymentType}) recibido correctamente por Stripe.${couponNote}`
        )
      : undefined;
    await updateEvent(calendarId, eventId, {
      summary: `✅ Confirmada — ${allNames} — ${clientName || ''}`.trim(),
      colorId: '10',
      ...(newDescription ? { description: newDescription } : {}),
    });
  }

  // Si la compra entera se pagó al 100% online (bono(s) + sueltos, sin
  // nada pendiente de cobrar en el centro), cada reserva creada se cierra
  // sola y acumula sus puntos al momento — igual que para una reserva
  // suelta pagada al completo. Si queda un resto por cobrar en persona
  // (seña), los puntos de ese bono se acumulan más tarde al cerrar la
  // sesión 1 desde el panel, para no contar el mismo dinero dos veces.
  async function autoCloseAndEarn(bookingId, amountPaid) {
    if (paymentType !== 'total') return;
    try {
      const saved = await findBookingById(bookingId);
      if (saved) {
        await updateBookingRow(saved._sheetRow, saved, { finalAmount: amountPaid, remainderPaidHow: '' });
        await earnLoyalty({ booking: saved, portionAmount: amountPaid, paidHow: 'tarjeta' });
      }
    } catch (earnErr) {
      console.error('No se pudo cerrar automáticamente ni acumular puntos:', earnErr);
    }
  }

  const createdBookingIds = [];
  for (const it of itemsWithShare) {
    if (it.isBono) {
      const totalSessions = Number(it.sessions) || 1;
      const bonoPrice = Number(it.price) || 0;
      const remainingAmount = Math.max(0, round2(bonoPrice - it.amountPaidOnline));
      // "later": comprado para agendar después — ninguna sesión usada todavía,
      // sin reserva ni cita. La 1ª sesión que se agende (desde Mis reservas
      // o el panel) heredará el pago online (ver lib/bonoFirstSession.js).
      const isLater = !!it.later;

      // 1) Registramos el bono en su propia pestaña, con la 1ª sesión ya usada
      // (o ninguna, si es para agendar después)
      try {
        await appendSessionBono({
          bonoId: it.bonoId,
          createdAt: new Date().toISOString(),
          clientName: clientName || '',
          clientPhone: clientPhone || '',
          clientEmail: clientEmail || '',
          serviceId: it.serviceId || '',
          serviceName: it.service ? it.service.name : '',
          employeeId: isLater ? '' : (employeeId || ''),
          totalSessions,
          sessionsUsed: isLater ? 0 : 1,
          sessionsRemaining: isLater ? totalSessions : totalSessions - 1,
          totalPrice: bonoPrice,
          amountPaidOnline: it.amountPaidOnline,
          paymentType: paymentType || '',
          remainingAmount,
          remainingPaidHow: '', // se rellena desde el panel interno al cobrar el resto en el centro
          status: 'active',
          expiryDate: addMonthsISO(BONO_VALIDITY_MONTHS),
          paymentIntentId: session.payment_intent || '',
          lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
        });
      } catch (sheetErr) {
        console.error('No se pudo guardar el bono en la Sheet:', sheetErr);
      }
      if (isLater) continue;

      // 2) Registramos la 1ª sesión como una reserva normal, enlazada al bono
      // — comparte la misma cita/hueco de calendario que el resto de
      // tratamientos combinados en esta compra.
      try {
        const sessionBookingId = crypto.randomUUID();
        await appendBooking({
          bookingId: sessionBookingId,
          createdAt: new Date().toISOString(),
          status: 'confirmed',
          name: clientName || '',
          phone: clientPhone || '',
          email: clientEmail || '',
          serviceId: it.serviceId || '',
          serviceName: it.service ? `${it.service.name} (1/${totalSessions})` : '',
          employeeId: employeeId || '',
          employeeName: employee ? employee.name : '',
          calendarId: calendarId || '',
          eventId: eventId || '',
          date: date || '',
          time: time || '',
          durationMinutes: it.service ? it.service.durationMinutes : '',
          price: bonoPrice,
          amountPaid: it.amountPaidOnline,
          paymentType: paymentType || '',
          paymentIntentId: session.payment_intent || '',
          lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
          reminderSent: '',
          birthdate: clientBirthdate || '',
          bonoId: it.bonoId || '',
          sessionNumber: 1,
          termsAcceptedAt: termsAcceptedAt || '',
        });
        await autoCloseAndEarn(sessionBookingId, it.amountPaidOnline);
        createdBookingIds.push(sessionBookingId);
      } catch (sheetErr) {
        console.error('No se pudo guardar la sesión del bono en la Sheet:', sheetErr);
      }
    } else {
      // Tratamiento suelto añadido junto a uno o más bonos — reserva normal,
      // sin bonoId, compartiendo la misma cita/hueco de calendario.
      try {
        const looseBookingId = crypto.randomUUID();
        await appendBooking({
          bookingId: looseBookingId,
          createdAt: new Date().toISOString(),
          status: 'confirmed',
          name: clientName || '',
          phone: clientPhone || '',
          email: clientEmail || '',
          serviceId: it.serviceId || '',
          serviceName: it.service ? it.service.name : '',
          employeeId: employeeId || '',
          employeeName: employee ? employee.name : '',
          calendarId: calendarId || '',
          eventId: eventId || '',
          date: date || '',
          time: time || '',
          durationMinutes: it.service ? it.service.durationMinutes : '',
          price: Number(it.price) || 0,
          amountPaid: it.amountPaidOnline,
          paymentType: paymentType || '',
          paymentIntentId: session.payment_intent || '',
          lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
          reminderSent: '',
          birthdate: clientBirthdate || '',
          termsAcceptedAt: termsAcceptedAt || '',
        });
        await autoCloseAndEarn(looseBookingId, it.amountPaidOnline);
        createdBookingIds.push(looseBookingId);
      } catch (sheetErr) {
        console.error('No se pudo guardar el tratamiento suelto en la Sheet:', sheetErr);
      }
    }
  }

  const itemLang = lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es';
  const nameFor = (it) => (it.service
    ? (itemLang === 'en' ? (it.service.nameEn || it.service.name) : itemLang === 'it' ? (it.service.nameIt || it.service.name) : it.service.name)
    : it.serviceId);
  const scheduledItems = itemsWithShare.filter((it) => !it.later);
  const laterItems = itemsWithShare.filter((it) => it.later);
  const noAppointment = scheduledItems.length === 0;
  const sessionsWord = (n) => (itemLang === 'en' ? `${n} session${n === 1 ? '' : 's'}` : itemLang === 'it' ? `${n} sedut${n === 1 ? 'a' : 'e'}` : `${n} ${n === 1 ? 'sesión' : 'sesiones'}`);
  const combinedServiceName = (noAppointment ? itemsWithShare : scheduledItems)
    .map((it) => {
      const name = nameFor(it);
      if (noAppointment) return `${name} — ${sessionsWord(Number(it.sessions) || 1)}`;
      return it.isBono ? `${name} — ${sessionsWord(Number(it.sessions) || 1)} (1/${it.sessions})` : name;
    })
    .join(' + ');
  const combinedDuration = Number(session.metadata && session.metadata.durationMinutes)
    || scheduledItems.reduce((sum, it) => sum + (it.service ? Number(it.service.durationMinutes) || 0 : 0), 0);
  // Lo que queda pagado y por agendar: el resto de cada bono de la cita de
  // hoy + todo lo comprado para después.
  const pendingSessions = [
    ...scheduledItems.filter((it) => it.isBono && Number(it.sessions) > 1).map((it) => ({ name: nameFor(it), sessions: Number(it.sessions) - 1 })),
    ...laterItems.map((it) => ({ name: nameFor(it), sessions: Number(it.sessions) || 1 })),
  ];

  await sendBookingConfirmationEmail({
    clientEmail, clientName, clientPhone,
    pendingSessions, noAppointment,
    serviceName: combinedServiceName,
    primaryServiceId: itemsWithShare[0] ? itemsWithShare[0].serviceId : '',
    date, time,
    employeeName: employee ? employee.name : '',
    amountPaid: realAmountPaid, price: combinedTotal, lang, durationMinutes: combinedDuration,
    bookingIds: createdBookingIds,
  });

  await notifySalonNewBooking({
    clientName, clientPhone, clientEmail,
    serviceName: noAppointment ? combinedServiceName : itemsWithShare.map((it) => (it.service ? it.service.name : it.serviceId)).join(' + '),
    date: noAppointment ? '' : date, time,
    employeeName: employee ? employee.name : '',
    amountPaid: realAmountPaid, price: combinedTotal,
    laterNote: !noAppointment && laterItems.length
      ? `Comprado para agendar después: ${laterItems.map((it) => `${it.service ? it.service.name : it.serviceId} (${it.sessions} ses.)`).join(', ')}`
      : '',
  });
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function handleCustomQuotePayment(session) {
  const { quoteId, clientName, clientPhone, clientEmail, description, category, amount, lang } = session.metadata || {};
  const realAmountPaid = typeof session.amount_total === 'number'
    ? Math.round(session.amount_total) / 100
    : Number(amount) || 0;

  const quotes = await getAllCustomQuotes();
  const quote = quotes.find((q) => q.quoteId === quoteId);

  // Stripe puede reenviar el mismo evento más de una vez — si este
  // presupuesto ya se marcó como pagado, no volvemos a sumar puntos ni a
  // reenviar el email.
  if (quote && quote.status === 'paid') {
    console.log(`checkout.session.completed (presupuesto) repetido para quoteId ${quoteId} — se omite.`);
    return;
  }

  try {
    if (quote) {
      await updateQuoteRow(quote._sheetRow, {
        status: 'paid',
        paidDate: new Date().toISOString().slice(0, 10),
        paymentIntentId: session.payment_intent || '',
      });
    }
  } catch (sheetErr) {
    console.error('No se pudo marcar el presupuesto como pagado:', sheetErr);
  }

  // Siempre se considera pagado online (tarjeta o Klarna, ambos liquidan igual)
  try {
    const rate = earnRateFor(category, 'tarjeta');
    const earned = round2(realAmountPaid * rate);
    if (earned > 0) {
      await appendLoyaltyMovement({
        date: new Date().toISOString().slice(0, 10),
        phoneNormalized: normalizePhone(clientPhone),
        emailNormalized: normalizeEmail(clientEmail),
        name: clientName || '',
        type: 'earn',
        bookingId: quoteId || '',
        serviceName: description || '',
        category,
        baseAmount: realAmountPaid,
        paidHow: 'tarjeta',
        rateApplied: rate,
        amount: earned,
      });
    }
  } catch (loyaltyErr) {
    console.error('No se pudo acumular saldo del presupuesto:', loyaltyErr);
  }

  if (clientEmail) {
    try {
      const quoteEmailHtml = lang === 'en'
        ? `<div style="font-family:Arial,sans-serif;color:#2a2520;max-width:480px;margin:0 auto;"><h2 style="font-size:18px;">Payment received</h2><p><b>${escapeHtml(description)}</b></p><p>Amount paid: ${realAmountPaid.toFixed(2)} €</p><p>Thank you!<br>Osana</p></div>`
        : lang === 'it'
          ? `<div style="font-family:Arial,sans-serif;color:#2a2520;max-width:480px;margin:0 auto;"><h2 style="font-size:18px;">Pagamento ricevuto</h2><p><b>${escapeHtml(description)}</b></p><p>Importo pagato: ${realAmountPaid.toFixed(2)} €</p><p>Grazie!<br>Osana</p></div>`
          : `<div style="font-family:Arial,sans-serif;color:#2a2520;max-width:480px;margin:0 auto;"><h2 style="font-size:18px;">Pago recibido</h2><p><b>${escapeHtml(description)}</b></p><p>Importe pagado: ${realAmountPaid.toFixed(2)} €</p><p>¡Gracias!<br>Osana</p></div>`;
      await sendEmail({
        to: clientEmail,
        subject: lang === 'en' ? 'Payment confirmation — Osana' : lang === 'it' ? 'Conferma di pagamento — Osana' : 'Confirmación de pago — Osana',
        html: quoteEmailHtml,
      });
    } catch (emailErr) {
      console.error('No se pudo enviar la confirmación del presupuesto:', emailErr);
    }
  }
}

function buildGiftEmailHtml({ lang }) {
  const strings = lang === 'en'
    ? {
        title: 'Your gift voucher is ready 🎁',
        body: "Thank you for your purchase! Your Osana gift voucher is attached to this email as an image, ready to print or forward to whoever you're gifting it to.",
        sign: 'See you soon,<br>Osana',
      }
    : lang === 'it'
    ? {
        title: 'Il tuo buono regalo è pronto 🎁',
        body: "Grazie per il tuo acquisto! Il tuo buono regalo Osana è allegato a questa email come immagine, pronto da stampare o inoltrare a chi vuoi regalarlo.",
        sign: 'A presto,<br>Osana',
      }
    : {
        title: 'Tu bono regalo ya está listo 🎁',
        body: '¡Gracias por tu compra! Tu bono regalo de Osana va adjunto a este email en forma de imagen, lista para imprimir o reenviar a quien se lo regales.',
        sign: 'Te esperamos,<br>Osana',
      };
  return `
  <div style="max-width:480px;margin:0 auto;font-family:Arial,sans-serif;color:#2a2520;">
    <h2 style="font-size:20px;">${strings.title}</h2>
    <p style="font-size:14px;line-height:1.7;">${strings.body}</p>
    <p style="font-size:14px;line-height:1.7;">${strings.sign}</p>
  </div>`;
}

async function handleGiftPayment(session) {
  const { giftId, giftType, serviceId, sessions, amount, fromName, toName, message, buyerEmail, buyerPhone, lang } = session.metadata || {};

  // Stripe puede reenviar el mismo evento más de una vez — sin este chequeo,
  // un reenvío generaría un SEGUNDO bono regalo válido (con otro código)
  // para el mismo pago.
  if (giftId) {
    const already = (await getAllGifts()).some((g) => g.bonoId === giftId);
    if (already) {
      console.log(`checkout.session.completed (bono regalo) repetido para giftId ${giftId} — se omite.`);
      return;
    }
  }

  const isEn = lang === 'en';
  const isIt = lang === 'it';
  const service = (giftType === 'service' || giftType === 'bono') ? services.find((s) => s.id === serviceId) : null;
  const serviceNameLocalized = (isEn ? (service && service.nameEn) : isIt ? (service && service.nameIt) : service && service.name) || (service && service.name) || '';
  const sessionsWord = (n) => (isEn ? `${n} sessions` : isIt ? `${n} sedute` : `${n} sesiones`);
  const itemLabel = giftType === 'bono'
    ? `${serviceNameLocalized} · ${sessionsWord(sessions)}`
    : giftType === 'service'
      ? serviceNameLocalized
      : (isEn ? `€${amount} to spend on any treatment` : isIt ? `${amount} € da spendere su qualsiasi trattamento` : `${amount} € para gastar en cualquier tratamiento`);

  const code = randomVoucherCode();
  const purchaseDate = new Date();
  const expiryDate = new Date(purchaseDate);
  expiryDate.setMonth(expiryDate.getMonth() + GIFT_VALIDITY_MONTHS);
  const expiryLabel = expiryDate.toLocaleDateString(isEn ? 'en-GB' : isIt ? 'it-IT' : 'es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' });

  try {
    await appendGift({
      bonoId: giftId || '',
      code,
      createdAt: purchaseDate.toISOString(),
      status: 'purchased',
      buyerName: fromName || '',
      buyerEmail: buyerEmail || '',
      buyerPhone: buyerPhone || '',
      recipientName: toName || '',
      giftType: giftType || '',
      serviceId: serviceId || '',
      serviceName: service ? service.name : '',
      amount: amount || '',
      message: message || '',
      expiryDate: expiryDate.toISOString().slice(0, 10),
      paymentIntentId: session.payment_intent || '',
      lang: isEn ? 'en' : isIt ? 'it' : 'es',
      sessions: giftType === 'bono' ? (sessions || '') : '',
    });
  } catch (sheetErr) {
    console.error('No se pudo guardar el bono regalo en la Sheet:', sheetErr);
  }

  if (buyerEmail) {
    try {
      const cardBuffer = await generateGiftCardBuffer({ fromName, toName, itemLabel, message, expiryLabel, code, lang });
      const html = buildGiftEmailHtml({ lang });
      await sendEmail({
        to: buyerEmail,
        subject: isEn ? 'Your Osana gift voucher' : isIt ? 'Il tuo buono regalo Osana' : 'Tu bono regalo de Osana',
        html,
        attachments: [{ filename: 'bono-regalo-osana.png', content: cardBuffer.toString('base64') }],
      });
    } catch (emailErr) {
      console.error('No se pudo enviar el email del bono regalo:', emailErr);
    }
  }

  // Aviso interno para que el centro sepa que se ha vendido un bono y pueda controlarlo
  try {
    await sendEmail({
      to: SALON_EMAIL,
      subject: `Nuevo bono regalo vendido — ${code}`,
      html: `<p>Se ha comprado un bono regalo.</p><p>De: ${escapeHtml(fromName)}<br>Para: ${escapeHtml(toName)}<br>Regalo: ${escapeHtml(itemLabel)}<br>Código: <strong>${code}</strong><br>Válido hasta: ${expiryLabel}<br>Comprador: ${escapeHtml(buyerEmail)}${buyerPhone ? ' · ' + escapeHtml(buyerPhone) : ''}</p>`,
    });
  } catch (notifyErr) {
    console.error('No se pudo enviar el aviso interno del bono:', notifyErr);
  }
}

// Confirmar un tratamiento añadido a una cita ya existente (ver
// routes/addTreatment.js) — el hueco de calendario ya se extendió al crear
// la sesión de Stripe; aquí solo queda dejarlo bien reflejado en la Sheet,
// actualizar el resumen del evento y avisar por email.
async function handleAddonTreatmentPayment(session) {
  const { bookingId, calendarId, eventId, serviceId, addedDuration, addedPrice, amount, paymentType, lang } = session.metadata || {};
  const realAmountPaid = typeof session.amount_total === 'number'
    ? round2(session.amount_total / 100)
    : Number(amount) || 0;

  const booking = await findBookingById(bookingId);
  if (!booking) {
    console.error('No se encontró la reserva original al confirmar un tratamiento añadido:', bookingId);
    return;
  }

  // Stripe puede reenviar el mismo evento más de una vez — sin este
  // chequeo, un reenvío sumaría el precio/duración del añadido DOS veces
  // sobre la misma reserva. No hay un id propio de este "extra" en la
  // Sheet, así que usamos el payment_intent (único por cobro real) como
  // marca dentro de las notas internas de la cita.
  const addonMarker = session.payment_intent ? `[addon:${session.payment_intent}]` : '';
  if (addonMarker && (booking.notes || '').includes(addonMarker)) {
    console.log(`checkout.session.completed (tratamiento añadido) repetido para payment_intent ${session.payment_intent} — se omite.`);
    return;
  }

  const service = services.find((s) => s.id === serviceId);
  const addedName = service ? service.name : serviceId;
  const combinedServiceName = `${booking.serviceName} + ${addedName}`;
  const combinedServiceId = [booking.serviceId, serviceId].filter(Boolean).join(',');
  const newDuration = (Number(booking.durationMinutes) || 0) + (Number(addedDuration) || 0);
  const newPrice = round2((Number(booking.price) || 0) + (Number(addedPrice) || 0));
  const newAmountPaid = round2((Number(booking.amountPaid) || 0) + realAmountPaid);

  const current = await getEvent(calendarId, eventId).catch(() => null);
  const newDescription = current
    ? `${current.description || ''}\n\n✅ Tratamiento añadido: ${addedName} — ${realAmountPaid.toFixed(2)} € (${paymentType}) recibido correctamente por Stripe.`
    : undefined;
  await updateEvent(calendarId, eventId, {
    summary: `✅ Confirmada — ${combinedServiceName} — ${booking.name || ''}`.trim(),
    ...(newDescription ? { description: newDescription } : {}),
  });

  await updateBookingRow(booking._sheetRow, booking, {
    serviceName: combinedServiceName,
    serviceId: combinedServiceId,
    durationMinutes: newDuration,
    price: newPrice,
    amountPaid: newAmountPaid,
    // Si /my-bookings/add-treatment tuvo que crear un evento nuevo (el
    // original ya no era usable), hay que guardar ESE id, o la reserva se
    // quedaría apuntando a un evento que ya no representa la cita real.
    eventId,
    ...(addonMarker ? { notes: booking.notes ? `${booking.notes}\n${addonMarker}` : addonMarker } : {}),
  });

  const isEn = lang === 'en';
  const isIt = lang === 'it';
  if (booking.email) {
    try {
      const addonHtml = isEn
        ? `<p>Hi ${escapeHtml(booking.name || '')},</p><p>We've added <strong>${escapeHtml(addedName)}</strong> to your appointment on ${booking.date} at ${booking.time}.</p><p>Paid now: <strong>${realAmountPaid.toFixed(2)} €</strong></p><p>See you soon!<br>Osana</p>`
        : isIt
          ? `<p>Ciao ${escapeHtml(booking.name || '')},</p><p>Abbiamo aggiunto <strong>${escapeHtml(addedName)}</strong> al tuo appuntamento del ${booking.date} alle ${booking.time}.</p><p>Pagato ora: <strong>${realAmountPaid.toFixed(2)} €</strong></p><p>A presto!<br>Osana</p>`
          : `<p>Hola ${escapeHtml(booking.name || '')},</p><p>Hemos añadido <strong>${escapeHtml(addedName)}</strong> a tu cita del ${booking.date} a las ${booking.time}.</p><p>Pagado ahora: <strong>${realAmountPaid.toFixed(2)} €</strong></p><p>¡Te esperamos!<br>Osana</p>`;
      await sendEmail({
        to: booking.email,
        subject: isEn ? 'Treatment added to your booking — Osana' : isIt ? 'Trattamento aggiunto alla tua prenotazione — Osana' : 'Tratamiento añadido a tu reserva — Osana',
        html: addonHtml,
      });
    } catch (emailErr) {
      console.error('No se pudo enviar el email de tratamiento añadido:', emailErr);
    }
  }

  try {
    await sendEmail({
      to: SALON_EMAIL,
      subject: `➕ Tratamiento añadido: ${addedName} — ${booking.date} ${booking.time}`,
      html: `<p><strong>${escapeHtml(addedName)}</strong> añadido a la cita de ${escapeHtml(booking.name || '')} (${booking.date} a las ${booking.time}).</p><p>Pagado ahora: <strong>${realAmountPaid.toFixed(2)} €</strong> (${paymentType})</p>`,
    });
  } catch (notifyErr) {
    console.error('No se pudo mandar el aviso de tratamiento añadido al salón:', notifyErr);
  }
}

// OJO: esta ruta necesita el body en crudo (raw), no en JSON.
// Se monta con express.raw() en server.js antes del parser JSON global.
router.post('/webhook/stripe', async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.body, req.headers['stripe-signature']);
  } catch (err) {
    console.error('Firma de webhook inválida:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const sessionType = (session.metadata || {}).type;
      // Cada handler ya comprueba si este pago se procesó antes (por
      // bookingId/quoteId/giftId/payment_intent), pero esa comprobación por
      // sí sola es "leer y luego decidir" — si Stripe entregara el mismo
      // evento dos veces de verdad en paralelo (no solo un reintento
      // secuencial), las dos podrían leer "aún no procesado" antes de que
      // ninguna escribiera. El bloqueo por payment_intent lo hace atómico.
      const lockKey = `stripe-pi:${session.payment_intent || session.id}`;
      await withLock(lockKey, async () => {
        if (sessionType === 'gift') {
          await handleGiftPayment(session);
        } else if (sessionType === 'bono_session') {
          await handleBonoSessionPayment(session);
        } else if (sessionType === 'custom_quote') {
          await handleCustomQuotePayment(session);
        } else if (sessionType === 'addon_treatment') {
          await handleAddonTreatmentPayment(session);
        } else {
          await handleBookingPayment(session);
        }
      });
    }

    if (event.type === 'checkout.session.expired') {
      const session = event.data.object;
      const { calendarId, eventId, type: sessionType, originalEndISO, revertOnExpiry } = session.metadata || {};
      if (calendarId && eventId) {
        if (sessionType === 'addon_treatment' && originalEndISO && revertOnExpiry !== 'delete') {
          // No se pagó a tiempo: revertimos solo la ampliación del hueco,
          // la cita original (ya confirmada antes) se queda tal cual.
          await updateEvent(calendarId, eventId, { end: { dateTime: originalEndISO } }).catch(() => {});
        } else {
          // No se pagó a tiempo: liberamos el hueco bloqueado. También
          // aplica si el "evento original" de un addon_treatment tuvo que
          // crearse de cero (revertOnExpiry='delete') — no había nada real
          // que encoger de vuelta, hay que borrarlo entero.
          await deleteEvent(calendarId, eventId);
        }
      }
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Error procesando webhook:', err);
    // Devolvemos 200 igualmente para que Stripe no reintente indefinidamente
    // errores que no se van a resolver solos; queda registrado en los logs.
    res.status(200).json({ received: true, warning: err.message });
  }
});

module.exports = router;
// checkout.js reutiliza esta función directamente para confirmar al
// instante las reservas totalmente gratuitas (importe 0), sin pasar por
// Stripe — ver checkout.js para el porqué.
module.exports.handleBookingPayment = handleBookingPayment;
// panel.js reutiliza esta función para mandar el email de confirmación al
// dar de alta a mano una "Cita nueva" real (p.ej. reservada por teléfono) —
// esa vía no pasa por Stripe/webhook, así que sin esto la clienta no recibía
// nunca ninguna confirmación por email.
module.exports.sendBookingConfirmationEmail = sendBookingConfirmationEmail;
// Exportada también para poder probarla sin pasar por Stripe.
module.exports.handleBonoSessionPayment = handleBonoSessionPayment;
