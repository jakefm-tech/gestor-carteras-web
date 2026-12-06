// libro-web.js — motor de datos + acceso a OneDrive por el navegador (Chrome/Edge)
// Mismo principio que la versión de escritorio: libro de apuntes de solo-añadir,
// un fichero por usuario, estado reconstruido (nunca guardado).
const VERSION_EVENTO = 1;

// --- Guardar/recuperar el "permiso a la carpeta" entre sesiones (IndexedDB) ---
const IDB_DB = 'gestor-carteras', IDB_STORE = 'handles';
const idb = () => new Promise((res, rej) => {
  const r = indexedDB.open(IDB_DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function guardarHandle(h) { const db = await idb();
  return new Promise((res, rej) => { const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(h, 'vault'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function leerHandle() { const db = await idb();
  return new Promise((res, rej) => { const tx = db.transaction(IDB_STORE, 'readonly');
    const rq = tx.objectStore(IDB_STORE).get('vault'); rq.onsuccess = () => res(rq.result || null); rq.onerror = () => rej(rq.error); }); }

async function elegirCarpeta() {
  const h = await window.showDirectoryPicker({ mode: 'readwrite', id: 'gestor-vault' });
  await guardarHandle(h); return h;
}
async function permiso(h, pedir = false) {
  const o = { mode: 'readwrite' };
  if ((await h.queryPermission(o)) === 'granted') return true;
  if (pedir && (await h.requestPermission(o)) === 'granted') return true;
  return false;
}

const subRegistros = async (vault) => {
  if (vault && vault.name && vault.name.toLowerCase() === 'registros') return vault;
  try { for await (const h of vault.values()) { if (h.kind === 'file' && h.name.endsWith('.jsonl')) return vault; } } catch (e) {}
  return vault.getDirectoryHandle('registros', { create: true });
};

async function cargarEventos(vault) {
  const dir = await subRegistros(vault);
  const vistos = new Set(), eventos = [];
  for await (const [name, handle] of dir.entries()) {
    if (!name.endsWith('.jsonl') || handle.kind !== 'file') continue;
    const texto = await (await handle.getFile()).text();
    for (const linea of texto.split('\n')) {
      const s = linea.trim(); if (!s) continue;
      let ev; try { ev = JSON.parse(s); } catch { continue; }
      if (!ev || !ev.id || vistos.has(ev.id)) continue;
      vistos.add(ev.id); eventos.push(ev);
    }
  }
  const kts = t => (typeof t === 'string' && /^\d{4}-\d\d-\d\d/.test(t)) ? t : '';
  eventos.sort((a, b) => { const ka = kts(a.ts), kb = kts(b.ts); return ka < kb ? -1 : ka > kb ? 1 : (a.id < b.id ? -1 : 1); });
  return eventos;
}

async function cargarMaestro(vault) {
  // Carga rápida desde la foto reconciliada (maestro.json) SOLO si está al día respecto a los
  // eventos (su fecha de modificación ≥ la del .jsonl más reciente). Si no existe, está anticuada,
  // o algo falla, devuelve null y el llamador reconstruye desde los eventos (camino garantizado).
  try {
    const dir = await subRegistros(vault);
    let snapFile = null, maxEv = 0;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== 'file') continue;
      if (name === 'maestro.json') snapFile = handle;
      else if (name.endsWith('.jsonl')) { const f = await handle.getFile(); if (f.lastModified > maxEv) maxEv = f.lastModified; }
    }
    if (!snapFile) return null;
    const sf = await snapFile.getFile();
    if (sf.lastModified < maxEv) return null;   // foto anticuada respecto a los eventos → reconstruir
    const st = JSON.parse(await sf.text());
    if (!st || !st.carteras || !st.instrumentos) return null;
    if (st.titulares) for (const k in st.titulares) st.titulares[k] = new Set(st.titulares[k]);
    return st;
  } catch (e) { return null; }
}

async function guardarMaestro(vault, estado) {
  // Guarda la foto reconciliada (maestro.json) para que la próxima carga sea instantánea. Si falla,
  // no es crítico: la aplicación sigue funcionando reconstruyendo desde los eventos.
  try {
    const dir = await subRegistros(vault);
    const json = JSON.stringify(estado, (k, v) => v instanceof Set ? [...v] : v);
    const fh = await dir.getFileHandle('maestro.json', { create: true });
    const w = await fh.createWritable();
    await w.write(json);
    await w.close();
  } catch (e) {}
}

async function anexar(vault, autor, tipo, payload) {
  const dir = await subRegistros(vault);
  const fh = await dir.getFileHandle(autor + '.jsonl', { create: true });
  const file = await fh.getFile();
  const ev = { v: VERSION_EVENTO, id: crypto.randomUUID(), ts: new Date().toISOString(), autor, tipo, payload };
  const w = await fh.createWritable({ keepExistingData: true });
  await w.write({ type: 'write', position: file.size, data: JSON.stringify(ev) + '\n' });
  await w.close();
  return ev;
}

function reconstruir(eventos) {
  const e = { personas: {}, instrumentos: {}, servicios: {}, svc: { clientes:{}, series:{}, fondos:{} }, carteras: {}, titulares: {}, vl: {}, fx: {}, movimientos: [], planes: {}, hist: {}, rentmes: {}, comisiones: {}, fondos: {}, perfiles: {}, conflictos: [] };
  const anuladas = new Set();
  for (const ev of eventos) {
    const p = ev.payload || {};
    switch (ev.tipo) {
      case 'alta_persona':     e.personas[p.id] = p; break;
      case 'edit_persona':     e.personas[p.id] = Object.assign(e.personas[p.id] || {}, p); break;
      case 'alta_instrumento': e.instrumentos[p.id] = Object.assign(e.instrumentos[p.id] || {}, p); break;
      case 'edit_instrumento': e.instrumentos[p.id] = Object.assign(e.instrumentos[p.id] || {}, p); break;
      case 'servicio': e.servicios[p.servicio] = Object.assign(e.servicios[p.servicio] || {}, p); break;
      case 'svc_cliente': e.svc.clientes[p.servicio+'|'+p.nombre] = p; break;
      case 'svc_serie': e.svc.series[p.servicio] = p.serie; break;
      case 'svc_fondo': e.svc.fondos[p.servicio+'|'+p.fondo] = p; break;
      case 'vl':               (e.vl[p.instrumento] ||= {})[p.fecha] = p.valor; break;
      case 'fx':               (e.fx[p.moneda] ||= {})[p.fecha] = p.valor; break;
      case 'alta_cartera':     e.carteras[p.id] = Object.assign(e.carteras[p.id] || {}, p); break;
      case 'edit_cartera':     e.carteras[p.id] = Object.assign(e.carteras[p.id] || {}, p); break;
      case 'titular':          (e.titulares[p.cartera] ||= new Set()).add(p.persona); break;
      case 'quita_titular':    e.titulares[p.cartera]?.delete(p.persona); break;
      case 'plan':             e.planes[p.id] = p; break;
      case 'hist':             e.hist[p.cartera] = p; break;
      case 'rent_mes':         (e.rentmes[p.cartera] ||= {})[p.mes] = p.rent; break;
      case 'comision':         e.comisiones[p.fondo] = { gestion: p.gestion, exito: p.exito }; break;
      case 'fondo':            e.fondos[p.fondo] = Object.assign(e.fondos[p.fondo] || {}, p); break;
      case 'perfil':           e.perfiles[p.perfil] = Object.assign(e.perfiles[p.perfil] || {}, p); break;
      case 'movimiento':       e.movimientos.push({ ...p, _id: ev.id, autor: ev.autor }); break;
      case 'correccion':
        if (p.anula) { if (anuladas.has(p.anula)) e.conflictos.push({ tipo: 'doble-correccion', objetivo: p.anula }); anuladas.add(p.anula); }
        if (p.movimiento) e.movimientos.push({ ...p.movimiento, _id: ev.id, autor: ev.autor });
        break;
      default: e.conflictos.push({ tipo: 'evento-desconocido', evento: ev.tipo });
    }
  }
  e.movimientos = e.movimientos.filter(m => !anuladas.has(m._id));
  e.posiciones = {}; e.liquidez = {};
  for (const m of e.movimientos) {
    e.liquidez[m.cartera] = (e.liquidez[m.cartera] || 0) + (m.efectivo_delta || 0);
    if (m.instrumento) { const k = m.cartera + '|' + m.instrumento; e.posiciones[k] = (e.posiciones[k] || 0) + (m.titulos_delta || 0); }
  }
  return e;
}
// Tipo de cambio de una divisa a EUR: devuelve las unidades de divisa por 1 EUR
// (p. ej. 1,1593 USD/EUR), usando el último registro a fecha; 1 si el instrumento
// está en EUR o si no hay tipo de cambio registrado (en cuyo caso no se convierte).
function fxA(estado, moneda, fecha) {
  if (!moneda || moneda === 'EUR') return 1;
  const m = (estado.fx && estado.fx[moneda]) || {};
  const fechas = Object.keys(m).filter(f => !fecha || f <= fecha).sort();
  return fechas.length ? m[fechas[fechas.length - 1]] : 1;
}
function patrimonio(estado, carteraId, fecha) {
  let vf = 0;
  for (const [k, tit] of Object.entries(estado.posiciones)) {
    const [c, inst] = k.split('|');
    if (c !== carteraId || Math.abs(tit) < 1e-8) continue;
    const vls = estado.vl[inst] || {};
    const fechas = Object.keys(vls).filter(f => !fecha || f <= fecha).sort();
    const ult = fechas[fechas.length - 1];
    if (ult != null) vf += tit * vls[ult] / fxA(estado, (estado.instrumentos[inst] || {}).moneda, fecha);
  }
  return vf + (estado.liquidez[carteraId] || 0);
}

// Borrado real: reescribe los ficheros quitando los apuntes que cumplan el predicado.
// Excepción deliberada al "solo se añade", solo para cancelar clientes/carteras.
async function purgar(vault, deberiaEliminar) {
  const dir = await subRegistros(vault);
  for await (const [name, handle] of dir.entries()) {
    if (!name.endsWith('.jsonl') || handle.kind !== 'file') continue;
    const texto = await (await handle.getFile()).text();
    const quedan = texto.split('\n').filter(x => x.trim()).filter(x => {
      try { return !deberiaEliminar(JSON.parse(x)); } catch { return false; }
    });
    const w = await handle.createWritable();
    await w.write(quedan.length ? quedan.join('\n') + '\n' : '');
    await w.close();
  }
}

window.Libro = { VERSION_EVENTO, elegirCarpeta, permiso, leerHandle, cargarEventos, cargarMaestro, guardarMaestro, anexar, reconstruir, patrimonio, fxA, purgar };
