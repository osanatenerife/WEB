// ============================================================
// OSANA — Lógica del bono regalo (bono-regalo.html / en/bono-regalo.html)
// ============================================================
(function () {
  const LANG = (typeof window !== 'undefined' && (window.BOOKING_LANG === 'en' || window.BOOKING_LANG === 'it')) ? window.BOOKING_LANG : 'es';

  const STR = {
    loadingServices: { es: 'Cargando tratamientos…', en: 'Loading treatments…', it: 'Caricamento trattamenti…' },
    loadServicesError: { es: 'No se pudieron cargar los tratamientos.', en: 'Could not load treatments.', it: 'Non è stato possibile caricare i trattamenti.' },
    chooseTreatment: { es: 'Elige un tratamiento', en: 'Choose a treatment', it: 'Scegli un trattamento' },
    fillRequired: { es: 'Rellena de, para y tu email para continuar.', en: 'Fill in from, to and your email to continue.', it: 'Inserisci da, per e la tua email per continuare.' },
    chooseTreatmentError: { es: 'Elige un tratamiento del listado.', en: 'Choose a treatment from the list.', it: 'Scegli un trattamento dall\'elenco.' },
    minAmountError: { es: 'El importe mínimo es 20 €.', en: 'The minimum amount is €20.', it: 'L\'importo minimo è 20 €.' },
    connecting: { es: 'Conectando con el pago seguro…', en: 'Connecting to secure payment…', it: 'Connessione al pagamento sicuro…' },
    submitLabel: { es: 'Pagar y enviar bono', en: 'Pay and send voucher', it: 'Paga e invia il buono' },
    checkoutError: { es: 'No se pudo iniciar el pago.', en: 'Could not start the payment.', it: 'Non è stato possibile avviare il pagamento.' },
    confirmedTitle: { es: '¡Bono comprado! ✓', en: 'Voucher purchased! ✓', it: 'Buono acquistato! ✓' },
    confirmedText: { es: 'Te hemos enviado el bono regalo por email. Revisa también la carpeta de spam por si acaso.', en: "We've sent the gift voucher to your email. Check your spam folder too, just in case.", it: 'Ti abbiamo inviato il buono regalo via email. Controlla anche la cartella spam per sicurezza.' },
    backHome: { es: 'Volver al inicio', en: 'Back to home', it: 'Torna alla home' },
    cancelledPayment: { es: 'Has cancelado el pago. Puedes intentarlo de nuevo cuando quieras.', en: 'You cancelled the payment. You can try again whenever you like.', it: 'Hai annullato il pagamento. Puoi riprovare quando vuoi.' },
    bonoLockedLabel: { es: 'Vas a regalar:', en: "You're gifting:", it: 'Stai regalando:' },
    bonoLockedChange: { es: 'Elegir otra cosa', en: 'Choose something else', it: 'Scegli altro' },
  };
  function t(key) { return (STR[key] && STR[key][LANG]) || (STR[key] && STR[key].es) || key; }
  function sessionsWord(n) { return LANG === 'en' ? `${n} sessions` : LANG === 'it' ? `${n} sedute` : `${n} sesiones`; }

  const els = {
    shell: document.querySelector('.booking-shell'),
    form: document.getElementById('gift-form'),
    error: document.getElementById('gift-error'),
    typeService: document.getElementById('gift-type-service'),
    typeAmount: document.getElementById('gift-type-amount'),
    serviceField: document.getElementById('gift-service-field'),
    serviceSelect: document.getElementById('gift-service-select'),
    amountField: document.getElementById('gift-amount-field'),
    amountInput: document.getElementById('gift-amount-input'),
    from: document.getElementById('gift-from'),
    to: document.getElementById('gift-to'),
    message: document.getElementById('gift-message'),
    email: document.getElementById('gift-email'),
    phone: document.getElementById('gift-phone'),
    submit: document.getElementById('gift-submit'),
  };

  let giftType = 'service';

  // Si se llega aquí desde reserva.html con un tratamiento (y, si se había
  // elegido bono, su nº de sesiones) ya seleccionado — ver "booking-gift-link"
  // en booking.js — se bloquea esa elección en vez de hacer que la clienta
  // la repita desde cero: antes se perdía el bono elegido y solo quedaba el
  // tratamiento suelto a precio de 1 sesión, lo que confundía a quien
  // regalaba un bono de varias sesiones.
  const presetParams = new URLSearchParams(window.location.search);
  const presetServiceId = presetParams.get('service') || '';
  const presetSessions = Math.max(1, parseInt(presetParams.get('sessions'), 10) || 1);
  let lockedBono = null; // { serviceId, sessions, price, label }

  const lockedBanner = document.createElement('div');
  lockedBanner.className = 'booking-field gift-locked-bono';
  lockedBanner.style.display = 'none';
  els.typeService.parentElement.insertAdjacentElement('beforebegin', lockedBanner);

  function showError(msg) {
    els.error.textContent = msg;
    els.error.style.display = 'block';
    els.error.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function clearError() {
    els.error.style.display = 'none';
  }

  function unlockBono() {
    lockedBono = null;
    lockedBanner.style.display = 'none';
    els.typeService.parentElement.style.display = '';
    setGiftType('service');
  }

  function lockToBono(svc, sessions, price) {
    lockedBono = { serviceId: svc.id, sessions, price, label: `${svc.name} · ${sessionsWord(sessions)}` };
    els.typeService.parentElement.style.display = 'none';
    els.serviceField.style.display = 'none';
    els.amountField.style.display = 'none';
    lockedBanner.innerHTML = `
      <label>${t('bonoLockedLabel')}</label>
      <p style="font-size:15px;font-weight:600;margin:4px 0 8px;">${lockedBono.label} — ${price.toFixed(0)} €</p>
      <button type="button" class="gift-unlock-bono">${t('bonoLockedChange')}</button>
    `;
    lockedBanner.style.display = 'block';
    lockedBanner.querySelector('.gift-unlock-bono').addEventListener('click', unlockBono);
  }

  function setGiftType(type) {
    giftType = type;
    els.typeService.classList.toggle('active', type === 'service');
    els.typeAmount.classList.toggle('active', type === 'amount');
    els.serviceField.style.display = type === 'service' ? 'block' : 'none';
    els.amountField.style.display = type === 'amount' ? 'block' : 'none';
  }
  els.typeService.addEventListener('click', () => setGiftType('service'));
  els.typeAmount.addEventListener('click', () => setGiftType('amount'));

  async function loadBonosFor(serviceId) {
    try {
      const res = await fetch(`${BOOKING_API_BASE}/bonos?lang=${LANG}`);
      const data = await res.json();
      return (data.bonos || []).filter((b) => b.serviceId === serviceId);
    } catch (e) {
      return [];
    }
  }

  async function loadServices() {
    try {
      const res = await fetch(`${BOOKING_API_BASE}/services?lang=${LANG}`);
      const data = await res.json();
      const byCategory = {};
      data.services.forEach((s) => {
        byCategory[s.category] = byCategory[s.category] || [];
        byCategory[s.category].push(s);
      });
      els.serviceSelect.innerHTML = `<option value="">${t('chooseTreatment')}</option>`;
      Object.keys(byCategory).forEach((cat) => {
        const group = document.createElement('optgroup');
        group.label = cat;
        byCategory[cat].forEach((s) => {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `${s.name} — ${s.price} €`;
          group.appendChild(opt);
        });
        els.serviceSelect.appendChild(group);
      });
      // Si se llega aquí desde la página de reserva con un tratamiento (y,
      // si había elegido bono, su nº de sesiones) ya seleccionado — ver
      // "booking-gift-link" en booking.js — se preselecciona, y si venía
      // con sesiones (>1) se bloquea como bono para no perder esa elección.
      const svc = presetServiceId ? data.services.find((s) => s.id === presetServiceId) : null;
      if (svc && presetSessions > 1) {
        const tiers = await loadBonosFor(svc.id);
        const configured = tiers.find((b) => b.sessions === presetSessions);
        const price = configured ? configured.bonoPrice : Math.round(svc.price * presetSessions * 100) / 100;
        lockToBono(svc, presetSessions, price);
      } else if (svc) {
        els.serviceSelect.value = svc.id;
      }
    } catch (e) {
      showError(t('loadServicesError'));
    }
  }

  els.submit.addEventListener('click', async () => {
    clearError();
    const fromName = els.from.value.trim();
    const toName = els.to.value.trim();
    const buyerEmail = els.email.value.trim();

    if (!fromName || !toName || !buyerEmail) {
      showError(t('fillRequired'));
      return;
    }

    const body = {
      giftType: lockedBono ? 'bono' : giftType,
      fromName,
      toName,
      message: els.message.value.trim(),
      buyerEmail,
      buyerPhone: els.phone.value.trim(),
      lang: LANG,
    };

    if (lockedBono) {
      body.serviceId = lockedBono.serviceId;
      body.sessions = lockedBono.sessions;
    } else if (giftType === 'service') {
      if (!els.serviceSelect.value) {
        showError(t('chooseTreatmentError'));
        return;
      }
      body.serviceId = els.serviceSelect.value;
    } else {
      const amount = Number(els.amountInput.value);
      if (!amount || amount < 20) {
        showError(t('minAmountError'));
        return;
      }
      body.amount = amount;
    }

    els.submit.disabled = true;
    els.submit.textContent = t('connecting');

    try {
      const res = await fetch(`${BOOKING_API_BASE}/gift-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('checkoutError'));
      window.location.href = data.url;
    } catch (e) {
      showError(e.message);
      els.submit.disabled = false;
      els.submit.textContent = t('submitLabel');
    }
  });

  // Mensaje si venimos de vuelta de Stripe
  const params = new URLSearchParams(window.location.search);
  if (params.get('estado') === 'ok') {
    els.shell.innerHTML = `
      <div class="booking-confirm">
        <h2>${t('confirmedTitle')}</h2>
        <p>${t('confirmedText')}</p>
        <a href="index.html" class="btn-primary">${t('backHome')}</a>
      </div>`;
  } else if (params.get('estado') === 'cancelado') {
    showError(t('cancelledPayment'));
    loadServices();
  } else {
    loadServices();
  }
})();
