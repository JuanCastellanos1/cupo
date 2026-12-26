# Cupo — planificador de rutas de bus del AMB (Bucaramanga)

> "Cupo" es lo que se pregunta al subir al bus. Tagline: **"Llega con menos buses."**

Static web app (no backend, no build step): HTML + CSS + vanilla JS (ES modules), Leaflet 1.9.4 from unpkg with SRI.
Serve locally with `py -3 -m http.server 8080` from `cupo/`.

## Data source
- `data/raw/amb_routes.json`: 45 routes scraped from https://www.amb.gov.co/rutas-publico-colectivo-complementario/
  Each: `{title, iframes, fields}`; fields keys: `CÓDIGO, RUTA, TERMINAL, EMPRESA, CARTEL DE RUTA IDA, CARTEL DE RUTA REGRESO, RECORRIDO, LONGITUD (Kms.), FRECUENCIA PICO, FRECUENCIA VALLE, FRECUENCIA VALLE|BAJA DEMANDA, PRIMER DESPACHO, PRIMER DESPACHO|BAJA DEMANDA, ULTIMO DESPACHO, ULTIMO DESPACHO|BAJA DEMANDA, NIVEL DE SERVICIO, CLASE` (some may be missing: handle gracefully). Two routes share code "28"; the one with CÓDIGO "28 A" is route **28A** (KML file `r_28A.kml`).
- `data/raw/kml/r_<code>.kml` (code without spaces, e.g. `r_1.kml`, `r_28A.kml`): Google My Maps export, one `<LineString>` per file, `<coordinates>` = `lng,lat,0` tuples. Most are closed loops (first≈last). Assume the coordinate order is the direction of travel.

> Lo que cambió después (mapa base, buscador, caminatas por puentes, costos) está en `README.md`, que manda sobre este documento.

## Output data: `data/routes.json` (built by `tools/build_data.py`, Python 3 stdlib only)
```json
{ "generated": "ISO date", "source": "AMB url",
  "routes": [ {
    "id": "7", "code": "7", "name": "Limoncito", "company": "COTRANDER", "terminal": "...",
    "signIda": "...", "signRegreso": "...", "itinerary": "ESTADIO – SERVIENTREGA – ...",
    "lengthKm": 23, "freqPeak": 6, "freqValley": 10, "freqLow": 30,
    "firstDeparture": "4:50 AM", "lastDeparture": "8:30 PM", "integrated": true,
    "color": "#hex", "loop": true,
    "coords": [[lat,lng], ...]   // simplified (Douglas-Peucker ~6 m), 5 decimals, travel order
  } ] }
```
- `name`: title-case of RUTA without the "(INTEGRADA)" suffix; `integrated` = title contains INTEGRADA.
- `color`: 45 distinct, readable on a light map (lightness 35–50%), deterministic (golden-angle hue).
- `loop`: distance first↔last < 150 m.

## Routing engine: `js/router.js` (pure ES module, no DOM; runs in browser and in Node ≥18 for tests)
Exports `buildNetwork(routes)` and `planTrips(network, origin{lat,lng}, dest{lat,lng}, opts)`.

Model (complementary buses stop on demand, so there are no official stops):
1. Resample each route polyline into virtual stops every ~120 m, storing cumulative distance `s` along the route. Spatial grid index (~250 m cells) over all stops.
2. Walking: distance = haversine × 1.25, speed 4.5 km/h. Max walk to/from a bus: 700 m; if no trip found, retry with 1200 m.
3. Bus: 17 km/h average. Wait time = frequency/2 (peak 6–9 and 17–20 h → freqPeak, otherwise freqValley; default 10 min). Use opts.now (Date) for time of day.
4. Riding is only forward along the travel direction: from stop i to stop j, distance = s[j]-s[i] if j>i, else (if loop) total - s[i] + s[j]. Reject rides > 3× straight-line distance + 2 km (avoid riding the whole loop around).
5. Transfers: walk ≤ 300 m between a stop of route A and a stop of route B. Precompute in buildNetwork, per ordered route pair, the transfer stop pairs (thin them: keep at most one pair per ~200 m of route A).
6. Search: direct (1 bus), 1 transfer (2 buses), 2 transfers (3 buses, only if fewer than 2 options found with ≤2 buses). For every route combination keep only its best (lowest total time) instance.
7. Result object per option:
```js
{ buses: 1|2|3, totalMin, walkMin, rideMin, waitMin, walkM,
  legs: [ {type:'walk', from:{lat,lng}, to:{lat,lng}, meters, minutes},
          {type:'bus', routeId, from:{lat,lng}, to:{lat,lng}, path:[[lat,lng]...], meters, minutes, waitMinutes},
          ... ] }
```
   `path` is the sliced polyline actually ridden (handle wrap-around on loops).
