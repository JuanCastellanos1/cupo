// Community route suggestions: pure helpers (no DOM). Works in browsers and Node >= 18.
// A suggestion travels as a link (#sug=<base64url JSON>) or as a .json file; see docs/PLAN_SUGERENCIAS.md.

export const SUGGESTION_TYPE = 'cupo-suggestion';
export const SUGGESTION_V = 1;
export const KINDS = ['fix', 'new', 'gone'];
export const BBOX = { s: 6.85, n: 7.25, w: -73.30, e: -72.95 };
export const MAX_POINTS = 3000;
export const SHARE_TOL_M = 5;
export const LIMITS = { name: 120, code: 12, company: 80, comment: 1000 };

const R_EARTH = 6371008.8;
const rad = Math.PI / 180;

export function hav(a, b) {
  const p1 = a[0] * rad, p2 = b[0] * rad;
  const dp = p2 - p1, dl = (b[1] - a[1]) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function lengthM(coords) {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += hav(coords[i - 1], coords[i]);
  return m;
}

// ---------------------------------------------------------------- polyline (Google, precision 5)
export function encodePolyline(coords) {
  let out = '';
  let pLat = 0, pLng = 0;
  const enc = (v) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) { s += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
    return s + String.fromCharCode(x + 63);
  };
  for (const [lat, lng] of coords) {
    const a = Math.round(lat * 1e5), b = Math.round(lng * 1e5);
    out += enc(a - pLat) + enc(b - pLng);
    pLat = a; pLng = b;
  }
  return out;
}

export function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  const next = () => {
    let shift = 0, result = 0, b;
    do {
      if (i >= str.length) throw new Error('polilínea incompleta');
      b = str.charCodeAt(i++) - 63;
      if (b < 0 || b > 63) throw new Error('polilínea inválida');
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lng += next();
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

// ---------------------------------------------------------------- base64url (UTF-8)
export function b64urlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// ---------------------------------------------------------------- geometry
/** Douglas-Peucker in a local equirectangular projection (meters). Keeps first and last. */
export function simplify(coords, tolM) {
  if (coords.length < 3) return coords.map((p) => [p[0], p[1]]);
  const lat0 = (coords.reduce((s, p) => s + p[0], 0) / coords.length) * rad;
  const k = rad * R_EARTH;
  const xy = coords.map((p) => [p[1] * k * Math.cos(lat0), p[0] * k]);
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    if (j <= i + 1) continue;
    const [x1, y1] = xy[i], [x2, y2] = xy[j];
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let m = i + 1; m < j; m++) {
      const [px, py] = xy[m];
      const t = L2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / L2)) : 0;
      const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
      if (d > best) { best = d; bi = m; }
    }
    if (best > tolM) { keep[bi] = 1; stack.push([i, bi], [bi, j]); }
  }
  return coords.filter((_, i) => keep[i]).map((p) => [p[0], p[1]]);
}

/** Distance in meters from point p to polyline line (both [lat,lng]). */
export function distToLine(p, line) {
  if (!line.length) return Infinity;
  const k = rad * R_EARTH;
  const c = Math.cos(p[0] * rad);
  const px = p[1] * k * c, py = p[0] * k;
  let best = Infinity;
  for (let i = 0; i < line.length; i++) {
    const x1 = line[i][1] * k * c, y1 = line[i][0] * k;
    if (i === line.length - 1) { best = Math.min(best, Math.hypot(px - x1, py - y1)); break; }
    const x2 = line[i + 1][1] * k * c, y2 = line[i + 1][0] * k;
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / L2)) : 0;
    best = Math.min(best, Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)));
  }
  return best;
}

/** Points every stepM meters along a polyline (for overlap measures). */
function resample(coords, stepM) {
  const out = [];
  if (!coords.length) return out;
  out.push(coords[0]);
  let carry = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i];
    const d = hav(a, b);
    let s = stepM - carry;
    while (s <= d) {
      const t = s / d;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      s += stepM;
    }
    carry = d - (s - stepM);
  }
  return out;
}

/**
 * Compare a suggested line with the current one.
 * shared: share of the suggestion that runs along the current route (within tolM).
 * kept: share of the current route that the suggestion still covers.
 */
export function compareLines(base, sugg, tolM = 40) {
  const baseKm = lengthM(base) / 1000, newKm = lengthM(sugg) / 1000;
  if (base.length < 2 || sugg.length < 2) return { baseKm, newKm, shared: 0, kept: 0 };
  const sb = simplify(base, 3), ss = simplify(sugg, 3);
  const frac = (pts, line) => {
    const rs = resample(pts, 25);
    return rs.length ? rs.filter((p) => distToLine(p, line) <= tolM).length / rs.length : 0;
  };
  return { baseKm, newKm, shared: frac(ss, sb), kept: frac(sb, ss) };
}

