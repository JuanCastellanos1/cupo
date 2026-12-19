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
  lengthM, simplify, spliceRoute, LIMITS, MAX_POINTS, cleanText, hav,
} from './suggest-core.js';
import { remoteEnabled, sendSuggestion } from './remote.js';
import { createCombobox } from './combobox.js';

const STORE = 'cupo.suggestions.v1';
const DRAW_COLOR = '#C2410C';
const BASE_COLOR = '#4B5563';
const SNAP_M = 120;
const MIN_DESC = 8;
const LOOP_M = 150;
const ANCHOR_M = 300;   // a fix starts on the grey line: a first tap this close snaps onto it
const ON_LINE_M = 150;  // ...and ends on it: farther than this, the drawing is joined to the line along the streets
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
  const layer = L.layerGroup();
  const baseLayer = L.layerGroup().addTo(layer);
  const drawLayer = L.layerGroup().addTo(layer);
  const arrowLayer = L.layerGroup().addTo(layer);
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
    showMapControls(true);
    go(ed.step);
    fit();
  }

  function close() {
    if (!ed) return;
    mapView.setIntercept(null);
    map.off('zoomend', drawArrows);
    showMapControls(false);
    layer.remove();
    [baseLayer, drawLayer, arrowLayer].forEach((l) => l.clearLayers());
    if (tb) { tb.el.remove(); tb = null; }
    const wasReview = ed.step === 'review';
    ed = null;
    panel.replaceChildren();
    panel.hidden = true;
    if (wasReview && /sug=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    onExit();
  }

  function cancel() {
    if (ed && ed.step === 'draw' && ed.taps.length > 1 && !window.confirm('¿Salir sin enviar? Se borra lo que dibujaste.')) return;
    close();
    announce('Saliste sin enviar nada.');
  }

  function go(step) {
    ed.step = step;
    ed.error = '';
    if (step === 'describe') ed.result = buildResult();
    drawAll();
    renderToolbar();
    renderPanel();
    // drawing: small sheet, big map. The new-route form takes the whole sheet; a fix keeps the map preview in view.
    // In both, "Enviar" is pinned to the bottom of the sheet (.sg-actions is sticky).
    if (!desktopMq.matches) sheet.setSnap(step === 'draw' ? 'peek' : step === 'describe' && ed.kind === 'new' ? 'full' : 'half', { silent: true });
    // the toolbar and the smaller sheet change the free map area: frame the route again so it is not under them
    if (step === 'draw' && ed.route && !ed.taps.length) requestAnimationFrame(fit);
  }

  // ================================================================ zoom + "Centrar" while the editor is open
  function showMapControls(on) {
    document.body.classList.toggle('sg-map-ctl', on);
    if (map.zoomControl) map.zoomControl.setPosition(on ? 'bottomright' : 'topleft');
    if (on && !mapCtl) {
      const Ctl = L.Control.extend({
        onAdd: () => {
          const b = h('button', { type: 'button', class: 'sg-center', title: 'Centrar', 'aria-label': 'Centrar el mapa en la ruta' }, icon('locate', { size: 20 }));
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

  /** Nearest point of the current route's line to p: { p: [lat,lng], d: meters }. */
  function nearestOnRoute(p) {
    const c = ed.route ? ed.route.coords : [];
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

  function onMapTap(ll) {
    if (!ed || ed.step !== 'draw') return;
    const p = [round6(ll.lat), round6(ll.lng)];
    if (!ed.taps.length) {
      if (ed.kind === 'fix') {
        const n = nearestOnRoute(p);
        if (n.d > ANCHOR_M) { announce('Toca sobre la línea gris, o muy cerca, donde el bus se desvía.'); flashHint(); return; }
        ed.taps.push(n.p);
      } else {
        ed.taps.push(snapPt(p));
      }
      if (map.getZoom() < DRAW_ZOOM) map.setView(ed.taps[0], DRAW_ZOOM);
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

  function undoTap() {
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
    const line = drawn();
    if (ed.kind === 'new') return { coords: line, mode: 'new', loop: line.length > 2 && hav(line[0], line[line.length - 1]) < LOOP_M };
    const sp = spliceRoute(ed.route.coords, line, !!ed.route.loop);
    return sp ? { ...sp, loop: !!ed.route.loop } : null;
  }

  function doneDrawing() {
    if (drawn().length < 2) { announce('Toca al menos dos puntos en el mapa.'); return; }
    if (ed.kind === 'fix') {
      // the drawing has to come back to the grey line: if it stopped short, finish it along the streets
      const last = ed.taps[ed.taps.length - 1];
      const n = nearestOnRoute(last);
      if (n.p && n.d > ON_LINE_M) {
        const seg = streetPath(last, n.p);
        ed.taps.push(seg[seg.length - 1]);
        ed.segs.push(seg);
        announce('Uní el final de tu dibujo con la línea gris por la calle más cercana.');
      }
    }
    if (ed.kind === 'fix' && !buildResult()) {
      ed.error = 'No supimos dónde se une tu dibujo con la ruta. Toca "Borrar" y empieza sobre la línea gris.';
      renderPanel();
      announce(ed.error);
      return;
    }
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
    if (ed.step === 'draw') line = drawn();
    else if (ed.step === 'describe' || ed.step === 'done') line = ed.result ? ed.result.coords : [];
    else if (ed.step === 'review' && ed.review) line = ed.review.coords || [];
    if (line.length > 1) {
      L.polyline(line, { color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
      L.polyline(line, { color: DRAW_COLOR, weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
    }
    if (ed.step === 'draw' && ed.taps.length) {
      const dot = (p, cls, label) => L.marker(p, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'mk-wrap', html: `<span class="sg-v ${cls}">${label}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(drawLayer);
      dot(ed.taps[0], 'sg-v--start', 'A');
      if (ed.taps.length > 1) dot(ed.taps[ed.taps.length - 1], 'sg-v--end', 'B');
    }
    drawArrows(line);
  }

  function drawArrows(line) {
    arrowLayer.clearLayers();
    const pts = Array.isArray(line) ? line : (ed && ed.step === 'draw' ? drawn() : ed && ed.result ? ed.result.coords : []);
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
      if (n === 0) return '1. Toca la línea gris donde el bus se desvía.';
      if (n === 1) return '2. Toca las calles por donde pasa de verdad. Nosotros unimos los puntos.';
      return '3. Toca Listo cuando termines: lo unimos con la línea gris.';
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
        // a chosen place is a point of the drawing, like a tap (except the first point of a fix, which must sit on the grey line)
        if (ed && ed.step === 'draw' && (ed.kind === 'new' || ed.taps.length)) {
          onMapTap({ lat: pt.lat, lng: pt.lng });
          announce(`Marcamos ${pt.label} en tu dibujo.`);
        } else {
          announce(`El mapa está en ${pt.label}. Toca la línea gris donde el bus se desvía.`);
        }
      },
    });
    const hint = h('p', { class: 'sg-hint', 'aria-live': 'polite' });
    const row = h('div', { class: 'sg-row' });
    const el = h('div', { class: 'sg-toolbar', role: 'toolbar', 'aria-label': 'Dibujar en el mapa' },
      hint,
      h('div', { class: 'sg-searchfield' }, h('label', { class: 'sr-only', for: 'sgSearch' }, 'Buscar un lugar en el mapa'),
        icon('search', { size: 18, cls: 'sg-search-ic' }), input, list),
      row);
    mapHost.appendChild(el);
    return { el, hint, row };
  }

  function renderToolbar() {
    if (!ed || ed.step !== 'draw') { if (tb) { tb.el.remove(); tb = null; } return; }
    if (!tb) tb = buildToolbar();
    const n = ed.taps.length;
    tb.hint.textContent = hintText();
    const btn = (label, ic, onclick, extra = {}) => h('button', { type: 'button', class: 'sg-tbtn', onclick, ...extra }, icon(ic, { size: 18 }), h('span', null, label));
    tb.row.replaceChildren(
      btn('Deshacer', 'undo', undoTap, { disabled: !n }),
      btn('Borrar todo', 'trash', clearDrawing, { disabled: !n }),
      btn('Listo', 'check', doneDrawing, { class: 'sg-tbtn sg-tbtn--primary', disabled: n < 2 }));
  }

  // ================================================================ panel
  function summaryText() {
    if (!ed) return '';
    if (ed.step === 'review') return 'Sugerencia recibida';
    if (ed.step === 'done') return '¡Gracias!';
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
        choice('El recorrido está mal', 'Dibuja en el mapa por dónde pasa de verdad.', 'edit', () => {
          ed.kind = 'fix'; go('draw'); announce('Toca la línea gris donde el bus empieza a ir por otro lado.');
        }),
        choice('Ya no pasa o no existe', 'Solo cuéntanos qué pasó.', 'alert', () => { ed.kind = 'gone'; go('describe'); })),
    ];
  }

  function drawView() {
    const n = ed.taps.length;
    const now = n === 0 ? 0 : n === 1 ? 1 : 2;
    const items = ed.kind === 'fix'
      ? [['Toca la ', h('strong', null, 'línea gris'), ' donde el bus se desvía.'],
        ['Toca las calles por donde pasa de verdad. La línea sigue las calles sola.'],
        ['Toca ', h('strong', null, 'Listo'), '. Si no terminaste sobre la línea gris, la unimos por ti.']]
      : [['Busca el lugar arriba o toca el mapa donde empieza la ruta.'],
        ['Toca las calles por donde pasa. La línea sigue las calles sola.'],
        ['Cuando llegues al final, toca ', h('strong', null, 'Listo'), '.']];
    return [
      header(ed.kind === 'new' ? 'Dibuja la ruta' : `Corrige la ruta ${ed.route.code}`),
      h('ol', { class: 'sg-steps' }, items.map((parts, k) => h('li', { class: k < now ? 'is-done' : k === now ? 'is-now' : null, 'aria-current': k === now ? 'step' : null }, ...parts))),
      h('p', { class: 'sg-help' }, 'Si la línea se va por otra calle, toca más puntos sobre la calle correcta.'),
      errorBox(),
      h('div', { class: 'sg-actions' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: doneDrawing, disabled: ed.taps.length < 2 }, icon('check', { size: 18 }), 'Listo')),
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
        gone ? null : h('button', { type: 'button', class: 'btn', onclick: () => go('draw') }, 'Volver a dibujar')),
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
