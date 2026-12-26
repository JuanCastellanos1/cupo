// Geocoding client. Forward search (autocomplete): Photon (OSM, typo tolerant, POIs),
// falling back to Nominatim. Reverse geocoding: Nominatim.
// Politeness: Photon <= 2 req/s, Nominatim <= 1 req/s, abortable, cached.
import { norm } from './places.js';

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const PHOTON = 'https://photon.komoot.io/api/';
const BBOX = '-73.25,6.92,-72.98,7.20'; // minLon,minLat,maxLon,maxLat (Bucaramanga metro area)
const DEFAULT_BIAS = { lat: 7.11, lng: -73.11 };

const photonSlot = { next: 0, gap: 500 };
const nominatimSlot = { next: 0, gap: 1100 };

const searchCache = new Map();
const reverseCache = new Map();

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

/** Resolves when it is this request's turn (>= slot.gap ms after the previous one). */
function waitSlot(slot, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const now = Date.now();
    const at = Math.max(now, slot.next);
    slot.next = at + slot.gap;
    const onAbort = () => {
      clearTimeout(t);
      if (slot.next === at + slot.gap) slot.next = at; // give the slot back
      reject(abortError());
    };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, at - now);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function getCachedSearch(q) {
  return searchCache.get(norm(q));
}

// ---------------------------------------------------------------- categories
// icon keys (see dom.js): food shop health edu transport park home street bank church hotel office place
const CAT = {
  restaurante: ['Restaurante', 'food'],
  cafe: ['Café', 'food'],
  comida: ['Comida rápida', 'food'],
  bar: ['Bar', 'food'],
  tienda: ['Tienda', 'shop'],
  super: ['Supermercado / almacén', 'shop'],
  mall: ['Centro comercial', 'shop'],
  panaderia: ['Panadería', 'food'],
  farmacia: ['Farmacia', 'health'],
  hospital: ['Hospital', 'health'],
  clinica: ['Clínica', 'health'],
  colegio: ['Colegio', 'edu'],
  universidad: ['Universidad', 'edu'],
  banco: ['Banco', 'bank'],
  cajero: ['Cajero', 'bank'],
  iglesia: ['Iglesia', 'church'],
  parque: ['Parque', 'park'],
  hotel: ['Hotel', 'hotel'],
  parada: ['Parada de bus', 'transport'],
  estacion: ['Estación', 'transport'],
  terminal: ['Terminal', 'transport'],
  barrio: ['Barrio', 'home'],
  calle: ['Calle', 'street'],
  oficina: ['Oficina', 'office'],
  gobierno: ['Entidad pública', 'office'],
  deporte: ['Deporte', 'park'],
  parqueadero: ['Parqueadero', 'transport'],
  gasolinera: ['Gasolinera', 'transport'],
  mercado: ['Mercado', 'shop'],
  otro: ['Lugar', 'place'],
};