// ---------------------------------------------------------------- suggestion objects
export function newId(rand = Math.random) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = 's-';
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const b = crypto.getRandomValues(new Uint8Array(10));
    for (const x of b) s += abc[x % abc.length];
  } else {
    for (let i = 0; i < 10; i++) s += abc[Math.floor(rand() * abc.length)];
  }
  return s;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
export const cleanText = (v) => (typeof v === 'string' ? v.replace(CONTROL, '').trim() : '');

export function makeSuggestion(fields, now = new Date()) {
  return {
    type: SUGGESTION_TYPE,
    v: SUGGESTION_V,
    id: fields.id || newId(),
    created: fields.created || now.toISOString(),
    kind: fields.kind,
    routeId: fields.routeId == null ? null : String(fields.routeId),
    dataVersion: fields.dataVersion || '',
    code: cleanText(fields.code),
    name: cleanText(fields.name),
    company: cleanText(fields.company),
    loop: !!fields.loop,
    comment: cleanText(fields.comment),
    coords: fields.kind === 'gone' ? [] : (fields.coords || []).map((p) => [Number(p[0]), Number(p[1])]),
  };
}

/** Returns a list of problems in Spanish (empty when valid). routeIds: Set of known ids, optional. */
export function validateSuggestion(s, routeIds) {
  const errs = [];
  if (!s || typeof s !== 'object') return ['No es una sugerencia de Cupo.'];
  if (s.type !== SUGGESTION_TYPE || s.v !== SUGGESTION_V) errs.push('No es una sugerencia de Cupo (o es de otra versión).');
  if (typeof s.id !== 'string' || !/^s-[a-z0-9]{4,16}$/.test(s.id)) errs.push('Identificador inválido.');
  if (!KINDS.includes(s.kind)) errs.push('Tipo de sugerencia desconocido.');
  if (s.kind === 'fix' || s.kind === 'gone') {
    if (!s.routeId) errs.push('Falta la ruta a la que se refiere.');
    else if (routeIds && !routeIds.has(String(s.routeId))) errs.push(`La ruta ${s.routeId} no existe en Cupo.`);
  }
  if (s.kind === 'new' && !cleanText(s.name)) errs.push('Ponle un nombre a la ruta nueva.');
  for (const [k, max] of Object.entries(LIMITS)) {
    if (s[k] != null && typeof s[k] !== 'string') errs.push(`El campo ${k} debe ser texto.`);
    else if ((s[k] || '').length > max) errs.push(`El campo ${k} es muy largo (máximo ${max} caracteres).`);
  }
  if (s.kind === 'fix' || s.kind === 'new') {
    const c = s.coords;
    if (!Array.isArray(c) || c.length < 2) errs.push('Dibuja el recorrido: hacen falta al menos dos puntos.');
    else {
      if (c.length > MAX_POINTS) errs.push(`El recorrido tiene demasiados puntos (máximo ${MAX_POINTS}).`);
      const bad = c.some((p) => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])
        || p[0] < BBOX.s || p[0] > BBOX.n || p[1] < BBOX.w || p[1] > BBOX.e);
      if (bad) errs.push('Hay puntos fuera del área metropolitana de Bucaramanga.');
    }
  }
  return errs;
}

/** Suggestion -> compact payload for links (coords simplified and polyline-encoded). */
export function toPayload(s) {
  const { coords, ...rest } = s;
  const simp = coords && coords.length > 2 ? simplify(coords, SHARE_TOL_M) : coords || [];
  return b64urlEncode(JSON.stringify({ ...rest, poly: encodePolyline(simp) }));
}

export function fromPayload(payload) {
  const obj = JSON.parse(b64urlDecode(payload));
  if (!obj || typeof obj !== 'object') throw new Error('Enlace inválido');
  const coords = Array.isArray(obj.coords) ? obj.coords : typeof obj.poly === 'string' ? decodePolyline(obj.poly) : [];
  const { poly, ...rest } = obj;
  return { ...rest, coords };
}

export function suggestionLink(s, base) {
  const u = new URL(base);
  u.hash = `sug=${toPayload(s)}`;
  return u.toString();
}

