// Base map: a plain, Maps-like vector style over OpenFreeMap tiles (free, no key; openfreemap.org).
// Few colors and few labels, so the trip is what stands out. If WebGL or the library fails, the classic
// OpenStreetMap image tiles are used instead: there is always a map.
const LIBS = {
  js: ['https://unpkg.com/maplibre-gl@5.24.2/dist/maplibre-gl.js', 'sha256-6ZgdNFWrBbxJPxG37BYUjURFM1ci3B9I7/uKvM+Jbbk='],
  css: ['https://unpkg.com/maplibre-gl@5.24.2/dist/maplibre-gl.css', 'sha256-qx5w1Z7EBGW65+cDDaLzzPKBM/1QLmK9WY7vut/XpzI='],
  leaflet: ['https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.1.4/leaflet-maplibre-gl.js', 'sha256-Hmz4yz61/ZCYeaob82o4P7UGyaWy27+rq85lopTdH8s='],
};
const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>';
const OFM = '<a href="https://openfreemap.org" target="_blank" rel="noopener noreferrer">OpenFreeMap</a>';

const C = {
  land: '#F7F6F3', built: '#F1F0EC', park: '#D5EEDB', wood: '#E0F0E1', water: '#A9D9EE', school: '#EFEBE3', health: '#FBE9E9',
  road: '#DDE2E7', mid: '#CFD7DF', main: '#BCC8D4', fast: '#9FB1C4', path: '#CBD2D8', bridge: '#2A8C74', building: '#EAE8E3',
  text: '#5B6670', strong: '#2F3A42', halo: '#FFFFFF', green: '#2F7A4B', blue: '#2B7A9B',
};

const w = (...stops) => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops];
const isClass = (...c) => ['match', ['get', 'class'], c, true, false];
const line = (id, filter, color, width, extra = {}) => ({
  id, type: 'line', source: 'omt', 'source-layer': 'transportation', filter,
  layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': width }, ...extra,
});
const fill = (id, layer, color, filter, extra = {}) => ({
  id, type: 'fill', source: 'omt', 'source-layer': layer, ...(filter ? { filter } : {}), paint: { 'fill-color': color }, ...extra,
});
const NAME = ['coalesce', ['get', 'name:es'], ['get', 'name']];
const label = (id, layer, filter, minzoom, size, color, extra = {}, bold = false) => ({
  id, type: 'symbol', source: 'omt', 'source-layer': layer, minzoom, filter,
  layout: { 'text-field': NAME, 'text-font': [bold ? 'Noto Sans Bold' : 'Noto Sans Regular'], 'text-size': size, 'text-max-width': 8, 'text-padding': 6, ...extra },
  paint: { 'text-color': color, 'text-halo-color': C.halo, 'text-halo-width': 1.6 },
});

