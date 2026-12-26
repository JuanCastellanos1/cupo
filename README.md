# Cupo · Llega con menos buses

Planificador de viajes en bus para el Área Metropolitana de Bucaramanga (Bucaramanga, Floridablanca, Girón, Piedecuesta).
Escribe de dónde sales y a dónde vas: Cupo te muestra primero el viaje con menos buses y luego el más rápido.

## Correr en local
```
py -3 -m http.server 8080
```
Abrir http://localhost:8080 (necesita servidor: no funciona abriendo el archivo directo).

## Datos
- Fuente: https://www.amb.gov.co/rutas-publico-colectivo-complementario/ (45 rutas).
- El trazado de cada ruta sale del mapa de Google My Maps embebido en esa página (export KML) → `data/raw/kml/`.
- Rutas SITME (Sistema Integrado de Transporte Metropolitano): hoy en el AMB solo operan el bus urbano (colectivo, datos del AMB) y el SITME, que reemplazó la operación de Metrolínea (Metrolínea S.A. sigue como ente gestor). El SITME no publica trazados (el visor de rutas de su web no carga datos). `data/raw/sitme.json` guarda el recorrido oficial publicado y puntos de referencia; `py -3 tools/build_sitme.py [--fetch]` une esos puntos por la red vial de OSM respetando sentidos viales → `data/raw/sitme_traces.json`. En la app salen como «SITME · Trazado aproximado» con enlace a la fuente.
- Rutas y tramos extra trazados desde sus paradas (F1, F2, P1, P2, P3, P8, P10, P14, P18, P19, 21A; extensiones de la 17 y la 36): los puntos de referencia y el trazador viven en `privado/rutas_extra/` (fuera de git); salen como «Trazado aproximado».
- Sugerencias de la comunidad (`docs/PLAN_SUGERENCIAS.md`): en la app, «Reportar un error» (detalle de una ruta) o «Falta una ruta» (pestaña Rutas) abre un flujo de tres pasos: qué pasa → tocar el mapa (el trazo sigue las calles; en una corrección solo se dibuja el tramo que cambió y `spliceRoute` lo une a la ruta) → una frase y Enviar. Si el envío falla, queda un enlace `#sug=…` para mandarlo a mano. Para aplicarla: `py -3 tools/apply_suggestion.py <archivo o enlace>` (guarda en `data/raw/community.json`; `--list`, `--remove <id>`, `--dry-run`, `--force`) y luego `build_data.py`. Con Supabase configurado (`docs/SUPABASE.md`, `supabase/schema.sql`, claves públicas en `js/config.js`) las sugerencias llegan solas, se revisan en `admin.html` (login con Google; solo cuentas en `private.admins`) y las aceptadas se ven en la app al instante; `py -3 tools/pull_accepted.py` las integra en los datos.
- Regenerar `data/routes.json` (45 rutas AMB + SITME + rutas extra + comunidad; necesita `privado/rutas_extra/`): `py -3 tools/build_data.py`
- Red peatonal `data/walk.json` (OpenStreetMap, ODbL): `py -3 tools/build_walk.py --fetch` (descarga de Overpass; sin `--fetch` reusa `data/raw/osm/walk.json`, que no se versiona). Las caminatas se miden y dibujan por calles, andenes, escaleras y puentes; si no carga, se estiman en línea recta.
  - Cada tramo lleva un tipo (tabla al inicio de `tools/build_walk.py`, costos en `js/walk.js`): calle, andén, cruce, puente peatonal, subterráneo, escaleras, sendero, portería, berma de vía rápida o no caminable. La ruta elige el menor esfuerzo, no solo los menos metros.
  - Las autopistas no se cruzan a pie salvo por puente peatonal, subterráneo, cruce marcado o semáforo. Si no hay paso, la caminata no se ofrece.
- Buscador `data/places.json` (unos 4.100 lugares de OpenStreetMap): `py -3 tools/build_places.py`. Funciona sin conexión y se completa con Photon/Nominatim.
- Tarifas `data/fares.json`: **revisar cada enero** (hoy, 2026: corta $3.000, larga $3.600). Ahí también están la lista de rutas largas y la fuente. Lo no confirmado se marca en la app.

## Pruebas del motor de rutas
```
node --test
```

## Estructura
- `index.html`, `css/styles.css`
- `js/app.js` (UI), `js/router.js` (motor de rutas, sin DOM), `js/walk.js` (red peatonal: snapping + Dijkstra), `js/mapview.js` (Leaflet), `js/basemap.js` (mapa simple: MapLibre + OpenFreeMap; si no carga, imágenes de OSM), `js/localsearch.js` (buscador local), `js/fares.js` (costo y horario de servicio), `js/trip.js` (avisos de caminata y enlace `#viaje=`), `js/combobox.js`, `js/geocode.js` (Photon + Nominatim), `js/address.js` + `data/streets.json` (direcciones colombianas; `tools/build_streets.py`), `js/places.js`, `js/sheet.js`, `js/dom.js`
- `SPEC.md`: especificación completa.

## Limitaciones
- Las rutas complementarias paran a demanda: no hay paraderos oficiales, se usan puntos cada ~120 m sobre el trazado.
- Tiempos aproximados (bus 17 km/h, caminar 4,5 km/h sin contar pendientes, espera = mitad de la frecuencia publicada).
- Las caminatas dependen de qué tan completo esté OpenStreetMap: un sendero que no esté mapeado no se usa, y un puente cerrado o sin mapear tampoco se conoce. No hay datos de pendientes ni de seguridad.
- Costos estimados: cada bus cobra su pasaje; no se asumen descuentos por transbordo. Las tarifas del SITME y de las rutas sin lista oficial son una suposición.
- Se asume que el orden del trazado KML es el sentido de circulación.
- Del SITME solo están P16N y P16S (las únicas vigentes con recorrido calle por calle publicado). PTB y PTN se retiraron el 31-may-2026 (Vanguardia). Las P1, P2, P3, P8, P10, P14, P18 y P19 no tienen recorrido oficial publicado: se dibujan aproximadas desde sus paradas. RD27 también es aproximada. Sigue ausente RD15.