/** Reads #sug=... from a location hash. Returns null when absent. Throws on a damaged link. */
export function suggestionFromHash(hash) {
  const m = /(?:^#|&)sug=([A-Za-z0-9_-]+)/.exec(hash || '');
  return m ? fromPayload(m[1]) : null;
}

/** Parse the contents of a .json file (full suggestion with coords, or a link). */
export function parseSuggestionText(text) {
  const t = String(text || '').trim();
  if (t.startsWith('{')) {
    const obj = JSON.parse(t);
    if (!Array.isArray(obj.coords) && typeof obj.poly === 'string') obj.coords = decodePolyline(obj.poly);
    delete obj.poly;
    return obj;
  }
  const s = suggestionFromHash(t.includes('#') ? t.slice(t.indexOf('#')) : `#sug=${t}`);
  if (!s) throw new Error('No encontramos una sugerencia en ese texto');
  return s;
}

// ---------------------------------------------------------------- Supabase rows (see supabase/schema.sql)

/** Suggestion -> row for public.suggestions. Only the columns visitors may insert; coords simplified. */
export function toRow(s) {
  const coords = s.kind === 'gone' ? [] : simplify(s.coords || [], SHARE_TOL_M).map(([a, b]) => [round5(a), round5(b)]);
  return {
    id: s.id,
    client_created: String(s.created || '').slice(0, 40),
    kind: s.kind,
    route_id: s.routeId == null ? null : String(s.routeId),
    data_version: String(s.dataVersion || '').slice(0, 40),
    code: s.code || '', name: s.name || '', company: s.company || '',
    loop: !!s.loop, comment: s.comment || '',
    coords,
  };
}
const round5 = (x) => Math.round(x * 1e5) / 1e5;

/** Row (from the admin table or accepted_suggestions()) -> suggestion object. */
export function rowToSuggestion(row) {
  return makeSuggestion({
    id: row.id, created: row.client_created || row.created_at, kind: row.kind, routeId: row.route_id,
    dataVersion: row.data_version, code: row.code, name: row.name, company: row.company,
    loop: row.loop, comment: row.comment, coords: Array.isArray(row.coords) ? row.coords : [],
  });
}

/** Ids of suggestions already merged into routes.json by tools/build_data.py. */
export function integratedIds(routes) {
  const ids = new Set();
  for (const r of routes) {
    if (r.suggestionId) ids.add(r.suggestionId);
    if (r.community && r.community.suggestionId) ids.add(r.community.suggestionId);
    if (r.gone && r.gone.suggestionId) ids.add(r.gone.suggestionId);
  }
  return ids;
}

const NEW_COLORS = ['#7C3AED', '#0E7490', '#B45309', '#BE185D', '#15803D'];

/**
 * Overlay accepted suggestions on the routes from routes.json, without mutating them.
 * Rows already merged into the data are skipped; later rows win over earlier ones for the same route.
 */
export function applyAccepted(routes, rows) {
  if (!Array.isArray(rows) || !rows.length) return { routes, applied: 0 };
  const done = integratedIds(routes);
  const out = routes.slice();
  const index = new Map(out.map((r, i) => [r.id, i]));
  let applied = 0;
  for (const row of rows) {
    if (!row || done.has(row.id) || !KINDS.includes(row.kind)) continue;
    const date = String(row.reviewed_at || '').slice(0, 10);
    const comment = typeof row.comment === 'string' ? row.comment : '';
    const coords = Array.isArray(row.coords) ? row.coords.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) : [];
    if (row.kind === 'new') {
      if (coords.length < 2 || !row.name) continue;
      const id = `S-${row.id.slice(2)}`;
      if (index.has(id)) continue;
      index.set(id, out.length);
      out.push({
        id, code: row.code || 'Nueva', name: row.name, company: row.company || null, terminal: null,
        signIda: null, signRegreso: null, itinerary: comment || null,
        lengthKm: Math.round(lengthM(coords) / 1000),
        freqPeak: null, freqValley: null, freqLow: null, firstDeparture: null, lastDeparture: null,
        integrated: false, color: NEW_COLORS[applied % NEW_COLORS.length], loop: !!row.loop,
        approx: true, sourceName: 'Comunidad', sourceDate: date, suggestionId: row.id,
        coords,
      });
      applied++;
      continue;
    }
    const i = index.get(String(row.route_id));
    if (i == null) continue;
    const r = { ...out[i] };
    if (row.kind === 'fix') {
      if (coords.length < 2) continue;
      r.coords = coords;
      r.loop = !!row.loop;
      r.lengthKm = Math.round(lengthM(coords) / 1000);
      r.community = { date, comment, suggestionId: row.id };
    } else {
      r.gone = { date, comment, suggestionId: row.id };
    }
    out[i] = r;
    applied++;
  }
  return { routes: out, applied };
}

// ---------------------------------------------------------------- simple editor: merge a drawn stretch into a route
/**
 * The user draws only the stretch that changed, in the direction the bus runs. Both ends on the
 * route (within tolM): the stretch replaces what lies between them. Only one end on the route:
 * the bus goes further, so the stretch is added there as an out-and-back. Returns
 * { mode: 'replace' | 'extend', coords } or null when neither end touches the route.
 */
