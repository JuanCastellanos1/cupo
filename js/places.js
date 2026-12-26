// Local quick list of popular places (approximate coordinates) and matching.
export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Route search: text anywhere in code/name/company/terminal/itinerary, or the code with spaces
// ignored on both sides ("28A" finds "28 A", "p 16" finds "P16N").
export function routeMatches(r, query) {
  const q = norm(query);
  if (!q) return true;
  const compact = (s) => norm(s).replace(/ /g, '');
  return norm(`${r.code} ${r.name} ${r.company || ''} ${r.terminal || ''} ${r.itinerary || ''}`).includes(q)
    || compact(r.code).startsWith(compact(q));
}

/** Sort key for a search: 0 = the code is exactly the query, 1 = the code starts with it, 2 = anything else. */
export function routeRank(r, query) {
  const compact = (s) => norm(s).replace(/ /g, '');
  const c = compact(r.code), q = compact(query);
  if (!q) return 2;
  return c === q ? 0 : c.startsWith(q) ? 1 : 2;
}

/**
 * Route search results in two groups. When the query looks like a route number ("33", "28 a", "p16")
 * and some codes match it, those come first and alone (byCode); routes that only mention it in their
 * name or itinerary ("Carrera 33") go to byText, shown on request. Otherwise everything is in byText.
 */
export function routeResults(routes, query) {
  const q = norm(query);
  const all = routes.filter((r) => routeMatches(r, query))
    .map((r, i) => [routeRank(r, query), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const looksLikeCode = /^[a-z]{0,3} ?\d{1,3} ?[a-z]?$/.test(q);
  const byCode = looksLikeCode ? all.filter((x) => x[0] < 2).map((x) => x[2]) : [];
  if (!byCode.length) return { byCode: [], byText: all.map((x) => x[2]) };
  return { byCode, byText: all.filter((x) => x[0] === 2).map((x) => x[2]) };
}

export const POPULAR = [
  { name: 'UIS', sub: 'Universidad Industrial de Santander', lat: 7.1409, lng: -73.1199, aliases: ['universidad industrial de santander', 'uis'] },
  { name: 'Cabecera', sub: 'Cabecera del Llano, Bucaramanga', lat: 7.1178, lng: -73.1086, aliases: ['cabecera del llano', 'parque san pio'] },
  { name: 'Centro', sub: 'Centro de Bucaramanga', lat: 7.1169, lng: -73.1301, aliases: ['centro bucaramanga', 'garcia rovira'] },
  { name: 'Terminal de Transportes', sub: 'Terminal de Bucaramanga', lat: 7.0886, lng: -73.1292, aliases: ['terminal', 'terminal de buses'] },
  { name: 'Estadio Américo Montanini', sub: 'Antes Alfonso López, Bucaramanga', lat: 7.1367, lng: -73.1167, aliases: ['alfonso lopez', 'estadio', 'montanini'] },
  { name: 'Megamall', sub: 'Centro Comercial Megamall, Bucaramanga', lat: 7.1299, lng: -73.1123, aliases: ['centro comercial megamall'] },
  { name: 'Cacique', sub: 'Centro Comercial Cacique, Bucaramanga', lat: 7.0993, lng: -73.1073, aliases: ['centro comercial cacique'] },
  { name: 'Parque Santander', sub: 'Centro de Bucaramanga', lat: 7.1197, lng: -73.1229, aliases: ['parque santander bucaramanga'] },
  { name: 'Parque de Floridablanca', sub: 'Floridablanca', lat: 7.0626, lng: -73.0859, aliases: ['floridablanca', 'floridablanca parque', 'parque floridablanca'] },
  { name: 'Parque de Piedecuesta', sub: 'Piedecuesta', lat: 6.9856, lng: -73.0508, aliases: ['piedecuesta', 'piedecuesta parque', 'parque piedecuesta'] },
  { name: 'Parque de Girón', sub: 'Girón', lat: 7.0677, lng: -73.1694, aliases: ['giron', 'giron parque', 'parque giron'] },
  { name: 'Hospital Universitario (HUS)', sub: 'Hospital Universitario de Santander', lat: 7.1278, lng: -73.114, aliases: ['hus', 'hospital universitario de santander', 'hospital'] },
  { name: 'Real de Minas', sub: 'Centro Comercial Real de Minas', lat: 7.1033, lng: -73.1249, aliases: ['centro comercial real de minas'] },
  { name: 'Provenza', sub: 'Provenza, Bucaramanga', lat: 7.0866, lng: -73.1143, aliases: ['provenza bucaramanga'] },
  { name: 'Cañaveral', sub: 'Cañaveral, Floridablanca', lat: 7.0733, lng: -73.1055, aliases: ['canaveral', 'parque canaveral'] },
].map((p, i) => ({ ...p, id: 'pop-' + i, label: p.name, key: norm(p.name), akeys: p.aliases.map(norm) }));

/** Popular places matching the query (accent/case-insensitive), best first. */
export function matchPlaces(q, limit = 6) {
  const n = norm(q);
  if (!n) return POPULAR.slice(0, limit);
  const scored = [];
  for (const p of POPULAR) {
    const keys = [p.key, ...p.akeys];
    let best = Infinity;
    for (const k of keys) {
      if (k.startsWith(n)) best = Math.min(best, 0);
      else if (k.split(' ').some((w) => w.startsWith(n))) best = Math.min(best, 1);
      else if (k.includes(n)) best = Math.min(best, 2);
    }
    if (best < Infinity) scored.push([best, p]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  return scored.slice(0, limit).map((s) => s[1]);
}

// ---------------------------------------------------------------- recent places (only on this device)
const RECENT_KEY = 'cupo:recientes';
const MAX_RECENT = 5;

export function getRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((p) => p && p.label && Number.isFinite(p.lat) && Number.isFinite(p.lng)).slice(0, MAX_RECENT) : [];
  } catch { return []; }
}

export function addRecent({ label, sub = '', lat, lng }) {
  try {
    const rest = getRecent().filter((p) => norm(p.label) !== norm(label) || Math.abs(p.lat - lat) + Math.abs(p.lng - lng) > 0.002);
    localStorage.setItem(RECENT_KEY, JSON.stringify([{ label, sub, lat, lng }, ...rest].slice(0, MAX_RECENT)));
  } catch { /* private mode: no recents */ }
}

export function clearRecent() {
  try { localStorage.removeItem(RECENT_KEY); } catch { /* nothing to clear */ }
}