/** Map an OSM key/value pair to { category, icon } (Spanish label + icon key). */
export function categorize(key, value) {
  let c = 'otro';
  const v = value || '';
  switch (key) {
    case 'amenity':
      if (v === 'restaurant' || v === 'food_court') c = 'restaurante';
      else if (v === 'cafe') c = 'cafe';
      else if (v === 'fast_food') c = 'comida';
      else if (v === 'bar' || v === 'pub' || v === 'biergarten' || v === 'nightclub') c = 'bar';
      else if (v === 'pharmacy') c = 'farmacia';
      else if (v === 'hospital') c = 'hospital';
      else if (v === 'clinic' || v === 'doctors' || v === 'dentist') c = 'clinica';
      else if (v === 'school' || v === 'kindergarten' || v === 'college') c = 'colegio';
      else if (v === 'university') c = 'universidad';
      else if (v === 'bank') c = 'banco';
      else if (v === 'atm') c = 'cajero';
      else if (v === 'place_of_worship') c = 'iglesia';
      else if (v === 'bus_station') c = 'terminal';
      else if (v === 'parking' || v === 'parking_space' || v === 'parking_entrance') c = 'parqueadero';
      else if (v === 'fuel') c = 'gasolinera';
      else if (v === 'marketplace') c = 'mercado';
      else if (v === 'townhall' || v === 'police' || v === 'courthouse' || v === 'public_building') c = 'gobierno';
      break;
    case 'shop':
      if (v === 'bakery' || v === 'pastry') c = 'panaderia';
      else if (v === 'supermarket' || v === 'department_store' || v === 'convenience' || v === 'greengrocer' || v === 'butcher') c = 'super';
      else if (v === 'mall') c = 'mall';
      else if (v === 'chemist') c = 'farmacia';
      else c = 'tienda';
      break;
    case 'healthcare':
      c = v === 'hospital' ? 'hospital' : v === 'pharmacy' ? 'farmacia' : 'clinica';
      break;
    case 'building':
      if (v === 'hospital') c = 'hospital';
      else if (v === 'school' || v === 'kindergarten') c = 'colegio';
      else if (v === 'university') c = 'universidad';
      else if (v === 'church' || v === 'chapel' || v === 'cathedral') c = 'iglesia';
      else if (v === 'retail' || v === 'commercial' || v === 'supermarket') c = 'tienda';
      break;
    case 'tourism':
      if (v === 'hotel' || v === 'hostel' || v === 'motel' || v === 'guest_house' || v === 'apartment') c = 'hotel';
      else if (v === 'attraction' || v === 'museum' || v === 'viewpoint') c = 'parque';
      break;
    case 'leisure':
      c = v === 'park' || v === 'garden' || v === 'playground' || v === 'nature_reserve' ? 'parque' : 'deporte';
      break;
    case 'highway':
      c = v === 'bus_stop' ? 'parada' : v === 'services' || v === 'rest_area' || v === 'platform' ? 'otro' : 'calle';
      break;
    case 'public_transport':
    case 'railway':
      c = v === 'station' || v === 'stop_position' || v === 'platform' ? 'estacion' : 'parada';
      break;
    case 'place':
      c = v === 'house' || v === 'building' ? 'otro' : 'barrio';
      break;
    case 'landuse':
      c = v === 'residential' || v === 'neighbourhood' ? 'barrio' : v === 'retail' || v === 'commercial' ? 'tienda' : 'otro';
      break;
    case 'boundary':
      c = 'barrio';
      break;
    case 'office':
      c = 'oficina';
      break;
    default:
  }
  return { category: CAT[c][0], icon: CAT[c][1] };
}

function nominatimCategory(r) {
  return categorize(r.category === 'place' && r.type === 'neighbourhood' ? 'place' : r.category, r.type);
}

// ---------------------------------------------------------------- Photon
function joinStreet(p) {
  const street = (p.street || '').trim();
  const num = (p.housenumber || '').trim();
  return street ? (num ? `${street} ${num}` : street) : '';
}

function areaOf(p) {
  // `district` is usually a "Comuna ..." administrative zone; `locality` is the barrio.
  return (p.locality || p.district || '').trim();
}

function photonSub(p, category, name) {
  const nameN = norm(name);
  const parts = [];
  const push = (s) => {
    const t = String(s || '').trim();
    if (!t) return;
    const n = norm(t);
    if (!n || n === nameN || parts.some((x) => norm(x) === n)) return;
    parts.push(t);
  };
  push(category);
  push(joinStreet(p));
  push(areaOf(p));
  push(p.city || p.county);
  return parts.join(' · ');
}

const isLanduse = (f) => f.properties.osm_key === 'landuse' || f.properties.osm_key === 'boundary';

function dedupe(items) {
  const out = [];
  for (const it of items) {
    const i = out.findIndex((o) => o.nameKey === it.nameKey && approxMeters(o, it) < 80);
    if (i < 0) out.push(it);
    else if (out[i].landuse && !it.landuse) out[i] = it;
  }
  return out;
}

