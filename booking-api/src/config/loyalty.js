// ============================================================
// TASAS DE ACUMULACIÓN DE SALDO DE FIDELIZACIÓN
// ------------------------------------------------------------
// Se acumula en EUROS directamente (no puntos abstractos), porque la
// tasa varía por categoría contable y por forma de pago — así el
// saldo ya es el descuento real disponible, sin conversión.
//
// Base según categoría + un plus fijo si se paga en efectivo (ahorra
// la comisión de tarjeta, así que tiene sentido devolver parte).
// ============================================================

const BASE_RATE = { cejas: 0.04, laser: 0.04, corporal: 0.04, facial: 0.04 };
const CASH_BONUS = 0.02; // +2% si esa parte se pagó en efectivo

// La compra de productos ('venta', tanto suelta como enganchada a una
// cita) no acumula saldo de fidelidad — ni siquiera el plus de efectivo.
// Solo tratamientos y bonos de sesiones acumulan.
function earnRateFor(category, paidHow) {
  if (category === 'venta') return 0;
  const base = BASE_RATE[category] !== undefined ? BASE_RATE[category] : BASE_RATE.facial;
  return paidHow === 'efectivo' ? base + CASH_BONUS : base;
}

// El saldo se gana comprando cualquier cosa (tratamiento suelto, bono o
// producto), pero solo se puede GASTAR en tratamientos sueltos y bonos —
// nunca para pagar un producto ni un bono regalo (ver /panel/close y
// /panel/redeem, que son los únicos sitios donde de verdad se aplica esta
// restricción).

// Importe mínimo por canje. Sin tope máximo.
const MIN_REDEEM_AMOUNT = 10; // en euros

// El saldo del año caduca el 31 de diciembre (ver computeLoyaltyBalance) —
// durante todo diciembre se deja canjear CUALQUIER importe, sin el mínimo
// habitual, para que a nadie se le quede saldo sin usar antes de que
// desaparezca. Se usa tanto en la reserva online como en el canje del panel.
function isDecemberGracePeriod() {
  return new Date().getMonth() === 11;
}
function minRedeemAmount() {
  return isDecemberGracePeriod() ? 0 : MIN_REDEEM_AMOUNT;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// El saldo tampoco se puede canjear en los tratamientos exclusivos de Ana
// (masajes — toda esa categoría, incluido kobido/lifting facial — más
// maderoterapia y drenaje linfático, que están en Corporales). Por
// categoría/id en vez de por empleada asignada, para no depender de
// config/employees.js: si algún día Ana deja de ser la única que los hace,
// esta lista se revisa aparte.
const NO_REDEEM_CATEGORY = 'Masajes';
const NO_REDEEM_IDS = ['maderoterapia', 'drenaje-linfatico-50', 'drenaje-linfatico-manuela-shala'];
function blocksLoyaltyRedeem(service) {
  return !!service && (service.category === NO_REDEEM_CATEGORY || NO_REDEEM_IDS.includes(service.id));
}

// El saldo ganado ('earn') caduca cada 31 de diciembre — la cuenta empieza
// de cero cada 1 de enero. Lo canjeado ('redeem') se resta siempre, sin
// caducidad (ya salió de la cuenta cuando se usó) — igual que una
// reversión ('reversal', cuando se elimina/reembolsa una cita que ya había
// generado saldo: ver reverseLoyaltyForBooking en lib/loyaltyEarn.js).
function computeLoyaltyBalance(movements) {
  const cutoff = new Date(new Date().getFullYear(), 0, 1); // 1 de enero del año actual
  let balance = 0;
  (movements || []).forEach((m) => {
    const amount = Number(m.amount) || 0;
    if (m.type === 'redeem' || m.type === 'reversal') {
      balance -= amount;
    } else if (new Date(m.date) >= cutoff) {
      balance += amount;
    }
  });
  return Math.max(0, round2(balance));
}

// Fecha en la que caduca el saldo actual (siempre el 31 de diciembre del año
// en curso, ya que solo cuenta lo ganado desde el 1 de enero — ver arriba).
function currentExpiryDate() {
  return new Date(new Date().getFullYear(), 11, 31);
}

module.exports = {
  BASE_RATE, CASH_BONUS, earnRateFor, MIN_REDEEM_AMOUNT,
  computeLoyaltyBalance, currentExpiryDate,
  isDecemberGracePeriod, minRedeemAmount, blocksLoyaltyRedeem,
};
