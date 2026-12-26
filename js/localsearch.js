// Search over data/places.json (about 4,000 named places of the AMB, built by tools/build_places.py).
// Instant and offline: names, brands, barrios, streets and kinds of place ("droguería", "cajero"), with typos.
// Pure module except loadPlaces().
import { norm } from './places.js';
import { categorize } from './geocode.js';

const STOP = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'en', 'y', 'a', 'al', 'un', 'una']);

// what people type -> OSM categories. Words are already normalised (no accents)
const KINDS = [
  [['supermercado', 'mercado', 'super', 'almacen'], /^shop=(supermarket|department_store|convenience|wholesale)|^amenity=marketplace/],
  [['hospital', 'clinica', 'urgencias', 'eps', 'ips', 'salud', 'medico'], /^amenity=(hospital|clinic|doctors)|^healthcare=/],
  [['drogueria', 'farmacia'], /^amenity=pharmacy|^shop=chemist/],
  [['banco', 'cajero'], /^amenity=(bank|atm)/],
  [['restaurante', 'comida', 'almuerzo'], /^amenity=(restaurant|fast_food|food_court)/],
  [['cafe', 'cafeteria', 'tinto'], /^amenity=cafe|^shop=coffee/],
  [['panaderia', 'pasteleria'], /^shop=(bakery|pastry)/],
  [['bar', 'discoteca'], /^amenity=(bar|pub|nightclub)/],
  [['colegio', 'escuela', 'instituto', 'jardin'], /^amenity=(school|kindergarten|college)/],
  [['universidad'], /^amenity=university|^building=university/],
  [['parque', 'plaza'], /^leisure=(park|garden|playground)|^place=square/],
  [['cancha', 'polideportivo', 'gimnasio', 'gym', 'estadio'], /^leisure=(pitch|sports_centre|fitness_centre|stadium)/],
  [['iglesia', 'parroquia', 'templo', 'capilla'], /^amenity=place_of_worship/],
  [['hotel', 'hostal', 'motel'], /^tourism=(hotel|hostel|motel|guest_house|apartment)/],
  [['gasolinera', 'gasolina', 'eds', 'terpel'], /^amenity=fuel/],
  [['terminal', 'estacion', 'portal'], /^amenity=bus_station|^public_transport=station/],
  [['centro', 'comercial', 'mall', 'cc'], /^shop=mall/],
  [['barrio', 'urbanizacion', 'conjunto', 'sector'], /^place=(neighbourhood|suburb|quarter|locality)|^landuse=residential/],
  [['policia', 'cai', 'estacion'], /^amenity=police/],
  [['alcaldia', 'notaria', 'juzgado', 'gobernacion'], /^amenity=(townhall|courthouse)|^office=(government|notary)/],
  [['museo', 'teatro', 'cine', 'biblioteca'], /^tourism=museum|^amenity=(theatre|cinema|library|arts_centre)/],
  [['ferreteria'], /^shop=(hardware|doityourself)/],
  [['ropa', 'zapatos'], /^shop=(clothes|shoes)/],
  [['veterinaria', 'mascotas'], /^amenity=veterinary|^shop=pet/],
];

// malls and barrios are written with roman numerals ("Cabecera V Etapa") and said with words
const ROMAN = { primera: 'i', segunda: 'ii', tercera: 'iii', cuarta: 'iv', quinta: 'v', 1: 'i', 2: 'ii', 3: 'iii', 4: 'iv', 5: 'v' };

export function decodePlaces(d) {
  const cats = d.cats.map((c) => {
    const [k, v] = c.split('=');
    const words = KINDS.filter(([, re]) => re.test(c)).flatMap(([w]) => w);
    return { ...categorize(k, v), words };
  });
  return d.items.map(([name, c, lat, lng, a, rank, extra = '', street = ''], i) => ({
    id: `loc-${i}`, name, label: name, cat: cats[c], lat: lat / 1e5, lng: lng / 1e5, area: d.areas[a], rank, street,
    key: norm(name), nameW: norm(name).split(' '), extraW: norm(`${extra} ${street}`).split(' ').filter(Boolean), areaW: norm(d.areas[a]).split(' '),
  }));
}

/** Edit distance (with swapped neighbours) capped at max+1. */
export function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let p2 = null;
  let p1 = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(p1[j] + 1, cur[j - 1] + 1, p1[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
      cur[j] = v;
      if (v < low) low = v;
    }
    if (low > max) return max + 1;
    p2 = p1; p1 = cur;
  }
  return p1[b.length];
}

