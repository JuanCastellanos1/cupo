// Colombian street addresses ("Calle 45 # 27-10"): parser + intersection lookup.
// Pure module (no DOM) so it can be tested in Node. Data: data/streets.json
// ({ "<Municipio>": { "C45|K27": [lat,lng] | [[lat,lng],...] } }, built by tools/build_streets.py).

const TYPES = {
  // letter: [display name, abbreviations]
  C: ['Calle', ['calle', 'clle', 'cll', 'cl', 'ac']],
  K: ['Carrera', ['carrera', 'kra', 'kr', 'cra', 'cr', 'ak', 'k']],
  T: ['Transversal', ['transversal', 'transv', 'trans', 'tr', 'tv']],
  D: ['Diagonal', ['diagonal', 'diag', 'dg']],
  V: ['Circunvalar', ['circunvalar', 'circ']],
};
const ABBR = new Map();
for (const [letter, [, abbrs]] of Object.entries(TYPES)) for (const a of abbrs) ABBR.set(a, letter);
const TYPE_ALT = [...ABBR.keys()].sort((a, b) => b.length - a.length).join('|');

// "ac" / "ak" already mean avenida calle / avenida carrera; "av <type>" is just a prefix.
// number [bis] [letter] [direction]; n/s/e/o are directions, not letter suffixes.
const DIR_ALT = 'norte|nte|sur|este|oeste|occidente|occ|oriente|oe|or|n|s|e|o';
const LETTER = '[a-df-mp-rt-z]';
const numTail = (guard) =>
  `(\\d{1,3})(?:\\s*(bis))?(?:\\s*(${LETTER})(?![a-z])(?=\\s*(?:${DIR_ALT})(?![a-z])|${guard}))?(?:\\s*(${DIR_ALT})(?![a-z])(?=${guard}))?`;
const MAIN_GUARD = '\\s*(?:#|-|\\d|con\\b|y\\b|x\\b|esquina|esq\\b|cruce|$)';
const CROSS_GUARD = '\\s*(?:-|\\d|$)';
const STREET_RE = new RegExp(`^(?:(?:av|avenida)\\s+)?(${TYPE_ALT})\\s*${numTail(MAIN_GUARD)}`);
const CROSS_NUM_RE = new RegExp(`^${numTail(CROSS_GUARD)}`);
const DIR_MAP = { norte: 'N', nte: 'N', n: 'N', sur: 'S', s: 'S', este: 'E', oriente: 'E', or: 'E', e: 'E', oeste: 'O', occidente: 'O', occ: 'O', oe: 'O', o: 'O' };
const DIR_NAME = { N: 'Norte', S: 'Sur', E: 'Este', O: 'Oeste' };
const dirOf = (w) => (w ? DIR_MAP[w] : '');
const MUNIS = [
  ['bucaramanga', 'Bucaramanga'],
  ['floridablanca', 'Floridablanca'],
  ['giron', 'Girón'],
  ['piedecuesta', 'Piedecuesta'],
];
export const MUNI_ORDER = ['Bucaramanga', 'Floridablanca', 'Girón', 'Piedecuesta'];

