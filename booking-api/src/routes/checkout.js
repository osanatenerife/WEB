const express = require('express');
const services = require('../config/services');
const employees = require('../config/employees');
const { getAvailableSlots } = require('../lib/availability');
const { localToISO, addMinutes } = require('../lib/timezone');
const { parseExtraIds, resolveExtras, resolveExtraServices, totalDuration, totalPrice } = require('../lib/pricing');
const hours = require('../config/hours');
const { createBookingEvent, deleteEvent } = require('../lib/googleCalendar');
const { createCheckoutSession } = require('../lib/stripeClient');
const { resolveOrigin } = require('../lib/origin');
const { resolvePurchaseTier } = require('../lib/bonoTiers');
const { resolveDiscount } = require('../lib/discounts');
const { handleBookingPayment } = require('./webhook');
const { withLock } = require('../lib/asyncLock');
const crypto = require('crypto');
const { getLoyaltyMovementsForPhone, getAllBookings, getAllSessionBonos } = require('../lib/sheets');
const { computeLoyaltyBalance, minRedeemAmount, blocksLoyaltyRedeem, isDecemberGracePeriod } = require('../config/loyalty');
const { normalizePhone } = require('../lib/clientId');

const router = express.Router();

// Endpoint público para que el paso de reserva compruebe un código de
// descuento (y muestre cuánto se ahorra) antes de llegar al pago — el
// checkout vuelve a revalidarlo igualmente, este endpoint es solo para
// que la clienta vea el importe al momento. Sirve tanto para sesiones
// sueltas (serviceIds) como para bonos (mode:'bono' + bonoSelections,
// porque el precio a descontar es el del PAQUETE, no el de una sesión).
router.post('/discount-check', async (req, res) => {
  const { code, serviceIds, mode, bonoSelections } = req.body || {};
  const checkMode = mode === 'bono' ? 'bono' : 'loose';
  try {
    let priceableItems;
    if (checkMode === 'bono') {
      const sels = Array.isArray(bonoSelections) ? bonoSelections.filter(Boolean) : [];
      if (!code || !sels.length) {
        return res.status(400).json({ error: 'Indica el código y el bono elegido.' });
      }
      priceableItems = sels.map((sel) => {
        const bono = resolvePurchaseTier(sel.serviceId, sel.sessions);
        return bono ? { id: sel.serviceId, price: bono.price } : null;
      }).filter(Boolean);
      if (!priceableItems.length) return res.status(404).json({ error: 'Bono no encontrado.' });
    } else {
      const ids = Array.isArray(serviceIds) ? serviceIds.filter(Boolean) : [];
      if (!code || !ids.length) {
        return res.status(400).json({ error: 'Indica el código y los tratamientos seleccionados.' });
      }
      priceableItems = ids.map((id) => services.find((s) => s.id === id)).filter(Boolean);
    }
    const discount = await resolveDiscount(code, priceableItems, checkMode);
    if (!discount) {
      return res.status(404).json({ error: 'Ese código no es válido, ha caducado o no aplica a lo elegido.' });
    }
    res.json({ valid: true, amountOff: discount.amount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'No se pudo comprobar el código.' });
  }
});

