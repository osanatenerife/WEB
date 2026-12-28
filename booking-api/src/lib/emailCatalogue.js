// ============================================================
// Bloque «¿Quieres añadir otro tratamiento?» que cierra los emails de
// confirmación y de recordatorio de cita, con enlace al catálogo.
//
// Es publicidad: nunca se muestra a quien se ha dado de baja (LSSI-CE).
// La cita sí le sigue llegando. Si no se puede comprobar la baja, se
// omite el bloque — un fallo aquí no debe impedir que salga el email.
// ============================================================

const { getAllUnsubscribedEmails } = require('./sheets');
const { normalizeEmail } = require('./clientId');

const IMAGE_URL = 'https://osana.es/images/email-cada-piel.jpg';

const STRINGS = {
  es: {
    title: '¿Quieres añadir otro tratamiento?', link: 'Ver todo lo que hacemos',
    klarna: 'Financia tus tratamientos con Klarna: hasta 3 cuotas sin intereses al pagar el total en la web. Sujeto a aprobación de Klarna.',
    alt: 'Cada piel pide lo suyo', url: 'https://osana.es/catalogo-osana.pdf',
  },
  // El catálogo en PDF solo existe en español: el resto va a su web.
  en: {
    title: 'Would you like to add another treatment?', link: 'See everything we do',
    klarna: 'Finance your treatments with Klarna: up to 3 interest-free instalments when you pay in full online. Subject to approval by Klarna.',
    alt: 'Every skin has its own needs', url: 'https://osana.es/en/servicios.html',
  },
  it: {
    title: 'Vuoi aggiungere un altro trattamento?', link: 'Scopri tutti i trattamenti',
    klarna: 'Finanzia i tuoi trattamenti con Klarna: fino a 3 rate senza interessi pagando il totale online. Soggetto ad approvazione di Klarna.',
    alt: 'Ogni pelle ha le sue esigenze', url: 'https://osana.es/it/servicios.html',
  },
};

function catalogueBlock(lang) {
  const t = STRINGS[lang] || STRINGS.es;
  return `<div style="background:#2e191b;">
      <a href="${t.url}" style="text-decoration:none;"><img src="${IMAGE_URL}" alt="${t.alt}" width="520" style="display:block;width:100%;height:auto;border:0;"></a>
      <div style="padding:24px 24px 28px;">
        <p style="margin:0 0 12px;color:#fbf5ec;font-size:22px;line-height:1.25;">${t.title}</p>
        <a href="${t.url}" style="color:#efb588;font-size:15px;text-decoration:underline;">${t.link}</a>
        <p style="margin:20px 0 0;padding:16px 0 0;border-top:1px solid #6b4a4b;color:#e3d3c0;font-size:14px;line-height:1.5;">${t.klarna}</p>
      </div>
    </div>`;
}

async function catalogueBlockFor(email, lang) {
  try {
    const unsubscribed = await getAllUnsubscribedEmails();
    if (new Set(unsubscribed).has(normalizeEmail(email))) return '';
    return catalogueBlock(lang);
  } catch (err) {
    console.error('No se pudo comprobar la baja de publicidad:', err.message);
    return '';
  }
}

module.exports = { catalogueBlock, catalogueBlockFor };
