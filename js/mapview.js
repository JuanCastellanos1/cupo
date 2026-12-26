// Leaflet wrapper: base map, draggable origin/destination markers, trip and route drawing.
import { safeColor, textOn } from './dom.js';
import { addBasemap } from './basemap.js';

const WALK_COLOR = '#3F5B73';

export function createMapView({ el, onPick, onDragEnd, reduceMotion }) {
  const map = L.map(el, {
    center: [7.1193, -73.1227],
    zoom: 13,
    minZoom: 10,
    maxZoom: 19,
    zoomSnap: 0.25,            // fits a whole route tightly between the search card and the sheet
    zoomControl: true,
    attributionControl: true,
    // a fast flick used to throw the map kilometres away: cap the glide and let it stop sooner
    inertiaMaxSpeed: 900,
    inertiaDeceleration: 5000,
    maxBoundsViscosity: 1.0,   // hard edge once limits are set (see setLimits)
  });
  addBasemap(map);

  const overlay = L.layerGroup().addTo(map);
  const arrowGroup = L.layerGroup().addTo(map);
  let arrowSets = [];
  const markers = { origin: null, dest: null };

  // ---------- origin / destination markers ----------
  function pointIcon(kind) {
    return kind === 'origin'
      ? L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-origin"></span>', iconSize: [28, 28], iconAnchor: [14, 14] })
      : L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-dest"><i></i></span>', iconSize: [34, 44], iconAnchor: [17, 42] });
  }

  function setPoint(kind, pt) {
    if (!pt) {
      if (markers[kind]) { markers[kind].remove(); markers[kind] = null; }
      return;
    }
    if (markers[kind]) {
      markers[kind].setLatLng([pt.lat, pt.lng]);
      return;
    }
    const title = kind === 'origin' ? 'Origen. Arrástralo para moverlo.' : 'Destino. Arrástralo para moverlo.';
    const m = L.marker([pt.lat, pt.lng], {
      icon: pointIcon(kind), draggable: true, title, alt: title, zIndexOffset: 1000, autoPan: true,
    }).addTo(map);
    m.on('dragend', () => {
      const ll = m.getLatLng();
      onDragEnd(kind, { lat: ll.lat, lng: ll.lng });
    });
    markers[kind] = m;
  }

  // ---------- tap / long-press popup ----------
  function openPick(ll, label = '') {
    const node = document.createElement('div');
    node.className = 'pick';
    const title = document.createElement('p');
    title.className = 'pick-title';
    title.textContent = label || 'Este punto del mapa';
    if (label) title.classList.add('pick-title--name');
    const a = document.createElement('button');
    a.type = 'button';
    a.className = 'pick-btn pick-btn--from';
    a.textContent = 'Salir de aquí';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pick-btn pick-btn--to';
    b.textContent = 'Ir aquí';
    const choose = (kind) => () => {
      map.closePopup();
      onPick(kind, { lat: ll.lat, lng: ll.lng, label });
    };
    a.addEventListener('click', choose('origin'));
    b.addEventListener('click', choose('dest'));
    node.append(title, a, b);
    L.popup({ closeButton: false, className: 'pick-popup', offset: [0, -2], autoPanPadding: [20, 120] })
      .setLatLng(ll).setContent(node).openOn(map);
    setTimeout(() => a.focus({ preventScroll: true }), 0);
  }
  // ---------- search results as pins ----------
  const pins = L.layerGroup().addTo(map);
  function showPins(items, insets) {
    pins.clearLayers();
    items.forEach((p) => {
      const m = L.marker([p.lat, p.lng], {
        icon: L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-result"></span>', iconSize: [28, 28], iconAnchor: [14, 14] }),
        title: p.label, alt: p.label, keyboard: true, zIndexOffset: 700,
      });
      m.on('click', () => openPick(L.latLng(p.lat, p.lng), p.label));
      pins.addLayer(m);
    });
    if (items.length) fit(items.map((p) => [p.lat, p.lng]), insets);
  }

  // while the route-suggestion editor is open it takes the map taps instead of the origin/destination popup
  let intercept = null;
  map.on('click', (e) => (intercept ? intercept(e.latlng) : openPick(e.latlng)));
  map.on('contextmenu', (e) => { if (!intercept) openPick(e.latlng); });
  const setIntercept = (fn) => { intercept = fn || null; map.closePopup(); };

  // ---------- direction arrows (re-spaced on every zoom) ----------
  function arrowIcon(angle, color) {
    const c = safeColor(color);
    return L.divIcon({
      className: 'arrow-wrap',
      html: `<svg viewBox="0 0 18 18" width="18" height="18" style="transform:rotate(${angle.toFixed(0)}deg)" aria-hidden="true"><path d="M9 2.2l5.6 11.2L9 11l-5.6 2.4z" fill="${c}" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
      iconSize: [18, 18], iconAnchor: [9, 9],
    });
  }

  function buildArrows(coords, color, spacing = 120, layer = arrowGroup) {
    const z = map.getZoom();
    const pts = coords.map((c) => map.project(c, z));
    let next = spacing / 2;
    let traveled = 0;
    let count = 0;
    for (let i = 1; i < pts.length && count < 220; i++) {
      const dx = pts[i].x - pts[i - 1].x;
      const dy = pts[i].y - pts[i - 1].y;
      const d = Math.hypot(dx, dy);
      if (d === 0) continue;
      while (next <= traveled + d && count < 220) {
        const t = (next - traveled) / d;
        const p = L.point(pts[i - 1].x + dx * t, pts[i - 1].y + dy * t);
        const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
        L.marker(map.unproject(p, z), { icon: arrowIcon(angle, color), interactive: false, keyboard: false }).addTo(layer);
        next += spacing;
        count++;
      }
      traveled += d;
    }
  }

  function refreshArrows() {
    arrowGroup.clearLayers();
    for (const s of arrowSets) buildArrows(s.coords, s.color);
  }
  map.on('zoomend', refreshArrows);

  function clearOverlay() {
    overlay.clearLayers();
    arrowGroup.clearLayers();
    arrowSets = [];
  }

  function line(coords, color, { casing = true, weight = 6, dash = null, arrows = false } = {}) {
    if (casing) L.polyline(coords, { color: '#fff', weight: weight + 4, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(overlay);
    L.polyline(coords, { color, weight, opacity: 0.95, lineCap: 'round', lineJoin: 'round', dashArray: dash, interactive: false }).addTo(overlay);
    if (arrows) arrowSets.push({ coords, color });
  }

  /** A walk: round dots, like any map app, plus a badge on every footbridge it uses. */
  function walkLine(coords, parts) {
    L.polyline(coords, { color: '#fff', weight: 9, opacity: 0.9, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(overlay);
    L.polyline(coords, { color: WALK_COLOR, weight: 6, opacity: 1, lineCap: 'round', lineJoin: 'round', dashArray: '0.1 10', interactive: false }).addTo(overlay);
    for (const p of parts || []) {
      if (p.kind !== 'b' || p.meters < 12) continue;
      L.marker(p.at, {
        icon: L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-bridge"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M2.5 16.5h19M3.5 12.5c5.5-7 11.5-7 17 0M8 9.4v7M12 7.5v9M16 9.4v7"/></svg></span>', iconSize: [26, 26], iconAnchor: [13, 13] }),
        interactive: false, keyboard: false, zIndexOffset: 400,
      }).addTo(overlay);
    }
  }

  function stopMarker(ll, n, color, off) {
    const c = safeColor(color);
    const html = `<span class="mk mk-stop${off ? ' mk-stop--off' : ''}" style="--c:${c};--on:${textOn(c)}">${n}</span>`;
    L.marker(ll, {
      icon: L.divIcon({ className: 'mk-wrap', html, iconSize: [28, 28], iconAnchor: [14, 14] }),
      interactive: false, keyboard: false, zIndexOffset: 500,
    }).addTo(overlay);
  }

  function fit(latlngs, insets) {
    if (!latlngs.length) return;
    const i = insets || { t: 16, r: 16, b: 16, l: 16 };
    map.fitBounds(L.latLngBounds(latlngs), {
      paddingTopLeft: [i.l, i.t], paddingBottomRight: [i.r, i.b], maxZoom: 16, animate: !reduceMotion,
    });
  }

  function drawWalk(a, b, insets, path, parts) {
    clearOverlay();
    const pts = (path && path.length > 1) ? path : [[a.lat, a.lng], [b.lat, b.lng]];
    walkLine(pts, parts);
    fit(pts, insets);
  }

  /** option.legs → map layers. routeOf(id) → route | undefined. */
  function drawTrip(option, routeOf, insets) {
    clearOverlay();
    const all = [];
    let n = 0;
    for (const leg of option.legs) {
      if (leg.type === 'walk') {
        const pts = (leg.path && leg.path.length > 1) ? leg.path : [[leg.from.lat, leg.from.lng], [leg.to.lat, leg.to.lng]];
        walkLine(pts, leg.parts);
        all.push(...pts);
      } else {
        n += 1;
        const r = routeOf(leg.routeId);
        const color = safeColor(r && r.color);
        const path = (leg.path && leg.path.length > 1) ? leg.path : [[leg.from.lat, leg.from.lng], [leg.to.lat, leg.to.lng]];
        line(path, color, { weight: 6, arrows: true });
        all.push(...path);
        stopMarker([leg.from.lat, leg.from.lng], n, color, false);
        stopMarker([leg.to.lat, leg.to.lng], n, color, true);
      }
    }
    refreshArrows();
    fit(all, insets);
  }

  function drawRoute(route, insets) {
    clearOverlay();
    const color = safeColor(route.color);
    line(route.coords, color, { weight: 6, arrows: true });
    const first = route.coords[0];
    const last = route.coords[route.coords.length - 1];
    L.marker(first, {
      icon: L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-flag">Inicio</span>', iconSize: [60, 26], iconAnchor: [30, 13] }),
      interactive: false, keyboard: false, zIndexOffset: 500,
    }).addTo(overlay);
    if (!route.loop && last) {
      L.marker(last, {
        icon: L.divIcon({ className: 'mk-wrap', html: '<span class="mk mk-flag mk-flag--end">Final</span>', iconSize: [60, 26], iconAnchor: [30, 13] }),
        interactive: false, keyboard: false, zIndexOffset: 500,
      }).addTo(overlay);
    }
    refreshArrows();
    fit(route.coords, insets);
  }

  function flyTo(pt, zoom = 15) {
    map.setView([pt.lat, pt.lng], Math.max(map.getZoom(), zoom), { animate: !reduceMotion });
  }

  /** Keeps the map near the bus network so a drag can't land on an empty map. */
  function setLimits(b) {
    if (!b) return;
    // on a phone the sheet covers the lower half: allow going further south, or routes would hide behind it
    const south = window.innerWidth < 900 ? 0.3 : 0;
    map.setMaxBounds([[b.s - south, b.w], [b.n, b.e]]);
  }

  return { map, setLimits, showPins, clearPins: () => pins.clearLayers(), setPoint, drawTrip, drawWalk, drawRoute, clearOverlay, flyTo, fit, setIntercept, addArrows: (coords, color, layer, spacing = 140) => buildArrows(coords, color, spacing, layer), closePopup: () => map.closePopup() };
}