export function spliceRoute(base, seg, loop = false, tolM = 200) {
  if (!base || base.length < 2 || !seg || seg.length < 2) return null;
  const cp = (a) => a.map((p) => [p[0], p[1]]);
  const near = (p) => {
    let bi = -1, bd = Infinity;
    base.forEach((q, k) => { const d = hav(p, q); if (d < bd) { bd = d; bi = k; } });
    return [bi, bd];
  };
  const [i, di] = near(seg[0]);
  const [j, dj] = near(seg[seg.length - 1]);
  if (di <= tolM && dj <= tolM) {
    if (i <= j) return { mode: 'replace', coords: [...cp(base.slice(0, i)), ...cp(seg), ...cp(base.slice(j + 1))] };
    if (loop) {
      // drawn across the start of a circular route: replace the end of the loop and its start
      const wrap = lengthM(base.slice(i)) + lengthM(base.slice(0, j + 1));
      if (wrap < lengthM(base.slice(j, i + 1))) return { mode: 'replace', coords: [...cp(base.slice(j + 1, i)), ...cp(seg)] };
    }
    const rev = cp(seg).reverse();
    return { mode: 'replace', coords: [...cp(base.slice(0, j)), ...rev, ...cp(base.slice(i + 1))] };
  }
  if (di <= tolM || dj <= tolM) {
    const s = di <= tolM ? cp(seg) : cp(seg).reverse();
    const k = di <= tolM ? i : j;
    return { mode: 'extend', coords: [...cp(base.slice(0, k + 1)), ...s, ...s.slice(0, -1).reverse(), ...cp(base.slice(k + 1))] };
  }
  return null;
}

// ---------------------------------------------------------------- template editor: the route itself is edited
/**
 * Vertex indices where the editor shows a draggable point: the first and last vertex, and one each
 * time the line has run at least spacingM since the previous one.
 */
export function handleIndices(coords, spacingM) {
  if (!coords || coords.length < 2) return [];
  const out = [0];
  let acc = 0;
  for (let k = 1; k < coords.length - 1; k++) {
    acc += hav(coords[k - 1], coords[k]);
    if (acc >= spacingM) { out.push(k); acc = 0; }
  }
  out.push(coords.length - 1);
  return out;
}

/** The handles around vertex k, not counting k itself: [previous, next] (the line ends at worst). */
export function handleWindow(handles, k) {
  let a = 0, b = handles.length ? handles[handles.length - 1] : 0;
  for (const i of handles) {
    if (i < k) a = i;
    else if (i > k) { b = i; break; }
  }
  return [a, b];
}

/** coords with everything strictly between vertices i and j replaced by mid. */
export function replaceBetween(coords, i, j, mid) {
  const cp = (a) => a.map((p) => [p[0], p[1]]);
  return [...cp(coords.slice(0, i + 1)), ...cp(mid), ...cp(coords.slice(j))];
}

/** Index of the vertex of coords nearest to p (meters, haversine). */
export function nearestVertex(coords, p) {
  let bi = -1, bd = Infinity;
  (coords || []).forEach((q, k) => { const d = hav(p, q); if (d < bd) { bd = d; bi = k; } });
  return { i: bi, d: bd };
}

/** True when two lines differ by more than a few meters anywhere (same vertex count and positions = unchanged). */
export function linesDiffer(a, b) {
  if (!a || !b || a.length !== b.length) return true;
  return a.some((p, k) => hav(p, b[k]) > 1);
}

/** Adds points so no segment is longer than stepM (the editor needs points to drag on long straight stretches). */
export function densify(coords, stepM) {
  if (!coords || coords.length < 2) return (coords || []).map((p) => [p[0], p[1]]);
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  const out = [[coords[0][0], coords[0][1]]];
  for (let k = 1; k < coords.length; k++) {
    const a = coords[k - 1], b = coords[k];
    const n = Math.floor(hav(a, b) / stepM);
    for (let s = 1; s <= n; s++) {
      const t = s / (n + 1);
      out.push([r6(a[0] + t * (b[0] - a[0])), r6(a[1] + t * (b[1] - a[1]))]);
    }
    out.push([b[0], b[1]]);
  }
  return out;
}

/** Removes there-and-back spikes from a path (a bus line never goes down a street just to come back the same way). */
export function removeSpurs(path, tolM = 8) {
  const out = [];
  for (const q of path || []) {
    if (out.length >= 2 && hav(out[out.length - 2], q) < tolM) { out.pop(); continue; }
    if (out.length && hav(out[out.length - 1], q) < 0.5) continue;
    out.push([q[0], q[1]]);
  }
  return out;
}
