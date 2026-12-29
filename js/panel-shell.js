// ============================================================
// Estructura del panel: menú lateral (abajo en el móvil) y calendario del
// día por profesional, desde donde se cobra, se mueve o se cancela cada cita.
// Los bloques de js/panel.js se colocan en secciones y se abren con su botón de
// siempre; lo compartido con ese archivo está en window.OsanaPanel.
// ============================================================
(function () {
  const app = document.getElementById('panel-app');
  if (!app) return;

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const VIEWS = [
    { id: 'calendar', icon: '📅', label: 'Calendario' },
    { id: 'clients', icon: '👤', label: 'Clientas', blocks: ['.panel-mode-toggle', '#panel-existing-view', '#panel-new-view'] },
    { id: 'alerts', icon: '🔔', label: 'Avisos', tools: [{ label: 'Avisos', toggle: 'panel-agenda-toggle', slot: 'panel-agenda-slot' }] },
    { id: 'payments', icon: '🧾', label: 'Cobros', tools: [{ label: 'Cobros', toggle: 'panel-payments-toggle', slot: 'panel-payments-slot' }] },
    { id: 'sales', icon: '💰', label: 'Ventas', tools: [
      { label: 'Venta de producto', toggle: 'panel-sale-toggle', slot: 'panel-sale-slot' },
      { label: 'Presupuesto', toggle: 'panel-quote-toggle', slot: 'panel-quote-slot' },
      { label: 'Bono regalo', toggle: 'panel-gift-toggle', slot: 'panel-gift-slot' },
    ] },
    { id: 'marketing', icon: '📣', label: 'Marketing', tools: [
      { label: 'Descuentos', toggle: 'panel-discount-toggle', slot: 'panel-discount-slot' },
      { label: 'Campaña de email', toggle: 'panel-campaign-toggle', slot: 'panel-campaign-slot' },
    ] },
    { id: 'reports', icon: '📊', label: 'Informes', tools: [
      { label: 'Informe trimestral', toggle: 'panel-report-toggle', slot: 'panel-report-slot' },
      { label: 'Depurar huecos', toggle: 'panel-debugavail-toggle', slot: 'panel-debugavail-slot' },
    ] },
  ];

  document.body.classList.add('shell-on');
  document.querySelector('.panel-tools-row').classList.add('shell-hidden-tools');
  const topbar = document.querySelector('.panel-topbar');
  const logout = $('panel-logout');
  topbar.classList.add('shell-hidden-tools');

  // ---------- Menú ----------
  const nav = document.createElement('nav');
  nav.className = 'shell-nav';
  nav.setAttribute('aria-label', 'Secciones del panel');
  nav.innerHTML = `<div class="shell-brand">OSANA</div>${VIEWS.map((v) => `
    <button type="button" class="shell-nav-btn" data-view="${v.id}">
      <span class="shell-nav-icon" aria-hidden="true">${v.icon}</span><span>${v.label}</span>
    </button>`).join('')}
    <div class="shell-nav-spacer"></div>
    <button type="button" class="shell-nav-btn" data-logout>
      <span class="shell-nav-icon" aria-hidden="true">↩</span><span>Salir</span>
    </button>`;
  app.prepend(nav);
  nav.querySelector('[data-logout]').addEventListener('click', () => logout.click());

  // ---------- Secciones ----------
  const sections = {};
  VIEWS.forEach((v) => {
    const section = document.createElement('section');
    section.className = 'shell-view';
    section.hidden = true;
    section.innerHTML = `<h1 class="shell-view-title">${v.label}</h1>`;
    (v.blocks || []).forEach((selector) => {
      const el = document.querySelector(selector);
      if (el) section.appendChild(el);
    });
    if (v.tools && v.tools.length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'shell-tabs';
      v.tools.forEach((tool, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'shell-tab';
        b.textContent = tool.label;
        b.addEventListener('click', () => openTool(v, i));
        tabs.appendChild(b);
      });
      section.appendChild(tabs);
    }
    (v.tools || []).forEach((tool) => {
      const slot = $(tool.slot);
      if (slot) section.appendChild(slot);
    });
    app.appendChild(section);
    sections[v.id] = section;
  });

  const activeTool = {};

  // Cada herramienta abre o cierra su contenido con su botón: solo se pulsa
  // si está cerrada, para no cerrar algo que la persona estaba rellenando.
  function openTool(view, index) {
    activeTool[view.id] = index;
    view.tools.forEach((tool, i) => {
      $(tool.slot).style.display = i === index ? '' : 'none';
    });
    sections[view.id].querySelectorAll('.shell-tab').forEach((b, i) => b.classList.toggle('is-active', i === index));
    const tool = view.tools[index];
    if (!$(tool.slot).innerHTML.trim()) $(tool.toggle).click();
  }

  let currentView = null;
  function showView(id) {
    currentView = id;
    VIEWS.forEach((v) => { sections[v.id].hidden = v.id !== id; });
    nav.querySelectorAll('[data-view]').forEach((b) => {
      const on = b.dataset.view === id;
      b.classList.toggle('is-active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    const view = VIEWS.find((v) => v.id === id);
    if (view.tools) openTool(view, activeTool[id] || 0);
    if (id === 'calendar') loadCalendar();
    window.scrollTo(0, 0);
  }
  nav.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

  // Si otra herramienta abre una ficha (p. ej. "Ver ficha" desde Avisos), se
  // pasa a Clientas para que el resultado no quede en una sección oculta.
  new MutationObserver(() => {
    if (currentView !== 'clients' && $('panel-results').innerHTML.trim()) showView('clients');
  }).observe($('panel-results'), { childList: true });

  // El número de avisos lo escribe panel.js en su botón de siempre.
  const alertsBtn = nav.querySelector('[data-view="alerts"]');
  function syncBadge() {
    const m = $('panel-agenda-toggle').textContent.match(/\d+/);
    let badge = alertsBtn.querySelector('.shell-nav-badge');
    if (!m) { if (badge) badge.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'shell-nav-badge';
      alertsBtn.appendChild(badge);
    }
    badge.textContent = m[0];
  }
  new MutationObserver(syncBadge).observe($('panel-agenda-toggle'), { childList: true, subtree: true, characterData: true });
  syncBadge();

  // ---------- Calendario ----------
  const PX_PER_MIN = 1.2;
  const pad = (n) => String(n).padStart(2, '0');
  const toISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const api = window.OsanaPanel;
  const euros = (n) => `${(Math.round(n * 100) / 100).toFixed(2).replace('.', ',')} €`;
  let calDate = api.todayISO();
  let calRequest = 0;
  const dayCache = new Map(); // fecha -> citas ya vistas, para pintar al momento mientras se actualiza
  let employeesCache = null;

  const calSection = sections.calendar;
  calSection.querySelector('.shell-view-title').remove();
  calSection.insertAdjacentHTML('beforeend', `
    <div class="cal-toolbar">
      <h1 class="cal-date" id="cal-date-label"></h1>
      <button type="button" class="cal-btn" id="cal-prev" aria-label="Día anterior">‹</button>
      <button type="button" class="cal-btn" id="cal-today">Hoy</button>
      <button type="button" class="cal-btn" id="cal-next" aria-label="Día siguiente">›</button>
      <input type="date" class="cal-picker" id="cal-picker" aria-label="Elegir fecha">
      <form class="cal-search" id="cal-search" role="search">
        <input type="search" id="cal-search-input" placeholder="Buscar clienta…" aria-label="Buscar clienta por nombre, teléfono o email">
      </form>
      <button type="button" class="cal-btn cal-btn-primary" id="cal-new">+ Nueva cita</button>
    </div>
    <p class="cal-status" id="cal-status" role="status"></p>
    <div class="cal-scroll"><div class="cal-grid" id="cal-grid"></div></div>
    <div class="cal-legend">
      <span><i style="background:#efe6d6"></i>Confirmada</span>
      <span><i style="background:var(--amber-bg)"></i>Sin cerrar</span>
      <span><i style="background:var(--sage-bg)"></i>Pagada y cerrada</span>
      <span><i style="background:var(--rose-bg)"></i>Falta</span>
      <span class="cal-hint">Toca una cita para cobrarla o moverla, o un hueco para dar una nueva.</span>
    </div>`);

  function moveDay(delta) {
    const d = new Date(`${calDate}T12:00:00`);
    d.setDate(d.getDate() + delta);
    calDate = toISO(d);
    loadCalendar();
  }
  $('cal-prev').addEventListener('click', () => moveDay(-1));
  $('cal-next').addEventListener('click', () => moveDay(1));
  $('cal-today').addEventListener('click', () => { calDate = api.todayISO(); loadCalendar(); });
  $('cal-picker').addEventListener('change', (e) => { if (e.target.value) { calDate = e.target.value; loadCalendar(); } });
  $('cal-new').addEventListener('click', () => openNewDrawer({ date: calDate }));
  $('cal-search').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('cal-search-input').value.trim();
    if (q) goToClient(q);
  });

  function goToClient(query, visit) {
    showView('clients');
    api.openClient(query, visit);
  }

  async function getEmployees() {
    if (employeesCache) return employeesCache;
    const res = await fetch(`${BOOKING_API_BASE}/employees`);
    const data = await res.json();
    employeesCache = data.employees || [];
    return employeesCache;
  }

  const toMinutes = (t) => {
    const m = String(t || '').match(/^(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  const hasFinal = (b) => b.finalAmount !== '' && b.finalAmount !== null && b.finalAmount !== undefined;

  // Los tratamientos de una misma visita (misma clienta, hora y profesional)
  // salen como UNA cita, y se cobran o se mueven juntos.
  function toVisits(bookings) {
    const visits = new Map();
    bookings.forEach((b) => {
      const key = b.status === 'confirmed'
        ? [b.time, b.employeeId, String(b.phone || b.name).replace(/\s/g, '')].join('|') : b.bookingId;
      if (!visits.has(key)) visits.set(key, []);
      visits.get(key).push(b);
    });
    return [...visits.values()].map((items) => {
      const first = items[0];
      const perEvent = new Map();
      items.forEach((b) => perEvent.set(b.eventKey, (perEvent.get(b.eventKey) || 0) + b.durationMinutes));
      return {
        ...first,
        items,
        serviceName: items.map((b) => b.serviceName).join(' + '),
        durationMinutes: Math.max(...perEvent.values()),
        closed: items.every(hasFinal),
      };
    });
  }

  async function loadCalendar({ quiet } = {}) {
    const request = ++calRequest;
    const date = calDate;
    const status = $('cal-status');
    const label = new Date(`${date}T12:00:00`).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    $('cal-date-label').textContent = label;
    $('cal-picker').value = date;
    status.className = 'cal-status';
    if (!localStorage.getItem('osana_panel_key')) { status.textContent = ''; return; }
    const paint = (employees, bookings, keepScroll) => {
      const visits = toVisits(bookings);
      const untimed = renderCalendar(employees, visits, keepScroll);
      const active = visits.filter((v) => v.status === 'confirmed');
      const open = active.filter((v) => !v.closed).length;
      status.textContent = visits.length
        ? `${visits.length} ${visits.length === 1 ? 'cita' : 'citas'}${active.length ? ` · ${open ? `${open} sin cerrar` : 'todas cerradas'}` : ''}`
        : 'Sin citas este día.';
      if (untimed) status.textContent += ` · ${untimed} sin hora válida: búscalas en Clientas.`;
    };
    const cached = dayCache.get(date);
    if (cached && employeesCache) {
      if (!quiet) paint(employeesCache, cached, false);
    } else {
      status.textContent = 'Cargando…';
      $('cal-grid').innerHTML = '';
    }
    try {
      const [employees, data] = await Promise.all([getEmployees(), api.fetch(`/panel/calendar?date=${date}`)]);
      dayCache.set(date, data.bookings || []);
      if (request !== calRequest) return;
      paint(employees, data.bookings || [], !!cached);
    } catch (e) {
      if (request !== calRequest || e.message === 'unauthorized') return;
      status.className = 'cal-status cal-status-error';
      status.textContent = cached ? 'No se ha podido actualizar. Puede que falten cambios recientes.' : 'No se ha podido cargar el calendario. Prueba otra vez en unos segundos.';
    }
  }

  // Con el panel abierto se refresca solo: entran reservas de la web, y así el
  // servidor no se duerme y los botones responden al momento.
  setInterval(() => {
    if (currentView === 'calendar' && !document.hidden && !document.querySelector('.cal-drawer')) loadCalendar({ quiet: true });
  }, 120000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && currentView === 'calendar' && !document.querySelector('.cal-drawer')) loadCalendar({ quiet: true });
  });

  function renderCalendar(employees, bookings, keepScroll) {
    const columns = employees.map((e) => ({ id: e.id, name: e.name, items: [] }));
    const byId = new Map(columns.map((c) => [c.id, c]));
    const noColumn = { id: '', name: 'Sin asignar', items: [] };
    const untimed = [];
    bookings.forEach((b) => {
      if (toMinutes(b.time) === null) { untimed.push(b); return; }
      (byId.get(b.employeeId) || noColumn).items.push(b);
    });
    if (noColumn.items.length) columns.push(noColumn);

    let first = 9 * 60;
    let last = 20 * 60;
    bookings.forEach((b) => {
      const start = toMinutes(b.time);
      if (start === null) return;
      first = Math.min(first, start);
      last = Math.max(last, start + b.durationMinutes);
    });
    first = Math.floor(first / 60) * 60;
    last = Math.ceil(last / 60) * 60;
    const height = (last - first) * PX_PER_MIN;
    const rowSize = 60 * PX_PER_MIN;

    const grid = $('cal-grid');
    grid.style.gridTemplateColumns = `var(--cal-hours) repeat(${columns.length}, minmax(var(--cal-col-min), 1fr))`;
    let hours = '';
    for (let m = first + 60; m < last; m += 60) {
      hours += `<span class="cal-hour" style="top:${(m - first) * PX_PER_MIN}px">${pad(m / 60)}:00</span>`;
    }
    const isToday = calDate === api.todayISO();
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const nowLine = isToday && nowMin >= first && nowMin <= last
      ? `<div class="cal-now" style="top:${(nowMin - first) * PX_PER_MIN}px"></div>` : '';

    // Citas que se solapan en una columna: se reparten el ancho, una al lado
    // de otra, para que ninguna tape a la otra.
    const layout = new Map();
    columns.forEach((c) => {
      const sorted = [...c.items].sort((x, y) => toMinutes(x.time) - toMinutes(y.time));
      let group = [];
      let groupEnd = -1;
      const flush = () => {
        const laneEnds = [];
        group.forEach((b) => {
          const start = toMinutes(b.time);
          let lane = laneEnds.findIndex((end) => end <= start);
          if (lane === -1) lane = laneEnds.length;
          laneEnds[lane] = start + b.durationMinutes;
          layout.set(b, lane);
        });
        group.forEach((b) => layout.set(b, { lane: layout.get(b), lanes: laneEnds.length }));
        group = [];
      };
      sorted.forEach((b) => {
        const start = toMinutes(b.time);
        if (group.length && start >= groupEnd) { flush(); groupEnd = -1; }
        group.push(b);
        groupEnd = Math.max(groupEnd, start + b.durationMinutes);
      });
      if (group.length) flush();
    });

    const eventHtml = (b) => {
      const top = (toMinutes(b.time) - first) * PX_PER_MIN;
      const h = Math.max(b.durationMinutes * PX_PER_MIN - 2, 26);
      const { lane, lanes } = layout.get(b);
      const place = `left:calc(${(lane / lanes) * 100}% + 3px);width:calc(${100 / lanes}% - 6px)`;
      const state = /no_show/.test(b.status) ? 'is-noshow'
        : b.closed ? 'is-done'
          : /pending/.test(b.status) || calDate < api.todayISO() || (isToday && toMinutes(b.time) + b.durationMinutes <= nowMin) ? 'is-pending' : '';
      return `<button type="button" class="cal-event ${state}" data-booking="${esc(b.bookingId)}" style="top:${top}px;height:${h}px;${place}">
        <b>${esc(b.time)} · ${esc(b.name)}</b><span>${esc(b.serviceName)}</span></button>`;
    };

    grid.innerHTML = `<div class="cal-corner"></div>${columns.map((c) => `<div class="cal-head">${esc(c.name)}</div>`).join('')}
      <div class="cal-hours" style="position:sticky;height:${height}px">${hours}</div>
      ${columns.map((c) => `<div class="cal-col" data-employee="${esc(c.id)}" style="height:${height}px;background-size:100% ${rowSize}px">${nowLine}${c.items.map(eventHtml).join('')}</div>`).join('')}`;

    const lookup = new Map(bookings.map((b) => [b.bookingId, b]));
    grid.querySelectorAll('.cal-event').forEach((el) => {
      el.addEventListener('click', () => openDrawer(lookup.get(el.dataset.booking)));
    });
    grid.querySelectorAll('.cal-col').forEach((col) => {
      col.addEventListener('click', (e) => {
        if (e.target !== col) return;
        const minutes = first + Math.floor((e.clientY - col.getBoundingClientRect().top) / PX_PER_MIN / 30) * 30;
        openNewDrawer({ date: calDate, time: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`, employeeId: col.dataset.employee });
      });
    });
    if (keepScroll) return untimed.length;
    const starts = bookings.map((b) => toMinutes(b.time)).filter((m) => m !== null);
    const scroller = grid.parentElement;
    const target = isToday && nowMin >= first && nowMin <= last ? nowMin : (starts.length ? Math.min(...starts) : first);
    scroller.scrollTop = Math.max(0, (target - first) * PX_PER_MIN - 30);
    return untimed.length;
  }

  // ---------- Ficha lateral: ver, cobrar, mover, cancelar ----------
  const STATUS_LABEL = {
    confirmed: 'Confirmada', pending: 'Pendiente de pago', no_show: 'Falta', no_show_forgiven: 'Falta perdonada',
  };
  const PAY_METHODS = [
    ['efectivo', 'Efectivo'], ['tarjeta', 'Tarjeta'], ['bizum', 'Bizum'],
    ['bonos archipiélago', 'Bonos Archipiélago'], ['bono adeje', 'Bono Adeje'],
  ];
  const dayLabel = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });

  function toast(text) {
    const el = document.createElement('div');
    el.className = 'cal-toast';
    el.setAttribute('role', 'status');
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function createDrawer(label) {
    const previousFocus = document.activeElement;
    const back = document.createElement('div');
    back.className = 'cal-drawer-back';
    const panel = document.createElement('aside');
    panel.className = 'cal-drawer';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', label);
    const onKey = (e) => {
      if (e.key === 'Escape') { close(); return; }
      if (e.key !== 'Tab') return;
      const focusable = [...panel.querySelectorAll('button:not(:disabled), a[href], input, select, textarea')].filter((x) => x.offsetParent);
      const edge = e.shiftKey ? focusable[0] : focusable[focusable.length - 1];
      if (document.activeElement === edge) { e.preventDefault(); (e.shiftKey ? focusable[focusable.length - 1] : focusable[0]).focus(); }
    };
    function close() {
      back.remove();
      panel.remove();
      document.removeEventListener('keydown', onKey);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    }
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', close);
    document.body.append(back, panel);
    return {
      panel,
      close,
      render(html) {
        panel.innerHTML = `<button type="button" class="cal-drawer-close" aria-label="Cerrar">✕</button>${html}<p class="cal-error" role="alert" hidden></p>`;
        panel.scrollTop = 0;
        panel.querySelector('.cal-drawer-close').addEventListener('click', close);
        panel.querySelector('.cal-drawer-close').focus({ preventScroll: true });
      },
      error(text) {
        const el = panel.querySelector('.cal-error');
        if (!el) return;
        el.textContent = text;
        el.hidden = !text;
        if (text) el.scrollIntoView({ block: 'nearest' });
      },
    };
  }

  function openDrawer(v) {
    if (!v) return;
    const drawer = createDrawer('Detalle de la cita');
    const { panel } = drawer;
    const $$ = (sel) => panel.querySelector(sel);
    const on = (sel, fn) => { const el = $$(sel); if (el) el.addEventListener('click', fn); };
    const ids = v.items.map((b) => b.bookingId);
    const isActive = v.status === 'confirmed';
    // Las pagadas enteras por la web se cierran solas: no hay nada que cobrar,
    // pero se mueven y se cancelan como cualquier otra.
    const canPay = isActive && !v.closed;
    const digits = String(v.phone || '').replace(/\D/g, '');
    const isEarly = calDate > api.todayISO();
    const head = (title) => `<h3>${title}</h3><p class="cal-drawer-sub">${esc(v.name)} · ${esc(v.serviceName)}</p>`;
    const backBtn = '<button type="button" data-back>Volver</button>';

    // Ejecuta la acción con el botón bloqueado y, si sale bien, cierra la ficha
    // y actualiza el día. Si falla, el error sale aquí mismo.
    async function run(button, action, done) {
      drawer.error('');
      const text = button.textContent;
      button.disabled = true;
      button.textContent = 'Guardando…';
      try {
        const result = await action();
        drawer.close();
        toast(typeof done === 'function' ? done(result) : done);
        dayCache.clear();
        loadCalendar({ quiet: true });
        api.refreshBadge();
      } catch (e) {
        button.disabled = false;
        button.textContent = text;
        drawer.error(e.message);
      }
    }

    function viewDetail() {
      const row = (k, val) => (val ? `<dt>${k}</dt><dd>${esc(val)}</dd>` : '');
      const paid = v.items.reduce((s, b) => s + (Number(b.amountPaid) || 0), 0);
      const lineAmount = (b) => (hasFinal(b) ? `Cerrado: ${euros(Number(b.finalAmount))}` : b.bonoId ? `Bono, sesión ${esc(b.sessionNumber || '')}` : b.price ? euros(Number(b.price)) : '');
      drawer.render(`
        <h3>${esc(v.name)}</h3>
        <p class="cal-drawer-sub">${esc(dayLabel(calDate))}, ${esc(v.time)} · ${v.durationMinutes} min · ${esc(v.employeeName)}</p>
        <ul class="cal-lines">
          ${v.items.map((b) => `<li><span>${esc(b.serviceName)}</span><span>${lineAmount(b)}</span></li>`).join('')}
          ${v.items.flatMap((b) => b.extras || []).map((x) => `<li><span>${esc(x.product)}</span><span>${euros(x.amount)}</span></li>`).join('')}
        </ul>
        <div class="cal-drawer-actions">
          ${canPay ? `<button type="button" class="is-main" data-pay>${isEarly ? 'Ha venido hoy: cobrar y cerrar' : 'Cobrar y cerrar'}</button>` : ''}
          ${isActive ? `
          <div class="cal-drawer-row">
            <button type="button" data-move>Mover</button>
            <button type="button" data-staff>Cambiar profesional</button>
          </div>
          <div class="cal-drawer-row">
            <button type="button" class="is-danger" data-noshow>No ha venido</button>
            <button type="button" class="is-danger" data-cancel>Cancelar cita</button>
          </div>` : ''}
          ${digits ? `<div class="cal-drawer-row"><a href="tel:+${esc(digits)}">Llamar</a><a href="https://wa.me/${esc(digits)}" target="_blank" rel="noopener">WhatsApp</a></div>` : ''}
          <button type="button" data-open>Ver ficha completa</button>
        </div>
        <dl>
          ${row('Estado', v.closed ? 'Pagada y cerrada' : STATUS_LABEL[v.status] || v.status)}
          ${row('Ya pagado', paid ? euros(paid) : '')}
          ${row('Saldo', v.loyaltyBalance > 0 ? euros(v.loyaltyBalance) : '')}
          ${row('Teléfono', v.phone)}
          ${row('Email', v.email)}
        </dl>
        <label class="cal-field">Notas (solo las ve el equipo)<textarea rows="3" data-note>${esc(v.notes)}</textarea></label>
        <div class="cal-drawer-actions"><button type="button" data-note-save disabled>Guardar nota</button></div>`);
      on('[data-pay]', viewPay);
      on('[data-move]', viewMove);
      on('[data-staff]', viewStaff);
      on('[data-noshow]', viewNoShow);
      on('[data-cancel]', viewCancel);
      on('[data-open]', () => { drawer.close(); goToClient(v.phone || v.name || ''); });
      $$('[data-note]').addEventListener('input', () => { $$('[data-note-save]').disabled = false; });
      on('[data-note-save]', (e) => run(e.target, () => api.fetch('/panel/note', { method: 'POST', body: JSON.stringify({ bookingId: ids[0], note: $$('[data-note]').value }) }), 'Nota guardada'));
    }

    function viewPay() {
      const open = v.items.filter((b) => !hasFinal(b));
      const paid = open.reduce((s, b) => s + (Number(b.amountPaid) || 0), 0);
      const total = Math.max(paid, open.reduce((s, b) => s + (Number(b.price) || 0), 0));
      const extras = open.flatMap((b) => b.extras || []).filter((x) => !x.paidHow);
      const extrasTotal = extras.reduce((s, x) => s + x.amount, 0);
      const bonoPending = open.reduce((s, b) => s + (b.bonoPending || 0), 0);
      const state = { method: '', method2: '' };
      const methods = (name) => `<div class="cal-choices" data-methods="${name}">${PAY_METHODS.map(([id, l]) => `<button type="button" aria-pressed="false" data-value="${id}">${l}</button>`).join('')}</div>`;
      drawer.render(`${head('Cobrar y cerrar')}
        ${isEarly ? `<p class="cal-warn">Esta cita es del ${esc(dayLabel(calDate))}. Al cerrarla pasará a la fecha de hoy.</p>` : ''}
        ${bonoPending > 0 ? `<p class="cal-warn">Su bono tiene ${euros(bonoPending)} pendientes de pago. Si hoy paga una parte, ciérrala desde la ficha completa para que se descuente del bono.</p>` : ''}
        <label class="cal-field">Precio total de la visita (€)<input type="number" inputmode="decimal" min="0" step="0.01" data-total value="${total}"></label>
        ${v.loyaltyBalance > 0 ? `<label class="cal-check"><input type="checkbox" data-redeem><span>Usar su saldo de fidelidad (tiene ${euros(v.loyaltyBalance)})</span></label>` : ''}
        <div class="cal-due" data-due></div>
        <div data-payment>
          <p class="cal-note">¿Cómo paga?</p>
          ${methods('method')}
          <label class="cal-check"><input type="checkbox" data-split><span>Paga con dos formas distintas</span></label>
          <div data-split-box hidden>
            <label class="cal-field">Importe con la segunda forma (€)<input type="number" inputmode="decimal" min="0" step="0.01" data-amount2></label>
            ${methods('method2')}
          </div>
        </div>
        <div class="cal-drawer-actions">
          <button type="button" class="is-main" data-confirm></button>
          <button type="button" data-open>Bono regalo o corregir datos: ver ficha</button>
          ${backBtn}
        </div>`);
      const totalInput = $$('[data-total]');
      const num = (el) => Math.round((Number(el && el.value) || 0) * 100) / 100;
      const figures = () => {
        const rest = Math.max(0, Math.round((num(totalInput) - paid) * 100) / 100);
        const redeem = $$('[data-redeem]') && $$('[data-redeem]').checked ? Math.min(rest, v.loyaltyBalance) : 0;
        return { redeem, due: Math.round((rest - redeem) * 100) / 100 };
      };
      function update() {
        const { redeem, due } = figures();
        const now = due + extrasTotal;
        const detail = [paid ? `ya pagó ${euros(paid)}` : '', redeem ? `saldo ${euros(redeem)}` : '', extrasTotal ? `extras ${euros(extrasTotal)} incluidos` : ''].filter(Boolean).join(' · ');
        $$('[data-due]').innerHTML = `${now > 0 ? 'A cobrar ahora' : 'No queda nada por cobrar'}<b>${euros(now)}</b>${detail}`;
        $$('[data-due]').classList.toggle('is-zero', now <= 0);
        $$('[data-payment]').hidden = now <= 0;
        $$('[data-confirm]').textContent = now > 0 ? `Cobrar ${euros(now)} y cerrar` : 'Cerrar cita';
        $$('[data-split-box]').hidden = !$$('[data-split]').checked;
      }
      panel.querySelectorAll('[data-methods]').forEach((box) => {
        box.addEventListener('click', (e) => {
          const btn = e.target.closest('button');
          if (!btn) return;
          state[box.dataset.methods] = btn.dataset.value;
          box.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === btn)));
          drawer.error('');
        });
      });
      panel.querySelectorAll('input').forEach((x) => x.addEventListener('input', update));
      update();
      on('[data-back]', viewDetail);
      on('[data-open]', () => { drawer.close(); goToClient(v.phone || v.name || ''); });
      on('[data-confirm]', (e) => {
        const { redeem, due } = figures();
        const now = due + extrasTotal;
        const split = now > 0 && $$('[data-split]').checked;
        const amount2 = split ? num($$('[data-amount2]')) : 0;
        if (now > 0 && !state.method) { drawer.error('Elige cómo paga.'); return; }
        if (split && (!state.method2 || amount2 <= 0 || amount2 > due)) {
          drawer.error(`Pon la segunda forma de pago y un importe de hasta ${euros(due)}.`);
          return;
        }
        run(e.target, () => api.closeVisit(open, {
          total: num(totalInput), paidHow: now > 0 ? state.method : '', amount2, paidHow2: split ? state.method2 : '', redeemAmount: redeem, attendedToday: isEarly,
        }), now > 0 ? `Cobrados ${euros(now)}. Cita cerrada.` : 'Cita cerrada.');
      });
    }

    function viewMove() {
      let chosen = '';
      drawer.render(`${head('Mover cita')}
        <p class="cal-note">Ahora: ${esc(dayLabel(calDate))}, ${esc(v.time)}.</p>
        <label class="cal-field">Nuevo día<input type="date" data-date value="${calDate}"></label>
        <p class="cal-note" data-slots-status>Buscando huecos…</p>
        <div class="cal-choices" data-slots></div>
        <label class="cal-field">O escribe otra hora<input type="time" step="300" data-time></label>
        ${v.email ? '<p class="cal-note">Se le avisa del cambio por email.</p>' : '<p class="cal-note">No tiene email: avísala tú del cambio.</p>'}
        <div class="cal-drawer-actions"><button type="button" class="is-main" data-confirm>Mover cita</button>${backBtn}</div>`);
      let seq = 0;
      async function loadSlots() {
        const mine = ++seq;
        const date = $$('[data-date]').value;
        chosen = '';
        $$('[data-slots]').innerHTML = '';
        if (!date) return;
        $$('[data-slots-status]').textContent = 'Buscando huecos…';
        try {
          const data = await api.fetch(`/panel/reschedule-slots?bookingIds=${encodeURIComponent(ids.join(','))}&date=${date}`);
          if (mine !== seq || !panel.isConnected || !$$('[data-slots]')) return;
          const slots = data.slots || [];
          $$('[data-slots-status]').textContent = slots.length ? 'Huecos libres:' : 'No hay huecos libres ese día. Puedes escribir la hora a mano.';
          $$('[data-slots]').innerHTML = slots.map((t) => `<button type="button" aria-pressed="false" data-value="${esc(t)}">${esc(t)}</button>`).join('');
        } catch (e) {
          if (mine === seq && $$('[data-slots-status]')) $$('[data-slots-status]').textContent = 'No se han podido cargar los huecos. Escribe la hora a mano o elige otra vez el día.';
        }
      }
      $$('[data-date]').addEventListener('change', loadSlots);
      $$('[data-slots]').addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        chosen = btn.dataset.value;
        $$('[data-time]').value = '';
        panel.querySelectorAll('[data-slots] button').forEach((x) => x.setAttribute('aria-pressed', String(x === btn)));
      });
      loadSlots();
      on('[data-back]', viewDetail);
      on('[data-confirm]', (e) => {
        const date = $$('[data-date]').value;
        const manual = $$('[data-time]').value;
        const time = manual || chosen;
        if (!date || !time) { drawer.error('Elige el día y la hora.'); return; }
        const free = [...panel.querySelectorAll('[data-slots] button')].some((x) => x.dataset.value === time);
        const force = !free;
        if (force && !confirm(`Las ${time} no salen como hueco libre. ¿Ponerla a esa hora igualmente?`)) return;
        run(e.target, () => (ids.length > 1
          ? api.fetch('/panel/reschedule-combined', { method: 'POST', body: JSON.stringify({ bookingIds: ids, date, time, force }) })
          : api.fetch('/panel/reschedule', { method: 'POST', body: JSON.stringify({ bookingId: ids[0], date, time, force }) })),
        `Cita movida al ${dayLabel(date)}, ${time}`);
      });
    }

    function viewStaff() {
      drawer.render(`${head('Cambiar profesional')}
        <div class="cal-drawer-actions">
          ${(employeesCache || []).filter((x) => x.id !== v.employeeId).map((x) => `<button type="button" data-emp="${esc(x.id)}">${esc(x.name)}</button>`).join('')}
          ${backBtn}
        </div>`);
      on('[data-back]', viewDetail);
      panel.querySelectorAll('[data-emp]').forEach((btn) => btn.addEventListener('click', () => {
        const name = btn.textContent;
        run(btn, () => api.fetch('/panel/reassign-employee', { method: 'POST', body: JSON.stringify({ bookingIds: ids, employeeId: btn.dataset.emp }) }), `Cita pasada a ${name}`);
      }));
    }

    function viewNoShow() {
      drawer.render(`${head('No ha venido')}
        <p class="cal-note">Se marca como falta. La primera se perdona; desde la segunda, pierde la sesión del bono o lo pagado.${v.email ? ' Se le avisa por email.' : ''}</p>
        <div class="cal-drawer-actions"><button type="button" class="is-main" data-confirm>Marcar falta</button>${backBtn}</div>`);
      on('[data-back]', viewDetail);
      on('[data-confirm]', (e) => run(e.target,
        () => api.fetch('/panel/no-show', { method: 'POST', body: JSON.stringify({ bookingId: ids[0], extraBookingIds: ids.slice(1) }) }),
        (r) => (r.isFirstTime ? 'Falta marcada. Es la primera: se le perdona.' : 'Falta marcada.')));
    }

    function viewCancel() {
      const paid = v.items.reduce((s, b) => s + (hasFinal(b) ? Number(b.finalAmount) : Number(b.amountPaid) || 0), 0);
      const hasBono = v.items.some((b) => b.bonoId);
      const what = [paid ? euros(paid) : '', hasBono ? 'la sesión del bono' : ''].filter(Boolean).join(' y ');
      drawer.render(`${head('Cancelar cita')}
        <p class="cal-note">Se libera el hueco y queda como cancelada en su ficha. No se le envía ningún email.</p>
        <div class="cal-drawer-actions">
          ${what ? `
          <button type="button" class="is-main" data-confirm>Cancelar y devolverle ${esc(what)}</button>
          <button type="button" class="is-danger" data-confirm data-keep>Cancelar sin devolución</button>`
          : '<button type="button" class="is-main" data-confirm>Cancelar cita</button>'}
          ${backBtn}
        </div>
        ${paid ? '<p class="cal-note" style="margin-top:14px;">El dinero no se devuelve solo: si pagó por la web, hazlo desde Stripe.</p>' : ''}`);
      on('[data-back]', viewDetail);
      panel.querySelectorAll('[data-confirm]').forEach((btn) => btn.addEventListener('click', () => run(btn, async () => {
        for (const id of ids) await api.fetch('/panel/delete-booking', { method: 'POST', body: JSON.stringify({ bookingId: id, keepPayment: btn.hasAttribute('data-keep') }) });
      }, 'Cita cancelada')));
    }

    viewDetail();
  }

  // ---------- Cita nueva desde un hueco: primero, quién es ----------
  function openNewDrawer(visit) {
    const drawer = createDrawer('Cita nueva');
    const { panel } = drawer;
    const employee = (employeesCache || []).find((e) => e.id === visit.employeeId);
    drawer.render(`<h3>Cita nueva</h3>
      <p class="cal-drawer-sub">${esc([dayLabel(visit.date), visit.time, employee && employee.name].filter(Boolean).join(' · '))}</p>
      <form><label class="cal-field">¿Quién es? Nombre, teléfono o email<input type="search" autocomplete="off" data-q></label>
      <div class="cal-drawer-actions"><button type="submit" class="is-main">Buscar</button></div></form>
      <div class="cal-drawer-actions" data-results style="margin:14px 0;"></div>
      <div class="cal-drawer-actions"><button type="button" data-new>Es clienta nueva</button></div>`);
    const results = panel.querySelector('[data-results]');
    panel.querySelector('[data-q]').focus();
    panel.querySelector('[data-new]').addEventListener('click', () => { drawer.close(); showView('clients'); api.newClientVisit(visit); });
    panel.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = panel.querySelector('[data-q]').value.trim();
      if (!q) return;
      drawer.error('');
      results.textContent = 'Buscando…';
      try {
        const data = await api.fetch(`/panel/search?q=${encodeURIComponent(q)}`);
        const clients = data.clients || [];
        results.textContent = clients.length ? '' : 'No hay ninguna clienta con esos datos.';
        clients.slice(0, 12).forEach((c) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = [c.name, c.phone].filter(Boolean).join(' · ');
          btn.addEventListener('click', () => { drawer.close(); goToClient(c.phone || c.email || c.name, visit); });
          results.appendChild(btn);
        });
      } catch (err) {
        results.textContent = '';
        drawer.error(err.message);
      }
    });
  }

  // ---------- Arranque: al entrar (o nada más iniciar sesión) ----------
  let started = false;
  function startIfVisible() {
    if (started || app.style.display === 'none') return;
    started = true;
    showView('calendar');
  }
  new MutationObserver(startIfVisible).observe(app, { attributes: true, attributeFilter: ['style'] });
  startIfVisible();
})();