8. Ranking: return up to 5 options, deduped by route sequence. Sort by buses asc, then totalMin asc. Mark `tags`: `'fewest'` on the first option, `'fastest'` on the option with min totalMin (may be the same one). Drop an option with more buses unless it saves ≥ 10 min vs the best option with fewer buses.
9. Also return `walkOnly: {meters, minutes}`; if straight walk ≤ 1.2 km the UI suggests walking.
10. Must run in < 300 ms in the browser for any origin/destination in the AMB.

Tests: `tests/router.test.mjs` with `node --test` using the real `data/routes.json`: direct trip along a route returns 1 bus; a trip needing a transfer returns 2 buses; directionality respected; loop wrap-around path correct; performance check.

## UI (index.html, css/styles.css, js/app.js)
Spanish (Colombia), friendly, plain words ("Toma la ruta 7", "Bájate aquí", "Camina 4 min").

Identity:
- Wordmark "cupo" lowercase, heavy, with a small inline SVG mark: a rounded ticket/bus-stop sign shape with a route line and dot.
- Colors: `--green-900 #0B3D33`, `--green-700 #0F6B55` (primary), `--sun-400 #FFC629` (accent, bus yellow), `--ink #14211D`, `--paper #F7F5EF`, `--line #E2DED3`, walking gray `#6B7280`, origin `#0F6B55`, destination `#D64545`.
- Fonts (Google Fonts): "Bricolage Grotesque" (headings/numbers, 700–800) + "Atkinson Hyperlegible" (body, legibility).
- Rounded 14–18 px cards, soft shadows, big touch targets (≥ 44 px).

Layout:
- Mobile (<900 px): full-screen map; top floating search card (Origen / Destino inputs, swap button, "Mi ubicación" button); results in a bottom sheet with 3 snap states (peek / half / full), draggable handle, also toggle by tap.
- Desktop (≥900 px): left panel 400 px (logo, search, results / route list), map on the right.
- Tabs in the panel: "Cómo llegar" and "Rutas" (searchable list of the 45 routes; tap → draws route on map with arrows for direction + detail card: código, nombre, empresa, frecuencia, horario, carteles, recorrido).

Choosing places:
- Autocomplete via Nominatim `https://nominatim.openstreetmap.org/search?format=jsonv2&q=...&countrycodes=co&viewbox=-73.25,7.20,-72.98,6.92&bounded=1&limit=6&accept-language=es` — debounce 600 ms, min 3 chars, at most 1 request/second, abort stale requests, cache results. Show attribution "Búsqueda © OpenStreetMap".
- Plus a local quick list of popular places (UIS, Cabecera, Centro, Terminal de Transportes, Estadio Alfonso López, Megamall, Cacique, Parque Santander, Floridablanca parque, Piedecuesta parque, Girón parque, Hospital Universitario (HUS), Real de Minas, Provenza, Cañaveral) with hardcoded approximate coords, shown when input is focused and empty, and matched first while typing.
- "Usar mi ubicación" (geolocation) for origin; tapping/long-pressing on the map opens a small popup "Salir de aquí / Ir aquí". Markers are draggable and re-plan.
- Auto-plan when both are set.

Results:
- Each option card: big total minutes, chips of route codes in route color (→ arrows between), "1 bus" / "2 buses" label, walking minutes, tags "Menos buses" / "Más rápida". First option selected and drawn.
- Selected option expands to steps timeline: Camina X min (Y m) → Espera ~N min la ruta C (cartel: signIda) → Viaja ~M min → Bájate en el punto marcado → Transbordo… → Camina hasta tu destino. Show approximate street name for board/alight points via Nominatim reverse (only for selected option, throttled 1 req/s, cached) — fallback "punto marcado en el mapa".
- Map: walk legs gray dashed, bus legs solid in route color with white casing, numbered circle markers for boarding/alighting, fit bounds to trip.
- Empty/error states: no route found → suggest walking or moving the point; geolocation denied; outside AMB.
- If walkOnly ≤ 1.2 km, show a "Te queda cerca: camina N min" card on top.

Footer note (small): "Datos de rutas: Área Metropolitana de Bucaramanga (AMB). Tiempos aproximados." + link to the AMB page. Map tiles: CARTO Voyager (`https://{s}.basemaps.cartocdn.com/rapidlab/{z}/{x}/{y}{r}.png` → use `https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png`) with OSM + CARTO attribution.

Accessibility: labels on all inputs, aria-live on results, keyboard navigable autocomplete (combobox pattern), visible focus, contrast AA, `prefers-reduced-motion`.
No frameworks, no tracking, no API keys.
