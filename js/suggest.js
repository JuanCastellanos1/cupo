// Community route reports, kept deliberately simple: say what is wrong, tap the map, write one line, send.
// Pure helpers live in suggest-core.js. The app (app.js) owns tabs and the sheet; this module takes over
// the map and the sheet body while it is open (onEnter / onExit).
//
// Steps: 'pick' (what is wrong with this route) -> 'draw' (tap the map; segments follow the streets)
//        -> 'describe' (one sentence, plus a name for a new route) -> 'done'.
// A received link (#sug=...) opens a read-only 'review' view.
import { h, icon, safeColor, textOn } from './dom.js';
import { snap as walkSnap, route as walkRoute } from './walk.js';
import {
  makeSuggestion, validateSuggestion, suggestionLink, suggestionFromHash,
  lengthM, simplify, LIMITS, MAX_POINTS, cleanText, hav,
  replaceBetween, nearestVertex, linesDiffer, densify, removeSpurs,
} from './suggest-core.js';
import { remoteEnabled, sendSuggestion } from './remote.js';
import { createCombobox } from './combobox.js';

const STORE = 'cupo.suggestions.v1';
const DRAW_COLOR = '#C2410C';
const BASE_COLOR = '#4B5563';
const SNAP_M = 120;
const MIN_DESC = 8;
const LOOP_M = 150;
const EDIT_ZOOM = 14;   // a fix edits the route itself: taps mark it from this zoom in (farther out they zoom in)
const PULL_M = 800;     // a street tapped farther than this from the stretch is ignored
const ON_LINE_PX = 14;  // half a finger: a tap this close to the line is on it
const DENSE_M = 20;     // the route copy gets a point at least every this many meters, so a stretch can start anywhere
const DRAW_ZOOM = 16;   // taps are imprecise when the whole city is on screen: zoom in on the first one
const CITY = [7.1193, -73.1227];

const KIND_LABEL = { fix: 'Recorrido corregido', new: 'Ruta nueva', gone: 'Ya no pasa' };
const fmtKm = (m) => `${(m / 1000).toFixed(1).replace('.', ',')} km`;

// ---------------------------------------------------------------- what this phone already sent
function loadSent() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) || '[]');
    return Array.isArray(v) ? v.filter((x) => x && x.s && x.s.id && x.status === 'sent') : [];
  } catch { return []; }
}
function rememberSent(s) {
  try {
    const list = loadSent().filter((x) => x.s.id !== s.id);
    list.unshift({ s: { ...s, coords: [] }, status: 'sent', updated: new Date().toISOString() });
    localStorage.setItem(STORE, JSON.stringify(list.slice(0, 20)));
  } catch { /* private mode: nothing to remember */ }
}
function forgetSent(id) {
  try { localStorage.setItem(STORE, JSON.stringify(loadSent().filter((x) => x.s.id !== id))); } catch { /* ignore */ }
}

