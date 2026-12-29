// Caché de lectura en memoria, compartida por sheets.js y db-supabase.js.
// Resuelve dos casos que una caché simple con caducidad no cubre:
//  - Varias peticiones a la vez del mismo dato (al abrir el panel): comparten
//    una sola lectura en vez de lanzar una cada una.
//  - Una lectura que empezó ANTES de una escritura y termina después: no se
//    guarda, porque dejaría en pantalla el estado viejo hasta 25 s (la cita
//    recién cobrada seguía saliendo sin cobrar, como si el botón no hiciera nada).
function createReadCache(ttlMs) {
  const entries = new Map(); // key -> { data, expiresAt }
  const inFlight = new Map(); // key -> promesa de lectura en marcha

  async function read(key, fetchFn) {
    const hit = entries.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.data;
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = (async () => fetchFn())();
    inFlight.set(key, promise);
    try {
      const data = await promise;
      if (inFlight.get(key) === promise) entries.set(key, { data, expiresAt: Date.now() + ttlMs });
      return data;
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }
  }

  function invalidate(key) {
    entries.delete(key);
    inFlight.delete(key);
  }

  // Tras actualizar UNA fila, cambia solo esa en la lista guardada, para no
  // tener que releer la pestaña entera después de cada botón. Si la fila no
  // encaja con lo que había guardado, se invalida y se vuelve a leer.
  function patchRow(key, sheetRow, idField, row) {
    const hit = entries.get(key);
    invalidate(key);
    if (!hit || hit.expiresAt <= Date.now()) return;
    const index = hit.data.findIndex((r) => r._sheetRow === sheetRow);
    if (index === -1 || !row[idField] || hit.data[index][idField] !== row[idField]) return;
    const data = hit.data.slice();
    data[index] = { ...row, _sheetRow: sheetRow };
    entries.set(key, { data, expiresAt: hit.expiresAt });
  }

  return { read, invalidate, patchRow, clear: () => { entries.clear(); inFlight.clear(); } };
}

module.exports = { createReadCache };