function approxMeters(a, b) {
  const dy = (a.lat - b.lat) * 110574;
  const dx = (a.lng - b.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

function photonResults(json) {
  const items = [];
  for (const f of (json && json.features) || []) {
    const p = f.properties || {};
    const c = f.geometry && f.geometry.coordinates;
    if (!c || c.length < 2) continue;
    const name = (p.name || joinStreet(p) || '').trim();
    if (!name) continue;
    const { category, icon } = categorize(p.osm_key, p.osm_value);
    items.push({
      id: `photon-${p.osm_type || ''}${p.osm_id || items.length}`,
      label: name,
      name,
      sub: photonSub(p, category, name),
      lat: c[1],
      lng: c[0],
      category,
      icon,
      nameKey: norm(name),
      landuse: isLanduse(f),
    });
  }
  return dedupe(items).map(({ nameKey, landuse, ...rest }) => rest);
}

async function searchPhoton(q, signal, bias) {
  await waitSlot(photonSlot, signal);
  const params = new URLSearchParams({
    q,
    lat: String(bias.lat),
    lon: String(bias.lng),
    limit: '25',
    lang: 'default',
    bbox: BBOX,
  });
  const res = await fetch(`${PHOTON}?${params}`, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Photon ' + res.status);
  return photonResults(await res.json());
}

// ---------------------------------------------------------------- Nominatim fallback
function cleanParts(display) {
  return String(display || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/^\d+$/.test(s) && s !== 'Colombia');
}

async function searchNominatim(q, signal) {
  await waitSlot(nominatimSlot, signal);
  const params = new URLSearchParams({
    format: 'jsonv2',
    q,
    countrycodes: 'co',
    viewbox: '-73.25,7.20,-72.98,6.92',
    bounded: '1',
    limit: '15',
    'accept-language': 'es',
  });
  const res = await fetch(`${NOMINATIM}/search?${params}`, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Nominatim ' + res.status);
  const data = await res.json();
  const seen = new Set();
  const out = [];
  for (const r of data) {
    const parts = cleanParts(r.display_name);
    const title = (r.name && r.name.trim()) || parts[0];
    if (!title) continue;
    const { category, icon } = nominatimCategory(r);
    const sub = [category, ...parts.filter((p) => p !== title).slice(0, 3)].join(' · ');
    const id = `${title}|${sub}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id: 'osm-' + r.place_id, label: title, name: title, sub, lat: parseFloat(r.lat), lng: parseFloat(r.lon), category, icon });
  }
  return out;
}

/**
 * Search places for the autocomplete. `bias` = {lat,lng} (e.g. map center) to rank nearby results first.
 * Uses Photon; if it fails (network error or non-200) falls back to Nominatim.
 */
export async function searchPlaces(q, signal, bias) {
  const key = norm(q);
  if (searchCache.has(key)) return searchCache.get(key);
  const b = bias && Number.isFinite(bias.lat) && Number.isFinite(bias.lng) ? bias : DEFAULT_BIAS;
  let out;
  try {
    out = await searchPhoton(q, signal, b);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    out = await searchNominatim(q, signal);
  }
  searchCache.set(key, out);
  return out;
}

/** Short street description for a point, or null if unknown. */
export async function reverseStreet(lat, lng, signal) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (reverseCache.has(key)) return reverseCache.get(key);
  await waitSlot(nominatimSlot, signal);
  try {
    const params = new URLSearchParams({
      format: 'jsonv2', lat: String(lat), lon: String(lng), zoom: '17', addressdetails: '1', 'accept-language': 'es',
    });
    const res = await fetch(`${NOMINATIM}/reverse?${params}`, { signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('Nominatim ' + res.status);
    const j = await res.json();
    const a = j.address || {};
    const road = a.road || a.pedestrian || a.footway || a.path || a.residential || a.cycleway;
    const area = a.neighbourhood || a.suburb || a.quarter || a.city_district;
    const text = road ? (area ? `${road} (${area})` : road) : (area || null);
    reverseCache.set(key, text);
    return text;
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return null;
  }
}