function clean(q) {
  return String(q || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[#№°º]/g, ' # ')
    .replace(/\b(?:nro|num|numero|no)\b\.?/g, ' # ')
    .replace(/\bn\b(?=\s*\d)/g, ' # ')
    .replace(/[.,;:]/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function suffixOf(bis, letter) {
  return (bis ? 'BIS' : '') + (letter ? letter.toUpperCase() : '');
}

/** "45" + "BISA" -> "45 Bis A"; "45" + "A" -> "45A". */
function fmtNum(num, suffix) {
  const m = /^(BIS)?([A-Z]?)$/.exec(suffix || '');
  if (!m) return num + suffix;
  return num + (m[1] ? ' Bis' : '') + (m[2] ? (m[1] ? ' ' : '') + m[2] : '');
}

/**
 * Parse a Colombian address / street query. Returns null when it does not look like one.
 * { type:'C', num:'45', suffix:'', main:'C45',
 *   cross: { num:'27', suffix:'', type:null|'K' } | null, house: 10 | null, muni: null|'Girón' }
 */
export function parseAddress(q) {
  const s = clean(q);
  const m = STREET_RE.exec(s);
  if (!m) return null;
  const type = ABBR.get(m[1]);
  const num = String(parseInt(m[2], 10));
  const suffix = suffixOf(m[3], m[4]);
  const dir = dirOf(m[5]);
  const out = { type, num, suffix, dir, main: `${type}${num}${suffix}${dir}`, cross: null, house: null, muni: null };
  let rest = s.slice(m[0].length).trim();

  const link = /^(?:con|y|esquina|esq|x|cruce|cruza)\s+(.*)$/.exec(rest);
  if (link) {
    const sm = STREET_RE.exec(link[1]);
    if (sm) {
      out.cross = { num: String(parseInt(sm[2], 10)), suffix: suffixOf(sm[3], sm[4]), dir: dirOf(sm[5]), type: ABBR.get(sm[1]) };
      rest = link[1].slice(sm[0].length).trim();
    }
  } else {
    const cm = CROSS_NUM_RE.exec(rest.replace(/^#\s*/, ''));
    if (cm) {
      out.cross = { num: String(parseInt(cm[1], 10)), suffix: suffixOf(cm[2], cm[3]), dir: dirOf(cm[4]), type: null };
      rest = rest.replace(/^#\s*/, '').slice(cm[0].length).trim();
      const hm = /^(?:-|\s)?\s*(\d{1,3})\b/.exec(rest);
      if (hm) {
        out.house = parseInt(hm[1], 10);
        rest = rest.slice(hm[0].length).trim();
      }
    }
  }
  for (const [needle, name] of MUNIS) if (rest.includes(needle)) out.muni = name;
  return out;
}

export function looksLikeAddress(q) {
  return parseAddress(q) !== null;
}

function streetLabel(type, num, suffix, dir) {
  return `${TYPES[type][0]} ${fmtNum(num, suffix)}${dir ? ' ' + DIR_NAME[dir] : ''}`;
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

function pointsOf(v) {
  if (!v) return [];
  return Array.isArray(v[0]) ? v : [v];
}

const R = 6371000;
export function distMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function crossTypes(parsed) {
  if (parsed.cross.type) return [parsed.cross.type];
  if (parsed.type === 'C') return ['K'];
  if (parsed.type === 'K') return ['C'];
  return ['C', 'K'];
}

/**
 * Candidates for a parsed address: up to 4 { lat, lng, label, sub, kind:'address' }.
 * House numbers are interpolated from the corner toward the next corner (cross number + 1).
 * Without a direction, the plain main street is tried first; if it has no match the
 * directional variants (N, S, E, O) of the main street are tried as separate candidates.
 */
export function lookupAddress(streetsData, parsed) {
  if (!streetsData || !parsed || !parsed.cross) return [];
  let munis = MUNI_ORDER.filter((m) => streetsData[m]);
  for (const m of Object.keys(streetsData)) if (!munis.includes(m)) munis.push(m);
  if (parsed.muni && munis.includes(parsed.muni)) munis = [parsed.muni, ...munis.filter((m) => m !== parsed.muni)];

  const out = [];
  const attempt = (dir) => {
    const main = `${parsed.type}${parsed.num}${parsed.suffix}${dir}`;
    const { cross } = parsed;
    for (const muni of munis) {
      const table = streetsData[muni];
      for (const ct of crossTypes(parsed)) {
        if (ct === parsed.type) continue;
        const crossKey = `${ct}${cross.num}${cross.suffix}${cross.dir || ''}`;
        for (const [lat, lng] of pointsOf(table[pairKey(main, crossKey)])) {
          let pt = { lat, lng };
          const mainLabel = streetLabel(parsed.type, parsed.num, parsed.suffix, dir);
          const crossLabel = fmtNum(cross.num, cross.suffix) + (cross.dir ? ' ' + DIR_NAME[cross.dir] : '');
          let label;
          if (parsed.house != null) {
            pt = interpolate(table, main, parsed, ct, { lat, lng }) || pt;
            label = `${mainLabel} # ${crossLabel}-${parsed.house}`;
          } else {
            label = `${mainLabel} con ${streetLabel(ct, cross.num, cross.suffix, cross.dir || '')}`;
          }
          if (out.some((o) => distMeters(o, pt) < 15 && o.label === label)) continue;
          out.push({ lat: pt.lat, lng: pt.lng, label, sub: muni, kind: 'address' });
          if (out.length >= 4) return;
        }
      }
    }
  };
  attempt(parsed.dir || '');
  if (!out.length && !parsed.dir) for (const d of ['N', 'S', 'E', 'O']) if (out.length < 4) attempt(d);
  return out;
}

function interpolate(table, main, parsed, ct, corner) {
  const { cross } = parsed;
  const cd = cross.dir || '';
  const n = parseInt(cross.num, 10);
  const nexts = cross.suffix ? [`${ct}${n + 1}${cd}`] : [`${ct}${n}A${cd}`, `${ct}${n + 1}${cd}`];
  let best = null;
  for (const nk of nexts) {
    for (const p of pointsOf(table[pairKey(main, nk)])) {
      const d = distMeters(corner, { lat: p[0], lng: p[1] });
      if (d >= 25 && d <= 350 && (!best || d < best.d)) best = { d, lat: p[0], lng: p[1] };
    }
    if (best) break;
  }
  if (!best) return null;
  const f = Math.min(parsed.house / 100, 0.9);
  return { lat: corner.lat + (best.lat - corner.lat) * f, lng: corner.lng + (best.lng - corner.lng) * f };
}

let streetsPromise = null;
/** Browser only: lazy-load data/streets.json the first time it is needed. */
export function loadStreets() {
  if (!streetsPromise) {
    streetsPromise = fetch(new URL('../data/streets.json', import.meta.url))
      .then((r) => {
        if (!r.ok) throw new Error('streets ' + r.status);
        return r.json();
      })
      .catch((e) => {
        streetsPromise = null;
        throw e;
      });
  }
  return streetsPromise;
}