/** How well a typed word matches a list of words: 0 exact, 1 start, 2 inside, 3+ typo; Infinity = no. */
function wordScore(t, words, typos) {
  let best = Infinity;
  for (const w of words) {
    if (w === t) return 0;
    if (w.startsWith(t)) best = Math.min(best, 1);
    else if (t.length >= 4 && w.includes(t)) best = Math.min(best, 2);
    else if (typos && t.length >= 4 && best > 3 && w.length >= 4) {
      const max = t.length >= 8 ? 2 : 1;
      const d = editDistance(t, w, max);
      if (d <= max) best = Math.min(best, 2.5 + d);
      // still typing: compare with the start of the word too
      else if (w.length > t.length && t.length >= 5 && editDistance(t, w.slice(0, t.length), 1) <= 1) best = Math.min(best, 4);
    }
  }
  return best;
}

export function kmBetween(a, b) {
  return Math.hypot((a.lat - b.lat) * 110.574, (a.lng - b.lng) * 110.47);
}

/**
 * Best places for a query, best first. bias {lat,lng}: nearer places win ties (and lead when you ask for a
 * kind of place, like "cajero").
 */
export function searchLocal(places, query, { bias = null, limit = 30 } = {}) {
  const q = norm(query);
  if (q.length < 2 || !places) return [];
  let tokens = q.split(' ').filter((t) => !STOP.has(t));
  if (!tokens.length) tokens = q.split(' ');
  const plural = (t) => (t.length > 4 ? [t, t.replace(/es$/, ''), t.replace(/s$/, '')] : [t]);
  const run = (typos) => {
    const hits = [];
    for (const p of places) {
      let score = 0;
      let named = false;
      let byKind = 0;
      for (const t of tokens) {
        const n = Math.min(wordScore(t, p.nameW, typos), ROMAN[t] && p.nameW.includes(ROMAN[t]) ? 0.5 : Infinity);
        const x = wordScore(t, p.extraW, false) + 1.5;
        const kind = plural(t).some((s) => s.length >= 2 && p.cat.words.some((w) => w === s || (s.length >= 4 && w.startsWith(s)))) ? 2 : Infinity;
        const a = wordScore(t, p.areaW, false) + 3;
        const s = Math.min(n, x, kind, a);
        if (s === Infinity) { score = Infinity; break; }
        if (s !== a) named = true;
        if (s === kind && s < n) byKind++;
        score += s;
      }
      if (score === Infinity || !named) continue;
      if (p.key === q) score -= 3;
      else if (p.key.startsWith(q)) score -= 1.5;
      score += p.rank * 0.5 + Math.min(p.nameW.length, 8) * 0.05;
      if (bias) score += Math.min(kmBetween(p, bias), 15) * (byKind ? 0.5 : 0.12);
      hits.push([score, p]);
    }
    return hits;
  };
  let hits = run(false);
  if (hits.length < 4) {
    const seen = new Set(hits.map((h) => h[1].id));
    hits = hits.concat(run(true).filter((h) => !seen.has(h[1].id)));
  }
  hits.sort((a, b) => a[0] - b[0]);
  return hits.slice(0, limit).map(([, p]) => ({
    id: p.id, label: p.name, name: p.name, lat: p.lat, lng: p.lng, icon: p.cat.icon,
    sub: [p.cat.category, p.street, p.area].filter(Boolean).join(' · '),
  }));
}

/** Joins lists of results, dropping the same place seen twice (same name closer than 250 m). Order is kept. */
export function mergeResults(...lists) {
  const out = [];
  for (const r of lists.flat()) {
    const k = norm(r.name || r.label);
    if (!out.some((o) => o.k === k && kmBetween(o.r, r) < 0.25)) out.push({ k, r });
  }
  return out.map((o) => o.r);
}

let promise = null;
/** Browser only: loads the index once, the first time the search box is used. */
export function loadPlaces() {
  if (!promise) {
    promise = fetch(new URL('../data/places.json', import.meta.url))
      .then((r) => { if (!r.ok) throw new Error('places ' + r.status); return r.json(); })
      .then(decodePlaces)
      .catch((e) => { promise = null; throw e; });
  }
  return promise;
}