export function createSuggest({ mapView, sheet, announce, routeOf, getRoutes, getWalk, getDataVersion, insets, desktopMq, panel, mapHost, onEnter, onExit }) {
  const map = mapView.map;
  // what is said to screen readers is also shown, for a few seconds, under the step text while drawing
  const speak = announce;
  let msgTimer = 0;
  announce = (m) => {
    speak(m);
    if (!tb || !ed || ed.step !== 'draw') return;
    tb.msg.textContent = m;
    tb.msg.hidden = false;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => { if (tb) tb.msg.hidden = true; }, 4500);
  };
  const layer = L.layerGroup();
  const baseLayer = L.layerGroup().addTo(layer);
  const drawLayer = L.layerGroup().addTo(layer);
  const arrowLayer = L.layerGroup().addTo(layer);
  const handleLayer = L.layerGroup().addTo(layer);
  let ed = null;       // { step, kind, route, taps: [[lat,lng]], segs: [[pts]], comment, name, result, error, sending, sent }
  let tb = null;       // draw toolbar: { el, hint, row } (built once per drawing so the search box keeps its state)
  let mapCtl = null;   // 'Centrar' button over the map while drawing

  const active = () => !!ed;
  const routeIds = () => new Set(getRoutes().map((r) => String(r.id)));

  // ================================================================ open / close
  function open(state) {
    if (ed) close();
    ed = { taps: [], segs: [], comment: '', name: '', result: null, error: '', sending: false, sent: false, ...state };
    onEnter();
    layer.addTo(map);
    mapView.clearOverlay();
    mapView.setIntercept(onMapTap);
    map.on('zoomend', drawArrows);
    map.on('moveend', onMove);
    showMapControls(true);
    go(ed.step);
    fit();
  }

  function close() {
    if (!ed) return;
    mapView.setIntercept(null);
    map.off('zoomend', drawArrows);
    map.off('moveend', onMove);
    showMapControls(false);
    document.body.classList.remove('sg-drawing');
    layer.remove();
    [baseLayer, drawLayer, arrowLayer, handleLayer].forEach((l) => l.clearLayers());
    if (tb) { tb.el.remove(); tb = null; }
    const wasReview = ed.step === 'review';
    ed = null;
    panel.replaceChildren();
    panel.hidden = true;
    if (wasReview && /sug=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    onExit();
  }

  /**
   * Asks yes/no inside the page (the browser's own confirm box is easy to miss on phones and some
   * browsers never show it). Resolves true only on the "yes" button; Esc, the backdrop or "no" give false.
   */
  function askConfirm({ title, text, yes, no }) {
    return new Promise((resolve) => {
      const dlg = h('dialog', { class: 'sg-ask', 'aria-labelledby': 'sgAskTitle', 'aria-describedby': 'sgAskText' },
        h('h2', { id: 'sgAskTitle', class: 'sg-ask-title' }, title),
        h('p', { id: 'sgAskText', class: 'sg-ask-text' }, text),
        h('div', { class: 'sg-ask-actions' },
          h('button', { type: 'button', class: 'btn btn--primary', 'data-v': 'no' }, no),
          h('button', { type: 'button', class: 'btn btn--danger', 'data-v': 'yes' }, yes)));
      let done = false;
      // settle here rather than on the dialog's 'close' event, which some browsers deliver late or never
      const finish = (answer) => {
        if (done) return;
        done = true;
        if (dlg.open) dlg.close();
        dlg.remove();
        resolve(answer);
      };
      dlg.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-v]');
        if (b) finish(b.dataset.v === 'yes');
        else if (e.target === dlg) {
          // the dialog's own padding is also e.target === dlg: only a tap outside its box is the backdrop
          const r = dlg.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) finish(false);
        }
      });
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(false); });   // Esc
      dlg.addEventListener('close', () => finish(false));
      document.body.appendChild(dlg);
      dlg.showModal();
      dlg.querySelector('[data-v="no"]').focus();   // the safe choice has the focus
    });
  }

  async function cancel() {
    if (ed && ed.step === 'draw' && (ed.taps.length > 1 || (ed.kind === 'fix' && edited()))) {
      const ok = await askConfirm({
        title: '¿Salir sin enviar?',
        text: ed.kind === 'fix' ? 'Se borran los cambios que le hiciste a la ruta.' : 'Se borra lo que dibujaste.',
        yes: 'Sí, salir', no: 'Seguir editando',
      });
      if (!ok || !ed) return;
    }
    close();
    announce('Saliste sin enviar nada.');
  }

  function go(step) {
    ed.step = step;
    ed.error = '';
    // drawing on a phone: the map gets the whole screen (the toolbar has Salir and Listo)
    document.body.classList.toggle('sg-drawing', step === 'draw');
    if (step === 'describe') ed.result = buildResult();
    if (ed.kind === 'fix') ed.near = map.getZoom() >= EDIT_ZOOM;
    drawAll();
    drawMarks();
    renderToolbar();
    renderPanel();
    // drawing: small sheet, big map. The new-route form takes the whole sheet; a fix keeps the map preview in view.
    // In both, "Enviar" is pinned to the bottom of the sheet (.sg-actions is sticky).
    if (!desktopMq.matches) sheet.setSnap(step === 'draw' ? 'peek' : step === 'describe' && ed.kind === 'new' ? 'full' : 'half', { silent: true });
    // the toolbar and the smaller sheet change the free map area: frame the route again so it is not under them
    if (step === 'draw' && ed.route && !edited()) requestAnimationFrame(fit);
    // the form: show what changed, old (grey) and new (orange) side by side
    if (step === 'describe' && edited()) requestAnimationFrame(() => mapView.fit(changedPart(), insets()));
  }

  // ================================================================ zoom + "Centrar" while the editor is open
  function showMapControls(on) {
    document.body.classList.toggle('sg-map-ctl', on);
    if (map.zoomControl) map.zoomControl.setPosition(on ? 'bottomright' : 'topleft');
    if (on && !mapCtl) {
      const Ctl = L.Control.extend({
        onAdd: () => {
          const b = h('button', { type: 'button', class: 'sg-center', title: 'Ver la ruta completa' }, icon('expand', { size: 18 }), h('span', null, 'Ver ruta'));
          L.DomEvent.disableClickPropagation(b);
          b.addEventListener('click', recenter);
          return b;
        },
      });
      mapCtl = new Ctl({ position: 'bottomright' }).addTo(map);
    } else if (!on && mapCtl) { mapCtl.remove(); mapCtl = null; }
  }

  function recenter() {
    if (!ed) return;
    const pts = [...(ed.route ? ed.route.coords : []), ...drawn(), ...(ed.review ? ed.review.coords || [] : [])];
    if (pts.length > 1) mapView.fit(pts, insets());
    else if (pts.length === 1) map.setView(pts[0], Math.max(map.getZoom(), DRAW_ZOOM));
    else map.setView(CITY, 14);
  }

  // ================================================================ public entry points
  /** "Reportar un error" on a route. */
  function startFix(routeId) {
    const r = routeOf(routeId);
    if (r) open({ step: 'pick', kind: 'fix', route: r });
  }

  /** "Falta una ruta". */
  function startNew() {
    open({ step: 'draw', kind: 'new', route: null });
    announce('Toca el mapa donde empieza la ruta.');
  }

  function openReview(s) {
    const errs = validateSuggestion(s, routeIds());
    const r = s.routeId ? routeOf(s.routeId) : null;
    open({ step: 'review', kind: s.kind, route: r, review: s, error: errs[0] || '' });
  }

  function handleHash() {
    let s;
    try { s = suggestionFromHash(location.hash); } catch {
      open({ step: 'review', kind: null, route: null, review: null, error: 'El enlace está dañado o incompleto.' });
      return true;
    }
    if (!s) return false;
    openReview(s);
    return true;
  }

  // ================================================================ drawing: every tap adds a stretch along the streets
  const round6 = (v) => Math.round(v * 1e6) / 1e6;

  function snapPt(p) {
    const g = getWalk();
    const sp = g ? walkSnap(g, { lat: p[0], lng: p[1] }, 60) : null;
    return sp ? [round6(sp.lat), round6(sp.lng)] : p;
  }

  function streetPath(a, b) {
    const g = getWalk();
    const sa = g && walkSnap(g, { lat: a[0], lng: a[1] }, SNAP_M);
    const sb = g && walkSnap(g, { lat: b[0], lng: b[1] }, SNAP_M);
    const r = sa && sb ? walkRoute(g, sa, sb, 15000) : null;
    if (!r || r.path.length < 2) return [b];
    const path = r.path.slice(0, -1);
    path.push([sb.lat, sb.lng]);
    const simp = simplify(path, 2).slice(1).map(([la, lo]) => [round6(la), round6(lo)]);
    return simp.length ? simp : [b];
  }

  const drawn = () => (ed.taps.length ? [ed.taps[0], ...ed.segs.flat()] : []);

  /** Nearest point of a line to p: { p: [lat,lng], d: meters }. */
  function nearestOnLine(p, c) {
    const ky = 110574, kx = 111320 * Math.cos(p[0] * Math.PI / 180);
    let best = { p: null, d: Infinity };
    for (let k = 0; k + 1 < c.length; k++) {
      const ax = (c[k][1] - p[1]) * kx, ay = (c[k][0] - p[0]) * ky;
      const bx = (c[k + 1][1] - p[1]) * kx, by = (c[k + 1][0] - p[0]) * ky;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best.d) best = { d, p: [round6(c[k][0] + t * (c[k + 1][0] - c[k][0])), round6(c[k][1] + t * (c[k + 1][1] - c[k][1]))] };
    }
    return best;
  }

  // while the map flies in after a tap, further taps would land on a moving map: ignore them
  let zoomingUntil = 0;
  function zoomTo(p, z) {
    zoomingUntil = Date.now() + 1500;            // safety net if zoomend never fires
    map.once('zoomend', () => { zoomingUntil = 0; });
    map.setView(p, z);
  }

  function onMapTap(ll) {
    if (!ed || ed.step !== 'draw') return;
    if (Date.now() < zoomingUntil) { announce('Espera un momento, estamos acercando el mapa.'); return; }
    const p = [round6(ll.lat), round6(ll.lng)];
    if (ed.kind === 'fix') { editTap(p); return; }
    if (!ed.taps.length) {
      ed.taps.push(snapPt(p));
      if (map.getZoom() < DRAW_ZOOM) zoomTo(ed.taps[0], DRAW_ZOOM);
    } else {
      if (drawn().length >= MAX_POINTS) { announce('El recorrido ya es muy largo.'); return; }
      const seg = streetPath(ed.taps[ed.taps.length - 1], p);
      ed.taps.push(seg[seg.length - 1]);
      ed.segs.push(seg);
    }
    drawAll();
    renderToolbar();
    renderPanel();
    announce(ed.taps.length === 1 ? 'Listo el punto A. Ahora toca por donde pasa el bus.' : `Tramo añadido. Llevas ${fmtKm(lengthM(drawn()))}.`);
  }

  // ================================================================ fixing: the route is the template; a stretch of it is redrawn
  // Taps only: mark on the orange line where the wrong stretch starts (A) and ends (B), then tap the street(s)
  // the bus really takes. The stretch A..B is redrawn along the streets through those taps. Repeat for another stretch.
  const edited = () => !!(ed && ed.kind === 'fix' && ed.edit && ed.base && linesDiffer(ed.edit, ed.base));
  const editing = () => !!(ed && ed.kind === 'fix' && ed.step === 'draw' && ed.edit);
  const copyLine = (c) => c.map((q) => [q[0], q[1]]);
  const freshSel = () => ({ a: null, b: null, first: null, via: [], from: null });   // first: the vertex tapped first (labelled A)   // from: the line before this stretch was redrawn

  /** Meters per screen pixel at the current zoom. */
  function mpp() {
    return 156543.03 * Math.cos(map.getCenter().lat * Math.PI / 180) / Math.pow(2, map.getZoom());
  }

  /** Vertex of line c the tap p is on (within a finger's width), or -1. near: prefer vertices close to this index. */
  function vertexAt(c, p, near = null) {
    const tol = Math.max(25, ON_LINE_PX * 2 * mpp());
    let best = -1, bestKey = Infinity;
    c.forEach((q, k) => {
      const d = hav(p, q);
      if (d > tol) return;
      // a street run both ways has two vertices under the finger: take the one nearest along the line to A
      const key = near == null ? d : Math.abs(k - near) + d / 1000;
      if (key < bestKey) { bestKey = key; best = k; }
    });
    if (best < 0) {
      const n = nearestOnLine(p, c);
      if (n.p && n.d <= tol) best = nearestVertex(c, n.p).i;
    }
    return best;
  }

  function snapshot() {
    return { edit: ed.edit, sel: { ...ed.sel, via: [...ed.sel.via] } };
  }

  /** The stretch a..b of sel.from redrawn along the streets through sel.via. */
  function redraw() {
    const s = ed.sel;
    const c = s.from;
    const stops = [c[s.a], ...s.via, c[s.b]];
    const path = [c[s.a]];
    for (let k = 1; k < stops.length; k++) path.push(...streetPath(path[path.length - 1], stops[k]));
    const mid = removeSpurs(path).slice(1);
    if (mid.length && hav(mid[mid.length - 1], c[s.b]) < 3) mid.pop();
    return replaceBetween(c, s.a, s.b, mid);
  }

  function editTap(p) {
    if (map.getZoom() < EDIT_ZOOM) {
      zoomTo(p, DRAW_ZOOM);
      announce('Acercamos el mapa. Ahora toca en la línea naranja dónde empieza el tramo que está mal.');
      return;
    }
    const s = ed.sel;
    if (s.a == null || s.b == null) {
      const line = s.from || ed.edit;
      const k = vertexAt(line, p, s.a);
      if (k < 0) { announce('Toca justo sobre la línea naranja.'); flashHint(); return; }
      ed.hist.push(snapshot());
      if (s.a == null) {
        ed.sel = { ...freshSel(), a: k, first: k, from: ed.edit };
        announce('Marcamos dónde empieza. Ahora toca en la línea naranja dónde termina el tramo malo.');
      } else {
        if (Math.abs(k - s.a) < 2) { ed.hist.pop(); announce('Toca un poco más lejos, donde termina el tramo malo.'); flashHint(); return; }
        ed.sel = { ...s, a: Math.min(s.a, k), b: Math.max(s.a, k) };
        announce('Listo el tramo. Ahora toca la calle por donde pasa el bus de verdad.');
      }
      refreshEdit();
      return;
    }
    // a street the bus really takes
    if (nearestOnLine(p, s.from).d > PULL_M) { announce('Ese lugar está lejos del tramo. Toca una calle cerca.'); flashHint(); return; }
    const sel = { ...s, via: [...s.via, snapPt(p)] };
    const prev = ed.sel;
    ed.sel = sel;
    const next = redraw();
    if (next.length > MAX_POINTS) { ed.sel = prev; announce('La ruta quedó con demasiados puntos. Deshaz algún cambio.'); return; }
    ed.hist.push({ edit: ed.edit, sel: { ...prev, via: [...prev.via] } });
    ed.edit = next;
    refreshEdit();
    announce(`El tramo ahora pasa por ahí. La ruta mide ${fmtKm(lengthM(next))}. Si quedó bien, toca Listo.`);
  }

  /** Starts marking another wrong stretch (keeps what was already fixed). */
  function anotherStretch() {
    ed.hist.push(snapshot());
    ed.sel = freshSel();
    refreshEdit();
    announce('Toca en la línea naranja dónde empieza el otro tramo.');
  }

  /** Points of the stretch that differs between the route and the edited copy (both versions). */
  function changedPart() {
    const a = ed.base, b = ed.edit;
    let i = 0;
    while (i < a.length && i < b.length && hav(a[i], b[i]) < 1) i++;
    let j = 0;
    while (j < a.length - i && j < b.length - i && hav(a[a.length - 1 - j], b[b.length - 1 - j]) < 1) j++;
    const from = Math.max(0, i - 2);
    return [...a.slice(from, a.length - j + 2), ...b.slice(from, b.length - j + 2)];
  }

  function refreshEdit() {
    drawAll(); drawMarks(); renderToolbar(); renderPanel();
  }

  function onMove() {
    if (!editing()) return;
    const near = map.getZoom() >= EDIT_ZOOM;
    if (near !== ed.near) { ed.near = near; renderToolbar(); renderPanel(); }
  }

  /** A and B on the line, the stretch between them highlighted, and the streets tapped. */
  function drawMarks() {
    handleLayer.clearLayers();
    if (!editing()) return;
    const s = ed.sel;
    const line = s.from || ed.edit;
    const dot = (q, cls, label) => L.marker(q, { interactive: false, keyboard: false, zIndexOffset: 700,
      icon: L.divIcon({ className: 'mk-wrap', html: `<span class="sg-v ${cls}">${label}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(handleLayer);
    if (s.a != null && s.b != null && !s.via.length) {
      // the stretch that will be redrawn, in yellow until a street is tapped
      L.polyline(line.slice(s.a, s.b + 1), { color: '#FACC15', weight: 10, opacity: 0.9, lineCap: 'round', interactive: false }).addTo(handleLayer);
    }
    s.via.forEach((q) => L.circleMarker(q, { radius: 6, color: '#fff', weight: 2, fillColor: DRAW_COLOR, fillOpacity: 1, interactive: false }).addTo(handleLayer));
    // A is where the person tapped first, B the second tap (the stretch itself runs in the route's direction)
    const first = s.first != null ? s.first : s.a;
    if (s.a != null) dot(line[first], 'sg-v--start', 'A');
    if (s.b != null) dot(line[first === s.a ? s.b : s.a], 'sg-v--end', 'B');
  }

  function undoEdit() {
    if (!ed.hist.length) return;
    const st = ed.hist.pop();
    ed.edit = st.edit;
    ed.sel = st.sel;
    refreshEdit();
    announce('Último paso deshecho.');
  }

  async function resetEdit() {
    if (!edited() && ed.sel.a == null) return;
    if (edited()) {
      const ok = await askConfirm({
        title: '¿Borrar tus cambios?',
        text: 'La ruta vuelve a como está hoy.',
        yes: 'Sí, borrar', no: 'No, dejarlos',
      });
      if (!ok || !ed) return;
    }
    ed.hist.push(snapshot());
    ed.edit = copyLine(ed.base);
    ed.sel = freshSel();
    refreshEdit();
    announce('La ruta volvió a como está hoy.');
  }

  function undoTap() {
    if (ed.kind === 'fix') { undoEdit(); return; }
    if (!ed.taps.length) return;
    ed.taps.pop();
    if (ed.segs.length) ed.segs.pop();
    drawAll(); renderToolbar(); renderPanel();
    announce('Último toque deshecho.');
  }

  function clearDrawing() {
    ed.taps = []; ed.segs = [];
    drawAll(); renderToolbar(); renderPanel();
    announce('Dibujo borrado.');
  }

  /** What would be sent: the full new line (fix: drawn stretch merged into the route). */
  function buildResult() {
    if (ed.kind === 'gone') return { coords: [], mode: 'gone' };
    if (ed.kind === 'fix') return { coords: copyLine(ed.edit), mode: 'replace', loop: !!ed.route.loop };
    const line = drawn();
    return { coords: line, mode: 'new', loop: line.length > 2 && hav(line[0], line[line.length - 1]) < LOOP_M };
  }

  function doneDrawing() {
    if (ed.kind === 'fix') {
      if (!edited()) { announce('Primero corrige el tramo: marca dónde empieza y dónde termina en la línea naranja, y toca la calle correcta.'); flashHint(); return; }
      go('describe');
      return;
    }
    if (drawn().length < 2) { announce('Toca al menos dos puntos en el mapa.'); return; }
    go('describe');
  }

  // ================================================================ map layers
  function drawAll() {
    baseLayer.clearLayers();
    drawLayer.clearLayers();
    const base = ed.route ? ed.route.coords : (ed.review && ed.review.routeId && routeOf(ed.review.routeId) ? routeOf(ed.review.routeId).coords : []);
    if (base.length > 1) {
      L.polyline(base, { color: '#fff', weight: 11, opacity: 0.85, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(baseLayer);
      L.polyline(base, { color: BASE_COLOR, weight: 7, opacity: 0.75, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(baseLayer);
    }
    let line = [];
    if (ed.step === 'draw') line = ed.kind === 'fix' ? ed.edit || [] : drawn();
    else if (ed.step === 'describe' || ed.step === 'done') line = ed.result ? ed.result.coords : [];
    else if (ed.step === 'review' && ed.review) line = ed.review.coords || [];
    if (line.length > 1) {
      L.polyline(line, { color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
      L.polyline(line, { color: DRAW_COLOR, weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
    }
    if (ed.step === 'draw' && ed.kind !== 'fix' && ed.taps.length) {
      const dot = (p, cls, label) => L.marker(p, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'mk-wrap', html: `<span class="sg-v ${cls}">${label}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(drawLayer);
      dot(ed.taps[0], 'sg-v--start', 'A');
      if (ed.taps.length > 1) dot(ed.taps[ed.taps.length - 1], 'sg-v--end', 'B');
    }
    drawArrows(line);
  }

  function drawArrows(line) {
    arrowLayer.clearLayers();
    const pts = Array.isArray(line) ? line : (ed && ed.step === 'draw' ? (ed.kind === 'fix' ? ed.edit : drawn()) : ed && ed.result ? ed.result.coords : []);
    if (pts && pts.length > 1) mapView.addArrows(pts, DRAW_COLOR, arrowLayer, 150);
  }

  function fit() {
    const pts = [...(ed.route ? ed.route.coords : []), ...(ed.review ? ed.review.coords || [] : [])];
    if (pts.length) mapView.fit(pts, insets());
  }

  // ================================================================ toolbar over the map (draw step only)
  function hintText() {
    const n = ed.taps.length;
    if (ed.kind === 'fix') {
      const sl = ed.sel;
      if (sl.a == null && edited()) return '¿Quedó bien? Toca Listo. O toca la línea para corregir otro tramo.';
      if (sl.a == null && map.getZoom() < EDIT_ZOOM) return '1. Toca el tramo que está mal para acercarte.';
      if (sl.a == null) return '2. Toca en la línea naranja dónde EMPIEZA el tramo malo.';
      if (sl.b == null) return '3. Toca en la línea naranja dónde TERMINA el tramo malo.';
      if (!sl.via.length) return '4. Toca la calle por donde pasa el bus de verdad.';
      return '5. ¿Quedó bien? Toca Listo. Si falta, toca más calles.';
    }
    if (n === 0) return '1. Busca el lugar donde empieza la ruta, o tócalo en el mapa.';
    if (n === 1) return '2. Toca o busca el siguiente lugar. Unimos los puntos por las calles.';
    return '3. Sigue agregando lugares hasta el final y toca Listo.';
  }

  function flashHint() {
    if (!tb) return;
    tb.hint.classList.remove('sg-hint--flash');
    void tb.hint.offsetWidth;
    tb.hint.classList.add('sg-hint--flash');
  }

  function buildToolbar() {
    const input = h('input', {
      id: 'sgSearch', type: 'text', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'sgSearchList',
      'aria-autocomplete': 'list', 'aria-haspopup': 'listbox', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      enterkeyhint: 'search', placeholder: 'Buscar un lugar o dirección', class: 'sg-search',
    });
    const list = h('ul', { id: 'sgSearchList', class: 'suggest sg-suggest', role: 'listbox', 'aria-label': 'Lugares', hidden: true });
    createCombobox({
      input, list, announce,
      getBias: () => { const c = map.getCenter(); return { lat: c.lat, lng: c.lng }; },
      onSelect: (pt) => {
        map.setView([pt.lat, pt.lng], 17);
        input.blur();
        input.value = '';
        // a new route: a chosen place is a point of the drawing, like a tap. A fix: it only takes the map there
        if (ed && ed.step === 'draw' && ed.kind === 'new') {
          onMapTap({ lat: pt.lat, lng: pt.lng });
          announce(`Marcamos ${pt.label} en tu dibujo.`);
        } else {
          announce(`El mapa está en ${pt.label}. Arrastra un punto blanco de la ruta, o toca la calle correcta.`);
        }
      },
    });
    const hint = h('p', { class: 'sg-hint', 'aria-live': 'polite' });
    const msg = h('p', { class: 'sg-msg', hidden: true });
    const row = h('div', { class: 'sg-row' });
    let search;
    const legend = h('p', { class: 'sg-legend' },
      h('span', { class: 'sg-sw sg-sw--new', 'aria-hidden': 'true' }), 'Naranja: la ruta que estás corrigiendo',
      h('span', { class: 'sg-sw sg-sw--old', 'aria-hidden': 'true' }), 'Gris: como está hoy');
    const el = h('div', { class: 'sg-toolbar', role: 'toolbar', 'aria-label': 'Dibujar en el mapa' },
      hint, msg, legend,
      search = h('div', { class: 'sg-searchfield' }, h('label', { class: 'sr-only', for: 'sgSearch' }, 'Buscar un lugar en el mapa'),
        icon('search', { size: 18, cls: 'sg-search-ic' }), input, list),
      row);
    mapHost.appendChild(el);
    return { el, hint, row, legend, search, msg };
  }

  function renderToolbar() {
    if (!ed || ed.step !== 'draw') { if (tb) { tb.el.remove(); tb = null; } return; }
    if (!tb) tb = buildToolbar();
    const n = ed.taps.length;
    tb.hint.textContent = hintText();
    tb.legend.hidden = ed.kind !== 'fix';
    // marking a stretch needs map, not search: the box goes away once A is marked
    // a fix is done on the route itself, which is already on screen ("Ver ruta"): no place search
    tb.search.hidden = ed.kind === 'fix';
    const btn = (label, ic, onclick, extra = {}) => h('button', { type: 'button', class: 'sg-tbtn', onclick, ...extra }, icon(ic, { size: 18 }), h('span', null, label));
    if (ed.kind === 'fix') {
      const ch = edited();
      tb.row.replaceChildren(
        btn('Deshacer', 'undo', undoEdit, { disabled: !ed.hist.length }),
        btn('Borrar cambios', 'trash', resetEdit, { disabled: !ch && ed.sel.a == null }),
        btn('Salir', 'close', cancel),
        btn('Listo', 'check', doneDrawing, { class: 'sg-tbtn sg-tbtn--primary', disabled: !ch }));
      return;
    }
    tb.row.replaceChildren(
      btn('Deshacer', 'undo', undoTap, { disabled: !n }),
      btn('Borrar todo', 'trash', clearDrawing, { disabled: !n }),
      btn('Salir', 'close', cancel),
      btn('Listo', 'check', doneDrawing, { class: 'sg-tbtn sg-tbtn--primary', disabled: n < 2 }));
  }

  // ================================================================ panel
  function summaryText() {
    if (!ed) return '';
    if (ed.step === 'review') return 'Sugerencia recibida';
    if (ed.step === 'done') return '¡Gracias!';
    if (ed.step === 'draw' && ed.kind === 'fix') return edited() ? `Corrigiendo · ${fmtKm(lengthM(ed.edit))}` : `Corrige la ruta ${ed.route.code}`;
    if (ed.step === 'draw') return ed.taps.length > 1 ? `Dibujando · ${fmtKm(lengthM(drawn()))}` : 'Toca el mapa';
    return ed.route ? `Ruta ${ed.route.code}` : 'Ruta nueva';
  }

  function header(title) {
    const r = ed.route;
    const color = safeColor(r && r.color);
    return h('header', { class: 'sg-head' },
      h('button', { type: 'button', class: 'back-btn', onclick: cancel }, icon('back', { size: 18 }), ed.step === 'done' ? 'Cerrar' : 'Cancelar'),
      h('div', { class: 'sg-title-row' },
        r ? h('span', { class: 'chip chip--xl', style: { '--c': color, '--on': textOn(color) } }, r.code) : h('span', { class: 'sg-newbadge' }, icon('pin', { size: 26 })),
        h('div', null, h('h2', { class: 'rdetail-name' }, title), r ? h('p', { class: 'muted small' }, r.name) : null)));
  }

  const errorBox = () => (ed.error ? h('p', { class: 'notice', role: 'alert' }, icon('alert', { size: 20 }), h('span', null, ed.error)) : null);

  function renderPanel() {
    if (!ed) return;
    panel.hidden = false;
    document.getElementById('sheetSummary').textContent = summaryText();
    const view = { pick: pickView, draw: drawView, describe: describeView, done: doneView, review: reviewView }[ed.step];
    panel.replaceChildren(h('div', { class: 'sg' }, view()));
  }

  function pickView() {
    const choice = (title, sub, ic, onclick) => h('button', { type: 'button', class: 'sg-choice', onclick },
      icon(ic, { size: 24 }), h('span', null, h('strong', null, title), h('span', null, sub)), icon('chevron', { size: 18, cls: 'sg-choice-chev' }));
    return [
      header(`¿Qué pasa con la ruta ${ed.route.code}?`),
      h('div', { class: 'sg-choices' },
        choice('El recorrido está mal', 'Mueve la ruta en el mapa a las calles por donde pasa.', 'edit', () => {
          ed.kind = 'fix'; ed.base = densify(ed.route.coords, DENSE_M); ed.edit = copyLine(ed.base); ed.hist = []; ed.sel = freshSel();
          go('draw'); announce('La ruta está en naranja. Toca el tramo que está mal para acercarte.');
        }),
        choice('Ya no pasa o no existe', 'Solo cuéntanos qué pasó.', 'alert', () => { ed.kind = 'gone'; go('describe'); })),
    ];
  }

  function drawView() {
    const n = ed.taps.length;
    const fix = ed.kind === 'fix';
    const sl = ed.sel || {};
    const now = fix
      ? (sl.via && sl.via.length ? 3 : sl.b != null ? 2 : sl.a != null || map.getZoom() >= EDIT_ZOOM ? 1 : edited() ? 3 : 0)
      : n === 0 ? 0 : n === 1 ? 1 : 2;
    const items = fix
      ? [['Toca en el mapa el tramo que está mal para acercarte.'],
        ['En la línea naranja, toca dónde ', h('strong', null, 'empieza'), ' y dónde ', h('strong', null, 'termina'), ' el tramo malo.'],
        ['Toca la calle por donde pasa de verdad. El tramo se redibuja solo por las calles.'],
        ['Cuando quede bien, toca ', h('strong', null, 'Listo'), '.']]
      : [['Busca el lugar arriba o toca el mapa donde empieza la ruta.'],
        ['Toca las calles por donde pasa. La línea sigue las calles sola.'],
        ['Cuando llegues al final, toca ', h('strong', null, 'Listo'), '.']];
    return [
      header(fix ? `Corrige la ruta ${ed.route.code}` : 'Dibuja la ruta'),
      h('ol', { class: 'sg-steps' }, items.map((parts, k) => h('li', { class: k < now ? 'is-done' : k === now ? 'is-now' : null, 'aria-current': k === now ? 'step' : null }, ...parts))),
      h('p', { class: 'sg-help' }, fix
        ? 'Naranja: la ruta que estás corrigiendo. Gris: como está hoy. Si la línea se va por otra calle, toca más calles del camino correcto.'
        : 'Si la línea se va por otra calle, toca más puntos sobre la calle correcta.'),
      errorBox(),
      h('div', { class: 'sg-actions' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: doneDrawing, disabled: fix ? !edited() : ed.taps.length < 2 }, icon('check', { size: 18 }), 'Listo'),
        fix && sl.via && sl.via.length ? h('button', { type: 'button', class: 'btn', onclick: anotherStretch }, 'Marcar otro tramo malo') : null),
    ];
  }

  function describeView() {
    const r = ed.route;
    const gone = ed.kind === 'gone';
    const title = gone ? `La ruta ${r.code} ya no pasa` : ed.kind === 'new' ? 'Cuéntanos de esta ruta' : '¿Qué cambió?';
    const area = h('textarea', {
      id: 'sgComment', class: 'sg-input', rows: '3', maxlength: String(LIMITS.comment),
      placeholder: gone ? 'Ej.: Desde noviembre ya no entra al barrio.' : ed.kind === 'new' ? 'Ej.: Sale de Lusitania y llega al centro por la Kr 15.' : 'Ej.: Ahora sube por la Cl 105 hasta la Kr 5.',
      oninput: (e) => { ed.comment = e.target.value; },
    }, ed.comment);
    const nameIn = ed.kind === 'new' ? h('input', {
      id: 'sgName', class: 'sg-input', type: 'text', maxlength: String(LIMITS.name), autocomplete: 'off', value: ed.name,
      placeholder: 'Ej.: Ruta 12B Lusitania – Centro', oninput: (e) => { ed.name = e.target.value; },
    }) : null;
    return [
      header(title),
      !gone && ed.result ? h('p', { class: 'note' }, icon('info', { size: 16 }), r ? 'En naranja, cómo quedaría la ruta. En gris, como está hoy.' : `Tu ruta mide ${fmtKm(lengthM(ed.result.coords))}.`) : null,
      nameIn ? h('div', { class: 'sg-field' }, h('label', { for: 'sgName' }, 'Número o nombre de la ruta'), nameIn) : null,
      h('div', { class: 'sg-field' },
        h('label', { for: 'sgComment' }, gone ? '¿Qué pasó?' : 'Explícalo en una frase (opcional)'), area,
        h('p', { class: 'sg-help' }, 'Se muestra a quien revisa. No escribas datos personales.')),
      errorBox(),
      h('div', { class: 'sg-actions sg-actions--sticky' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: submit, disabled: ed.sending }, icon('check', { size: 18 }), ed.sending ? 'Enviando…' : 'Enviar'),
        gone ? null : h('button', { type: 'button', class: 'btn', onclick: () => go('draw') }, ed.kind === 'fix' ? 'Seguir corrigiendo' : 'Volver a dibujar')),
    ];
  }

  function doneView() {
    const link = ed.fallbackLink;
    return [
      header('¡Gracias!'),
      h('p', null, ed.sent ? 'Recibimos tu reporte. Lo revisamos y, si está bien, se ve en el mapa para todos.' : 'No pudimos enviarlo ahora. Puedes mandar este enlace a Cupo.'),
      link ? h('input', { class: 'sg-input sg-link', type: 'text', readonly: true, value: link, 'aria-label': 'Enlace del reporte', onfocus: (e) => e.target.select() }) : null,
      h('div', { class: 'sg-actions' },
        link ? h('button', { type: 'button', class: 'btn', onclick: async (e) => {
          try { await navigator.clipboard.writeText(link); e.target.textContent = 'Copiado'; } catch { panel.querySelector('.sg-link').select(); }
        } }, 'Copiar enlace') : null,
        h('button', { type: 'button', class: 'btn btn--primary', onclick: close }, 'Listo')),
    ];
  }

  function reviewView() {
    const s = ed.review;
    if (!s) return [h('button', { type: 'button', class: 'back-btn', onclick: close }, icon('back', { size: 18 }), 'Cerrar'), errorBox()];
    const r = s.routeId ? routeOf(s.routeId) : null;
    return [
      h('button', { type: 'button', class: 'back-btn', onclick: close }, icon('back', { size: 18 }), 'Cerrar'),
      h('h2', { class: 'rdetail-name' }, `${KIND_LABEL[s.kind] || 'Sugerencia'}${r ? ` · ruta ${r.code}` : s.name ? ` · ${s.name}` : ''}`),
      errorBox(),
      s.comment ? h('blockquote', { class: 'sg-quote' }, s.comment) : null,
      (s.coords || []).length > 1 ? h('p', { class: 'note' }, icon('info', { size: 16 }), r ? 'Naranja: la propuesta. Gris: la ruta hoy.' : 'Naranja: el recorrido propuesto.') : null,
      h('p', { class: 'fine' }, 'Las sugerencias se revisan en el panel de administración.'),
    ];
  }

  // ================================================================ send
  async function submit() {
    // the sentence is optional when there is a drawing (it says it all); the database still wants a few letters
    const typed = cleanText(ed.comment);
    const comment = typed || (ed.kind === 'fix' ? 'Recorrido corregido en el mapa.' : ed.kind === 'new' ? 'Ruta nueva dibujada en el mapa.' : '');
    if (ed.kind === 'new' && !cleanText(ed.name)) { ed.error = 'Escribe el número o el nombre de la ruta.'; renderPanel(); panel.querySelector('#sgName').focus(); return; }
    if (ed.kind === 'gone' && typed.length < MIN_DESC) { ed.error = 'Escribe una frase corta para que entendamos el cambio.'; renderPanel(); panel.querySelector('#sgComment').focus(); return; }
    const r = ed.route;
    const res = ed.result || { coords: [] };
    const s = makeSuggestion({
      kind: ed.kind, routeId: r ? r.id : null, code: r ? r.code : '', name: r ? r.name : ed.name, company: r ? r.company || '' : '',
      loop: !!res.loop, comment, coords: res.coords, dataVersion: getDataVersion(),
    });
    const errs = validateSuggestion(s, routeIds());
    if (errs.length) { ed.error = errs[0]; renderPanel(); return; }
    ed.sending = true; ed.error = ''; renderPanel();
    let sent = false;
    if (remoteEnabled()) {
      try { await sendSuggestion(s); sent = true; } catch (err) { console.warn(err); }
    }
    if (!ed) return;
    ed.sending = false;
    ed.sent = sent;
    if (sent) rememberSent(s);
    else ed.fallbackLink = suggestionLink(s, location.href.split('#')[0]);
    go('done');
    announce(sent ? '¡Gracias! Recibimos tu reporte.' : 'No pudimos enviarlo. Copia el enlace.');
  }

  // ================================================================ routes tab: "Falta una ruta" + what this phone sent
  function mineList() {
    const list = loadSent();
    const wrap = h('section', { class: 'sg-mine', 'aria-label': 'Reportes de rutas' },
      h('button', { type: 'button', class: 'btn btn--dark', onclick: () => startNew() }, icon('pin', { size: 18 }), 'Falta una ruta'),
      h('p', { class: 'fine' }, '¿Una ruta está mal? Ábrela y toca "Reportar un error".'));
    if (list.length) {
      wrap.append(h('p', { class: 'list-head' }, 'Tus reportes'),
        h('ul', { class: 'route-list' }, list.map(({ s, updated }) => {
          const r = s.routeId ? routeOf(s.routeId) : null;
          const title = s.kind === 'new' ? (s.name || 'Ruta nueva') : `Ruta ${s.code || s.routeId}`;
          const date = new Date(updated).toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
          return h('li', { class: 'sg-mine-item' },
            h('div', { class: 'route-item' },
              r ? h('span', { class: 'chip', style: { '--c': safeColor(r.color), '--on': textOn(safeColor(r.color)) } }, r.code) : h('span', { class: 'chip', style: { '--c': DRAW_COLOR, '--on': '#fff' } }, '+'),
              h('span', { class: 'route-item-txt' }, h('strong', null, title),
                s.comment ? h('span', { class: 'sg-mine-desc' }, `«${s.comment}»`) : null,
                h('span', null, `${KIND_LABEL[s.kind]} · enviado el ${date}`))),
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Quitar de la lista: ${title}`, onclick: () => { forgetSent(s.id); wrap.replaceWith(mineList()); } }, icon('trash', { size: 18 })));
        })));
    }
    return wrap;
  }

  return { active, startFix, startNew, openReview, handleHash, mineList, exit: close, cancel, summaryText };
}