export const STYLE = {
  version: 8,
  sources: { omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' } },
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  layers: [
    { id: 'land', type: 'background', paint: { 'background-color': C.land } },
    fill('built', 'landuse', C.built, isClass('residential', 'suburb', 'neighbourhood')),
    fill('wood', 'landcover', C.wood, isClass('wood')),
    fill('school', 'landuse', C.school, isClass('school', 'university', 'college'), { minzoom: 13 }),
    fill('health', 'landuse', C.health, isClass('hospital'), { minzoom: 13 }),
    fill('park', 'park', C.park, null),
    fill('green', 'landcover', C.park, ['match', ['get', 'subclass'], ['park', 'garden', 'golf_course', 'recreation_ground', 'pitch'], true, false]),
    fill('pitch', 'landuse', C.park, isClass('pitch', 'stadium', 'track')),
    fill('water', 'water', C.water, null),
    { id: 'river', type: 'line', source: 'omt', 'source-layer': 'waterway', filter: isClass('river', 'stream', 'canal'), minzoom: 11,
      paint: { 'line-color': C.water, 'line-width': w(11, ['match', ['get', 'class'], 'river', 1.2, 0.3], 18, ['match', ['get', 'class'], 'river', 9, 3]) } },
    fill('building', 'building', C.building, null, { minzoom: 15.5 }),
    line('path', ['all', isClass('path'), ['!=', ['get', 'brunnel'], 'bridge']], C.path, w(15, 0.8, 19, 4), { minzoom: 15 }),
    line('minor', isClass('minor', 'service'), C.road, w(12, 0.5, 14, 1.6, 16, 4.5, 19, 20), { minzoom: 12 }),
    line('mid', isClass('tertiary', 'secondary'), C.mid, w(10, 0.6, 13, 2.2, 16, 6.5, 19, 26), { minzoom: 10 }),
    line('main', isClass('primary'), C.main, w(9, 0.8, 13, 2.8, 16, 7.5, 19, 28)),
    line('fast', isClass('trunk', 'motorway'), C.fast, w(8, 1, 13, 3, 16, 7.5, 19, 28)),
    line('footbridge-edge', ['all', isClass('path'), ['==', ['get', 'brunnel'], 'bridge']], '#FFFFFF', w(15, 4, 19, 14), { minzoom: 15 }),
    line('footbridge', ['all', isClass('path'), ['==', ['get', 'brunnel'], 'bridge']], C.bridge, w(15, 1.8, 19, 8), { minzoom: 15 }),
    label('road-minor', 'transportation_name', isClass('minor', 'service'), 15.3, 11.5, C.text, { 'symbol-placement': 'line', 'symbol-spacing': 320 }),
    label('road-main', 'transportation_name', isClass('trunk', 'primary', 'secondary', 'tertiary', 'motorway'), 13.2, 12, C.strong, { 'symbol-placement': 'line', 'symbol-spacing': 420 }),
    label('water-name', 'waterway', isClass('river'), 13, 11.5, C.blue, { 'symbol-placement': 'line' }),
    label('poi-park', 'poi', ['all', isClass('park', 'stadium', 'garden'), ['<=', ['get', 'rank'], 25]], 14.5, 11.5, C.green),
    label('poi', 'poi', ['all', isClass('hospital', 'college', 'shop', 'bus', 'town_hall', 'museum', 'grocery', 'library'), ['<=', ['get', 'rank'], 14]], 15.8, 11.5, C.text),
    label('barrio', 'place', isClass('neighbourhood', 'quarter'), 14, 12, C.text),
    label('suburb', 'place', isClass('suburb', 'village', 'hamlet'), 12.4, 13, C.text, {}, true),
    label('town', 'place', isClass('town', 'city'), 6, w(8, 13, 13, 18), C.strong, {}, true),
  ],
};

function add(tag, props) {
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement(tag), props, { crossOrigin: 'anonymous', onload: resolve, onerror: () => reject(new Error('No cargó ' + (props.src || props.href))) });
    document.head.appendChild(el);
  });
}

function hasWebgl() {
  try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; }
}

async function vector(map) {
  if (!hasWebgl()) throw new Error('sin WebGL2');
  await Promise.all([
    add('link', { rel: 'stylesheet', href: LIBS.css[0], integrity: LIBS.css[1] }),
    add('script', { src: LIBS.js[0], integrity: LIBS.js[1] }),
  ]);
  await add('script', { src: LIBS.leaflet[0], integrity: LIBS.leaflet[1] });
  const layer = L.maplibreGL({ style: STYLE, attributionControl: false }).addTo(map);
  map.attributionControl.addAttribution(`${OFM} ${OSM}`);
  return layer;
}

function raster(map) {
  const box = map.getContainer();
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: OSM, keepBuffer: 4 }).addTo(map);
  // on slow connections the new streets take a moment: say so instead of showing a blurry, frozen-looking map
  let timer = 0;
  tiles.on('loading', () => { clearTimeout(timer); timer = setTimeout(() => box.classList.add('is-loading-tiles'), 400); });
  tiles.on('load', () => { clearTimeout(timer); box.classList.remove('is-loading-tiles'); });
}

export function addBasemap(map) {
  vector(map).catch((e) => {
    console.warn('Mapa simple no disponible, se usa el de imágenes:', e.message);
    raster(map);
  });
}