function computeAmount(service, price, paymentChoice) {
  const { paymentPolicy, depositPercent } = service;
  if (paymentPolicy === 'full_required') return { amount: price, type: 'total' };
  if (paymentPolicy === 'deposit_required') return { amount: round2((price * depositPercent) / 100), type: 'pagar reserva' };
  // deposit_or_full: el cliente elige
  if (paymentChoice === 'full') return { amount: price, type: 'total' };
  return { amount: round2((price * (depositPercent || 30)) / 100), type: 'pagar reserva' };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

router.post('/checkout', async (req, res) => {
  const { serviceId, employeeId, date, time, clientName, clientPhone, clientEmail, clientBirthdate, paymentChoice, extraIds, extraServiceIds, discountCode, redeemAmount, termsAccepted, lang } = req.body || {};
  const reservaPath = lang === 'en' ? '/en/reserva.html' : lang === 'it' ? '/it/reserva.html' : '/reserva.html';

  if (!serviceId || !employeeId || !date || !time || !clientName || !clientPhone || !clientEmail) {
    return res.status(400).json({ error: 'Faltan datos obligatorios de la reserva.' });
  }
  if (!termsAccepted) {
    return res.status(400).json({ error: 'Tienes que aceptar las condiciones de reserva para continuar.' });
  }
  const redeemRequested = round2(Number(redeemAmount) || 0);
  if (redeemRequested > 0 && discountCode) {
    return res.status(400).json({ error: 'No puedes canjear saldo de fidelidad y usar un código de descuento a la vez — elige solo uno.' });
  }
  const minRedeem = minRedeemAmount();
  if (redeemRequested > 0 && redeemRequested < minRedeem) {
    return res.status(400).json({ error: `El canje mínimo de saldo es de ${minRedeem} €.` });
  }

  const service = services.find((s) => s.id === serviceId);
  const employee = employees.find((e) => e.id === employeeId);
  if (!service) return res.status(404).json({ error: 'Servicio no encontrado' });
  if (!employee) return res.status(404).json({ error: 'Empleada no encontrada' });
  // Algunas promociones se suben con antelación pero no se activan hasta
  // una fecha concreta, o se desactivan al terminar la campaña sin
  // borrarlas (ver isActiveNow en routes/services.js) — no aparecen en el
  // listado, y tampoco se pueden reservar a mano fuera de esas fechas.
  const activeNow = new Date();
  if (service.activeFrom && new Date(localToISO(service.activeFrom, '00:00', hours.timezone)) > activeNow) {
    return res.status(404).json({ error: 'Esta promoción todavía no está activa.' });
  }
  if (service.activeUntil && new Date(localToISO(service.activeUntil, '00:00', hours.timezone)) <= activeNow) {
    return res.status(404).json({ error: 'Esta promoción ya no está disponible.' });
  }

  const selectedExtras = resolveExtras(parseExtraIds(extraIds));
  const additionalServices = resolveExtraServices(parseExtraIds(extraServiceIds));
  // El saldo de fidelidad no se puede canjear en promociones (ofertas
  // puntuales ya rebajadas) — solo en tratamientos/packs a precio normal.
  // Excepción: durante diciembre el saldo del año está a punto de caducar
  // (ver isDecemberGracePeriod), así que también se deja canjear en
  // promociones para que nadie se quede con saldo sin poder gastar.
  if (!isDecemberGracePeriod() && redeemRequested > 0 && [service, ...additionalServices].some((s) => s.category === 'Promociones')) {
    return res.status(400).json({ error: 'El canje de saldo de fidelidad no aplica a promociones.' });
  }
  // Tampoco en los tratamientos de Ana (masajes, drenaje linfático,
  // maderoterapia) — ver NO_REDEEM_ANNA_IDS.
  if (redeemRequested > 0 && [service, ...additionalServices].some((s) => blocksLoyaltyRedeem(s))) {
    return res.status(400).json({ error: 'El canje de saldo de fidelidad no aplica a este tratamiento.' });
  }

  // Algunas promociones limitan cuántas sesiones puede comprar la misma
  // clienta (p.ej. máximo 3 sesiones de láser en Black Friday, para que no
  // se compren muchas de golpe) — se cuenta contra sus reservas confirmadas
  // de cualquier servicio del mismo "promoLimitGroup".
  if (service.promoLimitGroup) {
    const phoneN = normalizePhone(clientPhone);
    const [all, allBonos] = await Promise.all([getAllBookings(), getAllSessionBonos()]);
    const inGroup = (id) => {
      const s = services.find((x) => x.id === id);
      return !!s && s.promoLimitGroup === service.promoLimitGroup;
    };
    // Cuenta las sesiones ya reservadas y también las pendientes de agendar
    // de bonos de esa misma promoción (compradas en varias sesiones a la vez).
    const alreadyBooked = all.filter((b) => b.status === 'confirmed' && normalizePhone(b.phone) === phoneN && inGroup(b.serviceId)).length
      + allBonos.filter((bo) => bo.status === 'active' && normalizePhone(bo.clientPhone) === phoneN && inGroup(bo.serviceId))
        .reduce((sum, bo) => sum + (Number(bo.sessionsRemaining) || 0), 0);
    if (alreadyBooked >= service.promoLimitCount) {
      return res.status(409).json({ error: `Ya has reservado el máximo de ${service.promoLimitCount} sesiones de esta promoción.` });
    }
  }
  const duration = totalDuration(service, selectedExtras, additionalServices);
  const priceBeforeDiscount = totalPrice(service, selectedExtras, additionalServices);
  const bookingId = crypto.randomUUID();

  let eventId = null;
  try {
    // El descuento se vuelve a comprobar en el servidor a partir del código,
    // nunca del importe que mande el navegador — evita que se manipule el precio.
    const discount = await resolveDiscount(discountCode, [service, ...additionalServices], 'loose');

    // El saldo de fidelidad a canjear también se revalida aquí contra el
    // saldo real (nunca el importe que mande el navegador) — y otra vez,
    // dentro de un bloqueo, en el momento en que el pago se confirma de
    // verdad (ver handleBookingPayment en webhook.js), por si dos pagos
    // del mismo saldo se completasen casi a la vez.
    let redeemApplied = 0;
    if (redeemRequested > 0) {
      const movements = await getLoyaltyMovementsForPhone(normalizePhone(clientPhone));
      const balance = computeLoyaltyBalance(movements);
      if (redeemRequested > balance) {
        return res.status(409).json({ error: `Saldo insuficiente: dispones de ${balance.toFixed(2)} €.` });
      }
      redeemApplied = Math.min(redeemRequested, priceBeforeDiscount);
    }

    const price = round2(priceBeforeDiscount - (discount ? discount.amount : 0) - redeemApplied);

    const startISO = localToISO(date, time.length === 5 ? time : time + ':00', hours.timezone);
    const endISO = addMinutes(startISO, duration);

    const { amount, type } = computeAmount(service, price, paymentChoice);

    // El evento de calendario es de uso interno del centro: siempre en español, independientemente del idioma del cliente
    const allNames = [service.name, ...additionalServices.map((s) => s.name)];
    const summaryTitle = allNames.join(' + ') + (selectedExtras.length ? ` + ${selectedExtras.length} extra(s)` : '');
    // Lo que ve el cliente en Stripe sí respeta su idioma
    const customerAllNamesEn = [service.nameEn || service.name, ...additionalServices.map((s) => s.nameEn || s.name)];
    const customerAllNamesIt = [service.nameIt || service.name, ...additionalServices.map((s) => s.nameIt || s.name)];
    const customerServiceName = lang === 'en' ? customerAllNamesEn.join(' + ') : lang === 'it' ? customerAllNamesIt.join(' + ') : allNames.join(' + ');

    // 1) Revalidar que el hueco sigue libre y 2) bloquearlo de inmediato con
    // un evento "pendiente de pago", todo dentro del mismo bloqueo en
    // memoria por profesional+día — así dos personas pidiendo el mismo
    // último hueco casi a la vez no pueden las dos pasar la comprobación
    // antes de que ninguna haya creado el evento todavía.
    eventId = await withLock(`slot:${employeeId}:${date}`, async () => {
      const freeSlots = await getAvailableSlots(date, employee.calendarId, duration, employee.weekly);
      if (!freeSlots.includes(time)) return null;

      const description = [
        `Cliente: ${clientName}`,
        `Teléfono: ${clientPhone}`,
        clientEmail ? `Email: ${clientEmail}` : null,
        `Servicio: ${service.name} (${service.category})`,
        additionalServices.length ? `Tratamientos añadidos: ${additionalServices.map((s) => s.name).join(', ')}` : null,
        selectedExtras.length ? `Extras: ${selectedExtras.map((e) => e.name).join(', ')}` : null,
        discount ? `Código de descuento: ${discount.code} (-${discount.amount.toFixed(2)} €)` : null,
        redeemApplied > 0 ? `Saldo de fidelidad canjeado: -${redeemApplied.toFixed(2)} €` : null,
        `Pago online: ${amount.toFixed(2)} € (${type})`,
        amount < price ? `Resto a pagar en centro: ${(price - amount).toFixed(2)} €` : null,
        '',
        '⏳ PENDIENTE DE PAGO — se confirma automáticamente al completar el pago.',
      ].filter(Boolean).join('\n');

      const event = await createBookingEvent(employee.calendarId, {
        summary: `⏳ Pendiente de pago — ${summaryTitle} — ${clientName}`,
        description,
        startISO,
        endISO,
        clientEmail,
        clientName,
      });
      return event.id;
    });
    if (!eventId) {
      return res.status(409).json({ error: 'Ese hueco ya no está disponible. Elige otra hora.' });
    }

    const origin = resolveOrigin(req);

    // Reservas totalmente gratuitas (precio 0 como la valoración de
    // micropigmentación, o un cupón que deje el importe a pagar en 0):
    // Stripe no pide tarjeta en estos casos y a veces no deja un rastro
    // fiable con el que el webhook pueda confirmar la reserva después —
    // así que la confirmamos aquí mismo, directamente, reutilizando la
    // misma lógica que usa el webhook para el resto de reservas (guarda en
    // la Sheet, marca el evento como confirmado y manda los emails).
    if (amount <= 0) {
      await handleBookingPayment({
        metadata: {
          bookingId, calendarId: employee.calendarId, eventId, serviceId, employeeId,
          extraServiceIds: additionalServices.map((s) => s.id).join(','),
          date, time, durationMinutes: String(duration),
          clientName, clientPhone, clientEmail: clientEmail || '', clientBirthdate: clientBirthdate || '',
          price: String(price), amount: String(amount), paymentType: type,
          redeemAmount: redeemApplied > 0 ? String(redeemApplied) : '',
          lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
          termsAcceptedAt: new Date().toISOString(),
        },
        amount_total: 0,
        total_details: null,
        payment_intent: null,
      });
      return res.json({ url: `${origin}${reservaPath}?estado=ok` });
    }

    // 3) Crear la sesión de pago de Stripe
    const session = await createCheckoutSession({
      amountEuros: amount,
      description: lang === 'en'
        ? `${customerServiceName} — Osana booking/payment`
        : lang === 'it'
          ? `${customerServiceName} — prenotazione/pagamento Osana`
          : `${summaryTitle} — reserva/pago Osana`,
      successUrl: `${origin}${reservaPath}?estado=ok`,
      cancelUrl: `${origin}${reservaPath}?estado=cancelado`,
      allowKlarna: type === 'total',
      metadata: {
        bookingId,
        calendarId: employee.calendarId,
        eventId,
        serviceId,
        employeeId,
        extraIds: selectedExtras.map((e) => e.id).join(','),
        extraServiceIds: additionalServices.map((s) => s.id).join(','),
        date,
        time,
        durationMinutes: String(duration),
        clientName,
        clientPhone,
        clientEmail: clientEmail || '',
        clientBirthdate: clientBirthdate || '',
        price: String(price),
        amount: String(amount),
        paymentType: type,
        discountCode: discount ? discount.code : '',
        discountAmount: discount ? String(discount.amount) : '',
        redeemAmount: redeemApplied > 0 ? String(redeemApplied) : '',
        termsAcceptedAt: new Date().toISOString(),
        lang: lang === 'en' ? 'en' : lang === 'it' ? 'it' : 'es',
      },
    });

    // Damos solo 30 minutos para pagar; si expira, se libera el hueco (ver webhook.js)
    res.json({ url: session.url });
  } catch (err) {
    console.error(err);
    // Si algo falla después de crear el evento tentativo, lo borramos para no dejar huecos bloqueados sin motivo
    if (eventId) {
      try { await deleteEvent(employee.calendarId, eventId); } catch (_) {}
    }
    // Detalle técnico añadido temporalmente al mensaje (código de red subyacente,
    // p.ej. ETIMEDOUT/ENOTFOUND/ECONNRESET) para poder diagnosticar el fallo de
    // conexión con Stripe sin depender de mirar los logs de Render a mano.
    const detail = err.detail && err.detail.code ? ` [${err.detail.code}]` : (err.code ? ` [${err.code}]` : '');
    res.status(500).json({ error: (err.message || 'No se pudo iniciar el pago. Inténtalo de nuevo.') + detail });
  }
});

module.exports = router;
