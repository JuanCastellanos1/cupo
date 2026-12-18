// Community route suggestions: map editor, form, local drafts, sharing and review of a received suggestion.
// Pure helpers live in suggest-core.js. The app (app.js) owns tabs and the sheet; this module takes over
// the map and the sheet body while it is open (onEnter / onExit).
import { h, icon, safeColor, textOn, plural } from './dom.js';
import { snap as walkSnap, route as walkRoute } from './walk.js';
import {
  makeSuggestion, validateSuggestion, suggestionLink, suggestionFromHash, parseSuggestionText,
  compareLines, lengthM, simplify, LIMITS, MAX_POINTS, newId, cleanText,
} from './suggest-core.js';
import { remoteEnabled, sendSuggestion } from './remote.js';

const STORE = 'cupo.suggestions.v1';
const EDIT_COLOR = '#C2410C';
const TEMPLATE_COLOR = '#6B7280';
const MAX_VERTEX_MARKERS = 300;
const VERTEX_ZOOM = 15;
const GHOST_ZOOM = 16;
const SNAP_M = 120;
const HISTORY = 80;
const MIN_DESC = 8; // characters in the description
const NOTE_MAX = 90; // characters shown in the map label

const KIND_LABEL = { fix: 'Corrección de recorrido', new: 'Ruta nueva', gone: 'Ya no opera' };
const fmtKm = (m) => `${(m / 1000).toFixed(1).replace('.', ',')} km`;
const pct = (x) => `${Math.round(x * 100)} %`;

// ---------------------------------------------------------------- local storage
function loadStore() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) || '[]');
    return Array.isArray(v) ? v.filter((x) => x && x.s && x.s.id) : [];
  } catch { return []; }
}
function saveStore(list) {
  try { localStorage.setItem(STORE, JSON.stringify(list.slice(0, 50))); return true; } catch { return false; }
}
function upsertStored(s, status) {
  const list = loadStore().filter((x) => x.s.id !== s.id);
  list.unshift({ s, status, updated: new Date().toISOString() });
  return saveStore(list);
}
function removeStored(id) { saveStore(loadStore().filter((x) => x.s.id !== id)); }

export function createSuggest({ mapView, sheet, announce, routeOf, getRoutes, getWalk, getDataVersion, insets, desktopMq, panel, mapHost, onEnter, onExit }) {
  const map = mapView.map;
  const layer = L.layerGroup();
  const tplLayer = L.layerGroup().addTo(layer);
  const lineLayer = L.layerGroup().addTo(layer);
  const arrowLayer = L.layerGroup().addTo(layer);
  const vtxLayer = L.layerGroup().addTo(layer);
  let lineCase = null, lineMain = null, closing = null, noteTip = null;
  let ed = null;           // open editor / review state
  let toolbar = null;
  let saveTimer = null;

  const active = () => !!ed;
  const routeIds = () => new Set(getRoutes().map((r) => String(r.id)));

  // ================================================================ enter / exit
  function enter(mode) {
    if (!ed) return;
    ed.mode = mode;
    onEnter();
    layer.addTo(map);
    mapView.clearOverlay();
    map.on('zoomend', drawArrows);
    if (mode === 'edit') {
      mapView.setIntercept(onMapTap);
      map.on('zoomend moveend', drawVertices);
      document.addEventListener('keydown', onKey);
      buildToolbar();
    }
    drawAll();
    fitAll();
    renderPanel();
    if (!desktopMq.matches) sheet.setSnap(mode === 'edit' ? 'peek' : 'half', { silent: true });
  }

  function exit() {
    if (!ed) return;
    clearTimeout(saveTimer);
    mapView.setIntercept(null);
    map.off('zoomend moveend', drawVertices);
    map.off('zoomend', drawArrows);
    document.removeEventListener('keydown', onKey);
    layer.remove();
    [tplLayer, lineLayer, arrowLayer, vtxLayer].forEach((l) => l.clearLayers());
    lineCase = lineMain = closing = null;
    if (toolbar) { toolbar.remove(); toolbar = null; }
    const wasReview = ed.mode === 'review';
    ed = null;
    panel.replaceChildren();
    panel.hidden = true;
    if (wasReview && /sug=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    onExit();
  }

  function cancel() {
    if (ed && ed.mode === 'edit' && ed.dirty && !window.confirm('¿Salir del editor? Tu borrador queda guardado en este teléfono, en "Mis sugerencias".')) return;
    if (ed && ed.mode === 'edit' && ed.dirty) persistDraft();
    exit();
  }

  // ================================================================ public: open editor
  /** Correct an existing route (template = its current line). */
  function startFix(routeId) {
    const r = routeOf(routeId);
    if (!r) return;
    openEditor(makeSuggestion({
      kind: 'fix', routeId: r.id, code: r.code, name: r.name, company: r.company || '',
      loop: !!r.loop, coords: r.coords, dataVersion: getDataVersion(),
    }), r.coords);
  }

  /** New route from scratch (optionally copying another route as starting point). */
  function startNew(templateId) {
    const r = templateId ? routeOf(templateId) : null;
    openEditor(makeSuggestion({ kind: 'new', routeId: null, coords: r ? r.coords : [], loop: r ? !!r.loop : false, dataVersion: getDataVersion() }), r ? r.coords : []);
  }

  function resume(id) {
    const item = loadStore().find((x) => x.s.id === id);
    if (!item) return;
    const s = item.s;
    const base = s.routeId && routeOf(s.routeId) ? routeOf(s.routeId).coords : [];
    openEditor({ ...s }, base, item.status);
  }

  function openEditor(s, template, status = 'draft') {
    if (ed) exit();
    ed = {
      mode: 'edit',
      s: { ...s, coords: undefined },
      coords: (s.coords || []).map((p) => [p[0], p[1]]),
      template: (template || []).map((p) => [p[0], p[1]]),
      undo: [], redo: [],
      sel: (s.coords || []).length - 1,
      follow: true,
      range: null,
      dirty: false,
      status,
      wasSent: status === 'sent',
      shared: null,
      errors: [],
    };
    enter('edit');
    announce(s.kind === 'fix'
      ? `Editor abierto con el recorrido actual de la ruta ${s.code}. Toca el mapa para añadir tramos.`
      : 'Editor abierto. Toca el mapa para dibujar el recorrido.');
  }

  // ================================================================ public: review a received suggestion
  function openReview(s, source) {
    const errs = validateSuggestion(s, routeIds());
    if (ed) exit();
    const base = s.routeId && routeOf(s.routeId) ? routeOf(s.routeId).coords : [];
    ed = { mode: 'review', s: { ...s, coords: undefined }, coords: (s.coords || []).map((p) => [p[0], p[1]]), template: base.map((p) => [p[0], p[1]]), errors: errs, source };
    enter('review');
    announce(errs.length ? 'Esta sugerencia tiene problemas.' : 'Sugerencia abierta para revisar.');
  }

  function handleHash() {
    let s;
    try { s = suggestionFromHash(location.hash); } catch {
      openReview({ kind: null }, 'link');
      ed.errors = ['El enlace está dañado o incompleto. Pide que te lo envíen de nuevo.'];
      renderPanel();
      return true;
    }
    if (!s) return false;
    openReview(s, 'link');
    return true;
  }

  // ================================================================ editing operations
  const pt = (ll) => [Math.round(ll.lat * 1e6) / 1e6, Math.round(ll.lng * 1e6) / 1e6];

  function commit(mutate, { msg } = {}) {
    ed.undo.push({ coords: ed.coords.map((p) => p.slice()), sel: ed.sel });
    if (ed.undo.length > HISTORY) ed.undo.shift();
    ed.redo = [];
    mutate();
    afterEdit(msg);
  }

  function afterEdit(msg) {
    ed.dirty = true;
    ed.shared = null;
    if (ed.sel >= ed.coords.length) ed.sel = ed.coords.length - 1;
    drawAll();
    renderPanel();
    updateToolbar();
    scheduleSave();
    if (msg) announce(msg);
  }

  function undo() {
    if (!ed.undo.length) return;
    ed.redo.push({ coords: ed.coords, sel: ed.sel });
    const st = ed.undo.pop();
    ed.coords = st.coords; ed.sel = st.sel; ed.range = null;
    afterEdit('Deshecho.');
  }
  function redo() {
    if (!ed.redo.length) return;
    ed.undo.push({ coords: ed.coords, sel: ed.sel });
    const st = ed.redo.pop();
    ed.coords = st.coords; ed.sel = st.sel; ed.range = null;
    afterEdit('Rehecho.');
  }

  /** Street path from a to b ([lat,lng]) on the OSM walk network; excludes a, ends at b (snapped). */
  function streetPath(a, b) {
    const g = getWalk();
    if (!g) return { pts: [b], street: false };
    const sa = walkSnap(g, { lat: a[0], lng: a[1] }, SNAP_M);
    const sb = walkSnap(g, { lat: b[0], lng: b[1] }, SNAP_M);
    if (!sa || !sb) return { pts: [b], street: false };
    const r = walkRoute(g, sa, sb, 15000);
    if (!r || r.path.length < 2) return { pts: [b], street: false };
    const path = r.path.slice(0, -1); // last is the raw tap; end on the street instead
    path.push([sb.lat, sb.lng]);
    const simp = simplify(path, 2).slice(1).map(([la, lo]) => [Math.round(la * 1e6) / 1e6, Math.round(lo * 1e6) / 1e6]);
    return { pts: simp.length ? simp : [b], street: true };
  }

  function onMapTap(ll) {
    if (!ed || ed.mode !== 'edit' || ed.s.kind === 'gone') return;
    if (ed.range != null) {
      const i = nearestVertex(ll, 44);
      if (i == null) { announce('Toca un punto naranja del recorrido para marcar el otro extremo del tramo.'); return; }
      finishRange(i);
      return;
    }
    const p = pt(ll);
    if (ed.coords.length >= MAX_POINTS) { announce(`Máximo ${MAX_POINTS} puntos.`); return; }
    if (!ed.coords.length) {
      let first = p;
      const g = ed.follow ? getWalk() : null;
      const sp = g ? walkSnap(g, { lat: p[0], lng: p[1] }, 60) : null;
      if (sp) first = [Math.round(sp.lat * 1e6) / 1e6, Math.round(sp.lng * 1e6) / 1e6];
      commit(() => { ed.coords = [first]; ed.sel = 0; }, { msg: 'Primer punto puesto. Sigue tocando el mapa para trazar el recorrido.' });
      return;
    }
    const at = ed.sel >= 0 ? ed.sel : ed.coords.length - 1;
    const seg = ed.follow ? streetPath(ed.coords[at], p) : { pts: [p], street: false };
    commit(() => {
      ed.coords.splice(at + 1, 0, ...seg.pts);
      ed.sel = at + seg.pts.length;
    }, { msg: seg.street ? `Tramo añadido por las calles (${fmtKm(lengthM([ed.coords[at], ...seg.pts]))}).` : 'Punto añadido.' });
  }

  function nearestVertex(ll, maxPx) {
    const p = map.latLngToContainerPoint(ll);
    let best = null, bd = Infinity;
    ed.coords.forEach((c, i) => {
      const q = map.latLngToContainerPoint(c);
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      if (d < bd) { bd = d; best = i; }
    });
    return bd <= maxPx ? best : null;
  }

  function select(i) {
    if (ed.range != null) { finishRange(i); return; }
    ed.sel = i;
    drawVertices();
    updateToolbar();
    announce(`Punto ${i + 1} de ${ed.coords.length} seleccionado. Los toques en el mapa seguirán desde aquí.`);
  }

  function deleteSel() {
    if (ed.sel < 0) return;
    const i = ed.sel;
    commit(() => { ed.coords.splice(i, 1); ed.sel = ed.coords.length ? Math.max(0, i - 1) : -1; }, { msg: 'Punto borrado.' });
  }

  function cut(side) {
    const i = ed.sel;
    if (i < 0) return;
    if (side === 'before' && i === 0) return;
    if (side === 'after' && i === ed.coords.length - 1) return;
    commit(() => {
      if (side === 'before') { ed.coords = ed.coords.slice(i); ed.sel = 0; } else { ed.coords = ed.coords.slice(0, i + 1); ed.sel = i; }
    }, { msg: side === 'before' ? 'Borrado todo lo anterior a ese punto: ahora es el inicio.' : 'Borrado todo lo posterior a ese punto: ahora es el final.' });
  }

  function startRange() {
    if (ed.sel < 0) return;
    ed.range = ed.sel;
    drawVertices();
    updateToolbar();
    announce('Ahora toca el otro extremo del tramo que quieres rehacer.');
  }

  function finishRange(j) {
    const i = ed.range;
    ed.range = null;
    const lo = Math.min(i, j), hi = Math.max(i, j);
    if (hi - lo < 1) { drawVertices(); updateToolbar(); announce('Elige un punto distinto.'); return; }
    const mid = ed.follow ? streetPath(ed.coords[lo], ed.coords[hi]) : { pts: [ed.coords[hi]], street: false };
    const inner = mid.pts.slice(0, -1);
    commit(() => {
      ed.coords.splice(lo + 1, hi - lo - 1, ...inner);
      ed.sel = lo;
    }, { msg: mid.street ? 'Tramo rehecho por las calles. Arrastra los puntos si hace falta ajustarlo.' : 'Tramo reemplazado por una línea recta.' });
  }

  function reverse() { commit(() => { ed.coords.reverse(); ed.sel = ed.coords.length - 1 - ed.sel; }, { msg: 'Sentido invertido.' }); }
  function clearAll() {
    if (ed.coords.length && !window.confirm('¿Borrar todo el recorrido y empezar de cero?')) return;
    commit(() => { ed.coords = []; ed.sel = -1; }, { msg: 'Recorrido borrado. Toca el mapa para empezar.' });
  }
  function restoreTemplate() {
    if (!ed.template.length) return;
    commit(() => { ed.coords = ed.template.map((p) => p.slice()); ed.sel = ed.coords.length - 1; }, { msg: 'Recorrido restaurado.' });
  }
  function useTemplate(id) {
    const r = routeOf(id);
    if (!r) return;
    if (ed.coords.length && !window.confirm(`¿Reemplazar lo dibujado por el recorrido de la ruta ${r.code}?`)) return;
    commit(() => { ed.coords = r.coords.map((p) => p.slice()); ed.sel = ed.coords.length - 1; }, { msg: `Copiado el recorrido de la ruta ${r.code}.` });
    fitAll();
  }

  function onKey(e) {
    if (!ed || ed.mode !== 'edit') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && ed.sel >= 0) { e.preventDefault(); deleteSel(); }
    else if (e.key === 'Escape' && ed.range != null) { e.preventDefault(); ed.range = null; drawVertices(); updateToolbar(); announce('Cancelado.'); }
  }

  // ================================================================ drawing
  function drawAll() {
    tplLayer.clearLayers();
    lineLayer.clearLayers();
    if (ed.template.length > 1) {
      L.polyline(ed.template, { color: TEMPLATE_COLOR, weight: 4, opacity: 0.75, dashArray: '2 9', lineCap: 'round', interactive: false }).addTo(tplLayer);
    }
    const color = ed.mode === 'review' ? EDIT_COLOR : EDIT_COLOR;
    lineCase = L.polyline(ed.coords, { color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(lineLayer);
    lineMain = L.polyline(ed.coords, { color, weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(lineLayer);
    closing = null;
    if (ed.s.loop && ed.coords.length > 2) {
      closing = L.polyline([ed.coords[ed.coords.length - 1], ed.coords[0]], { color, weight: 3, opacity: 0.8, dashArray: '4 8', interactive: false }).addTo(lineLayer);
    }
    drawArrows();
    drawVertices();
    noteTip = null;
    updateNote();
  }

  // The user's description, shown as a label next to the middle of the route.
  function updateNote() {
    const text = cleanText(ed && ed.s.comment);
    const pts = ed ? ed.coords : [];
    if (!text || (pts.length < 2 && !(ed.s.kind === 'gone' && ed.template.length > 1))) {
      if (noteTip) { lineLayer.removeLayer(noteTip); noteTip = null; }
      return;
    }
    const line = pts.length > 1 ? pts : ed.template;
    const at = line[Math.floor(line.length / 2)];
    const shown = text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1)}…` : text;
    if (!noteTip) {
      noteTip = L.tooltip({ permanent: true, direction: 'top', offset: [0, -10], className: 'sg-note-tip', interactive: false })
        .setLatLng(at).setContent(h('span', null, shown));
      lineLayer.addLayer(noteTip);
    } else {
      noteTip.setLatLng(at).setContent(h('span', null, shown));
    }
  }

  function drawArrows() {
    arrowLayer.clearLayers();
    if (ed && ed.coords.length > 1) mapView.addArrows(ed.coords, EDIT_COLOR, arrowLayer, 150);
  }

  function updateLiveLine() {
    if (lineCase) lineCase.setLatLngs(ed.coords);
    if (lineMain) lineMain.setLatLngs(ed.coords);
    if (closing && ed.coords.length > 2) closing.setLatLngs([ed.coords[ed.coords.length - 1], ed.coords[0]]);
  }

  function vIcon(cls, label) {
    return L.divIcon({ className: 'mk-wrap', html: `<span class="sg-v ${cls}">${label || ''}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] });
  }

  function drawVertices() {
    vtxLayer.clearLayers();
    if (!ed || ed.mode !== 'edit' || !ed.coords.length || ed.s.kind === 'gone') return;
    const z = map.getZoom();
    const bounds = map.getBounds().pad(0.15);
    const n = ed.coords.length;
    let idx = [];
    let crowded = false;
    if (z >= VERTEX_ZOOM) {
      // thin out points that would overlap on screen (street traces are dense)
      let last = null;
      for (let i = 0; i < n; i++) {
        if (!bounds.contains(ed.coords[i])) { last = null; continue; }
        const q = map.latLngToContainerPoint(ed.coords[i]);
        if (last && Math.hypot(q.x - last.x, q.y - last.y) < 26) { crowded = true; continue; }
        idx.push(i);
        last = q;
      }
      if (idx.length > MAX_VERTEX_MARKERS) { crowded = true; idx = []; }
    } else crowded = n > 2;
    const must = new Set([0, n - 1]);
    if (ed.sel >= 0) must.add(ed.sel);
    if (ed.range != null) must.add(ed.range);
    for (const i of must) if (!idx.includes(i)) idx.push(i);
    if (toolbar) toolbar.querySelector('.sg-zoomhint').hidden = !crowded;

    // ghost handles between visible consecutive points, to insert a point by dragging
    if (z >= GHOST_ZOOM && !crowded) {
      const vis = new Set(idx);
      let ghosts = 0;
      for (let i = 0; i < n - 1 && ghosts < MAX_VERTEX_MARKERS; i++) {
        if (!vis.has(i) && !vis.has(i + 1)) continue;
        const a = map.latLngToContainerPoint(ed.coords[i]), b = map.latLngToContainerPoint(ed.coords[i + 1]);
        if (Math.hypot(a.x - b.x, a.y - b.y) < 36) continue;
        ghosts++;
        const mid = [(ed.coords[i][0] + ed.coords[i + 1][0]) / 2, (ed.coords[i][1] + ed.coords[i + 1][1]) / 2];
        const g = L.marker(mid, { icon: L.divIcon({ className: 'mk-wrap', html: '<span class="sg-ghost"></span>', iconSize: [22, 22], iconAnchor: [11, 11] }), draggable: true, keyboard: false, title: 'Arrastra para añadir un punto aquí', zIndexOffset: 200 });
        let snapShot = null;
        g.on('dragstart', () => {
          snapShot = { coords: ed.coords.map((p) => p.slice()), sel: ed.sel };
          ed.coords.splice(i + 1, 0, pt(g.getLatLng()));
        });
        g.on('drag', () => { ed.coords[i + 1] = pt(g.getLatLng()); updateLiveLine(); });
        g.on('dragend', () => {
          ed.undo.push(snapShot); ed.redo = [];
          ed.coords[i + 1] = pt(g.getLatLng());
          ed.sel = i + 1;
          afterEdit('Punto añadido.');
        });
        g.on('click', () => commit(() => { ed.coords.splice(i + 1, 0, mid); ed.sel = i + 1; }, { msg: 'Punto añadido en la mitad del tramo.' }));
        g.addTo(vtxLayer);
      }
    }

    for (const i of idx) {
      const cls = [
        i === 0 ? 'sg-v--start' : '', i === n - 1 && n > 1 ? 'sg-v--end' : '',
        i === ed.sel ? 'is-sel' : '', i === ed.range ? 'is-range' : '',
      ].join(' ');
      const label = i === 0 ? 'A' : i === n - 1 && n > 1 ? 'B' : '';
      const m = L.marker(ed.coords[i], {
        icon: vIcon(cls, label), draggable: true, keyboard: false, zIndexOffset: i === ed.sel ? 900 : 400,
        title: `Punto ${i + 1}. Tócalo para seleccionarlo, arrástralo para moverlo.`,
      });
      let snapShot = null;
      m.on('click', () => select(i));
      m.on('dragstart', () => { snapShot = { coords: ed.coords.map((p) => p.slice()), sel: ed.sel }; });
      m.on('drag', () => { ed.coords[i] = pt(m.getLatLng()); updateLiveLine(); });
      m.on('dragend', () => {
        ed.undo.push(snapShot); ed.redo = [];
        ed.coords[i] = pt(m.getLatLng());
        ed.sel = i;
        afterEdit('Punto movido.');
      });
      m.addTo(vtxLayer);
    }
  }

  function fitAll() {
    const all = [...ed.coords, ...ed.template];
    if (all.length) mapView.fit(all, insets());
  }

  // ================================================================ toolbar over the map
  function tbtn(id, ic, label, onclick, extra = {}) {
    return h('button', { type: 'button', class: 'sg-tbtn', 'data-act': id, onclick, title: label, ...extra }, icon(ic, { size: 18 }), h('span', null, label));
  }

  function buildToolbar() {
    toolbar = h('div', { class: 'sg-toolbar', role: 'toolbar', 'aria-label': 'Herramientas de dibujo' },
      h('p', { class: 'sg-hint', id: 'sgHint' }),
      h('div', { class: 'sg-row' },
        tbtn('undo', 'undo', 'Deshacer', undo),
        tbtn('redo', 'redo', 'Rehacer', redo),
        tbtn('follow', 'street', 'Seguir calles', () => { ed.follow = !ed.follow; updateToolbar(); announce(ed.follow ? 'Los tramos nuevos siguen las calles.' : 'Los tramos nuevos van en línea recta.'); }, { 'aria-pressed': 'true' }),
        tbtn('fit', 'expand', 'Ver todo', fitAll),
        tbtn('done', 'check', 'Listo', () => { if (!desktopMq.matches) sheet.setSnap('full'); const f = panel.querySelector('#sgName, #sgComment'); if (f) f.focus({ preventScroll: false }); }, { class: 'sg-tbtn sg-tbtn--primary' })),
      h('div', { class: 'sg-row sg-row--sel', hidden: true },
        tbtn('del', 'trash', 'Borrar punto', deleteSel),
        tbtn('range', 'reroute', 'Rehacer tramo', startRange),
        tbtn('cutBefore', 'cutl', 'Borrar antes', () => cut('before')),
        tbtn('cutAfter', 'cutr', 'Borrar después', () => cut('after'))),
      h('p', { class: 'sg-zoomhint', hidden: true }, 'Acerca el mapa para ver y mover los puntos.'));
    mapHost.appendChild(toolbar);
    updateToolbar();
  }

  function updateToolbar() {
    if (!toolbar || !ed) return;
    const q = (a) => toolbar.querySelector(`[data-act="${a}"]`);
    q('undo').disabled = !ed.undo.length;
    q('redo').disabled = !ed.redo.length;
    q('follow').setAttribute('aria-pressed', String(ed.follow));
    const hasSel = ed.sel >= 0 && ed.coords.length > 0;
    toolbar.querySelector('.sg-row--sel').hidden = !hasSel;
    q('cutBefore').disabled = ed.sel <= 0;
    q('cutAfter').disabled = ed.sel >= ed.coords.length - 1;
    q('range').disabled = ed.coords.length < 2;
    q('range').setAttribute('aria-pressed', String(ed.range != null));
    toolbar.hidden = ed.s.kind === 'gone';
    let hint;
    if (ed.range != null) hint = 'Toca el otro extremo del tramo (otro punto naranja). Se trazará de nuevo entre los dos.';
    else if (!ed.coords.length) hint = 'Toca el mapa donde empieza la ruta.';
    else hint = `Toca el mapa para seguir el recorrido desde el punto ${ed.sel === ed.coords.length - 1 ? 'B (final)' : ed.sel + 1}.`;
    toolbar.querySelector('#sgHint').textContent = hint;
  }

  // ================================================================ panel (sheet body)
  function summaryText() {
    if (!ed) return '';
    if (ed.mode === 'review') return 'Sugerencia recibida';
    if (ed.s.kind === 'gone') return `Avisar: ruta ${ed.s.code} ya no opera`;
    return `${ed.coords.length ? fmtKm(lengthM(ed.coords)) : 'Sin dibujar'} · ${ed.coords.length} ${plural(ed.coords.length, 'punto', 'puntos')}`;
  }

  function field(id, label, input, hint) {
    return h('div', { class: 'sg-field' }, h('label', { for: id }, label), input, hint ? h('p', { class: 'sg-help', id: `${id}Help` }, hint) : null);
  }

  function textInput(id, key, max, attrs = {}) {
    return h('input', {
      id, type: 'text', class: 'sg-input', value: ed.s[key] || '', maxlength: String(max), autocomplete: 'off', ...attrs,
      oninput: (e) => { ed.s[key] = e.target.value; ed.dirty = true; ed.shared = null; scheduleSave(); },
    });
  }

  function statsEl() {
    if (ed.s.kind === 'gone' || ed.coords.length < 2) return null;
    const items = [h('li', null, h('strong', null, fmtKm(lengthM(ed.coords))), ' de recorrido')];
    if (ed.template.length > 1) {
      const c = compareLines(ed.template, ed.coords);
      items.push(h('li', null, h('strong', null, pct(c.kept)), ' del trazado actual se mantiene'));
      items.push(h('li', null, h('strong', null, fmtKm(Math.max(0, (1 - c.shared) * c.newKm * 1000))), ' por calles nuevas'));
    }
    return h('ul', { class: 'sg-stats' }, items);
  }

  function renderPanel() {
    if (!ed) return;
    panel.hidden = false;
    document.getElementById('sheetSummary').textContent = summaryText();
    if (ed.mode === 'review') { panel.replaceChildren(reviewView()); return; }
    const s = ed.s;
    const r = s.routeId ? routeOf(s.routeId) : null;
    const color = safeColor(r && r.color);
    const kinds = r ? ['fix', 'gone'] : ['new'];
    const kindRadios = h('fieldset', { class: 'sg-kinds' }, h('legend', null, '¿Qué quieres sugerir?'),
      kinds.map((k) => h('label', { class: 'sg-kind' },
        h('input', { type: 'radio', name: 'sgKind', value: k, checked: s.kind === k, onchange: () => { s.kind = k; ed.dirty = true; ed.shared = null; drawAll(); renderPanel(); updateToolbar(); scheduleSave(); } }),
        h('span', null, k === 'fix' ? 'El recorrido cambió' : k === 'gone' ? 'Esta ruta ya no pasa / no opera' : 'Una ruta que no está en Cupo'))));

    const head = h('header', { class: 'sg-head' },
      h('button', { type: 'button', class: 'back-btn', onclick: cancel }, icon('back', { size: 18 }), 'Salir del editor'),
      h('div', { class: 'sg-title-row' },
        r ? h('span', { class: 'chip chip--xl', style: { '--c': color, '--on': textOn(color) } }, r.code) : h('span', { class: 'sg-newbadge' }, icon('pin', { size: 26 })),
        h('div', null,
          h('p', { class: 'sg-kicker' }, 'Sugerencia para la comunidad'),
          h('h2', { class: 'rdetail-name' }, r ? `Ruta ${r.code}` : 'Ruta nueva'),
          r ? h('p', { class: 'muted small' }, r.name) : null)));

    const how = s.kind === 'gone' ? h('p', { class: 'note' }, icon('info', { size: 16 }), 'No necesitas dibujar nada. Cuéntanos desde cuándo dejó de pasar o qué la reemplazó.')
      : h('details', { class: 'sg-how', open: !ed.undo.length },
        h('summary', null, 'Cómo dibujar'),
        h('ul', { class: 'tips' },
          r ? h('li', null, 'La línea naranja es tu propuesta; la gris punteada es el recorrido que tiene Cupo hoy.') : null,
          h('li', null, 'Toca el mapa para añadir un tramo. Con "Seguir calles" el tramo va por las calles; si no, en línea recta.'),
          h('li', null, 'Toca un punto naranja para seleccionarlo: los toques siguientes continúan desde ahí.'),
          h('li', null, 'Arrastra un punto para moverlo, o un punto blanco pequeño para añadir uno en la mitad.'),
          h('li', null, 'Para cambiar una parte: selecciona un punto, toca "Rehacer tramo" y luego el otro extremo.'),
          h('li', null, 'Las flechas muestran el sentido del bus. A es el inicio y B el final.')));

    const tools = s.kind === 'gone' ? null : h('div', { class: 'sg-tools' },
      h('button', { type: 'button', class: 'btn', onclick: reverse, disabled: ed.coords.length < 2 }, icon('swap', { size: 18 }), 'Invertir sentido'),
      ed.template.length > 1 ? h('button', { type: 'button', class: 'btn', onclick: restoreTemplate }, icon('undo', { size: 18 }), 'Volver al recorrido actual') : null,
      h('button', { type: 'button', class: 'btn', onclick: clearAll, disabled: !ed.coords.length }, icon('trash', { size: 18 }), 'Empezar de cero'),
      field('sgTpl', 'Copiar el recorrido de otra ruta como base',
        h('select', { id: 'sgTpl', class: 'sg-input', onchange: (e) => { if (e.target.value) useTemplate(e.target.value); e.target.value = ''; } },
          h('option', { value: '' }, 'Elegir ruta…'),
          getRoutes().map((x) => h('option', { value: x.id }, `${x.code} · ${x.name}`)))));

    const descField = field('sgComment', s.kind === 'gone' ? 'Cuéntanos qué pasó *' : 'Describe tu sugerencia *',
      h('textarea', {
        id: 'sgComment', class: 'sg-input', rows: '3', maxlength: String(LIMITS.comment), required: true,
        placeholder: s.kind === 'gone' ? 'Ej.: Desde noviembre ya no entra al barrio, la reemplazó la P8.'
          : s.kind === 'new' ? 'Ej.: Sale de Lusitania, baja por la Cl 45 y llega al centro por la Kr 15.'
            : 'Ej.: Desde noviembre sube por la Cl 105 hasta la Kr 5.',
        oninput: (e) => { s.comment = e.target.value; ed.dirty = true; ed.shared = null; updateNote(); scheduleSave(); },
      }, s.comment || ''),
      'Se muestra junto a la ruta en el mapa para que se entienda tu cambio. No escribas datos personales.');

    const form = h('div', { class: 'sg-form' },
      kindRadios,
      descField,
      s.kind === 'new' ? field('sgName', 'Nombre o barrios que recorre *', textInput('sgName', 'name', LIMITS.name, { placeholder: 'Ej.: Lusitania – Cañaveral – Centro', required: true })) : null,
      s.kind === 'new' ? h('div', { class: 'sg-two' },
        field('sgCode', 'Número o código', textInput('sgCode', 'code', LIMITS.code, { placeholder: 'Ej.: 12B' })),
        field('sgCompany', 'Empresa', textInput('sgCompany', 'company', LIMITS.company, { placeholder: 'Ej.: Lusitania' }))) : null,
      s.kind !== 'gone' ? h('label', { class: 'sg-check' },
        h('input', { type: 'checkbox', checked: !!s.loop, onchange: (e) => { s.loop = e.target.checked; ed.dirty = true; ed.shared = null; drawAll(); scheduleSave(); } }),
        h('span', null, 'Es circular: al llegar al final (B) vuelve al inicio (A)')) : null);

    const errs = ed.errors.length ? h('div', { class: 'notice', role: 'alert' }, icon('alert', { size: 20 }), h('ul', null, ed.errors.map((e) => h('li', null, e))), h('span')) : null;

    panel.replaceChildren(h('div', { class: 'sg' },
      head, how, statsEl(), tools, form, errs,
      ed.shared ? shareBox() : h('div', { class: 'sg-actions' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: finish }, icon('check', { size: 18 }), remoteEnabled() ? 'Terminar y enviar' : 'Terminar y compartir'),
        h('button', { type: 'button', class: 'btn', onclick: () => { persistDraft(); announce('Borrador guardado en este teléfono.'); renderPanel(); } }, 'Guardar borrador')),
      h('p', { class: 'fine' }, ed.status === 'sent' ? 'Ya enviaste esta sugerencia. Si la cambias y terminas otra vez, se envía como una nueva.' : ed.status === 'shared' ? 'Ya compartiste esta sugerencia. Si la cambias, compártela de nuevo.' : 'Se guarda sola en este teléfono mientras dibujas. Nadie más la ve hasta que la compartas.')));
  }

  function currentSuggestion() {
    return makeSuggestion({ ...ed.s, coords: ed.coords });
  }

  function finish() {
    const s = currentSuggestion();
    const errs = validateSuggestion(s, routeIds());
    if (s.comment.length < MIN_DESC) errs.push(s.kind === 'gone' ? 'Cuéntanos qué pasó con la ruta (unas palabras).' : 'Describe tu sugerencia en unas palabras: qué cambia y por dónde.');
    ed.errors = errs;
    if (errs.length) { renderPanel(); announce(`Falta algo: ${errs[0]}`); return; }
    const link = suggestionLink(s, location.href.split('#')[0]);
    ed.shared = { s, link, sent: false };
    ed.status = 'shared';
    ed.dirty = false;
    upsertStored(s, 'shared');
    renderPanel();
    const box = panel.querySelector('.sg-share');
    if (box) box.scrollIntoView({ block: 'nearest' });
    if (remoteEnabled()) send(s, panel.querySelector('.sg-status'));
    else announce('Sugerencia lista. Compártela con el enlace o descárgala.');
  }

  function shareBox() {
    const { s, link } = ed.shared;
    const status = h('p', { class: 'sg-status', role: 'status' });
    const shareText = `Sugerencia para Cupo: ${KIND_LABEL[s.kind]}${s.code ? ` · ruta ${s.code}` : ''}${s.name && s.kind === 'new' ? ` · ${s.name}` : ''}`;
    const canShare = typeof navigator.share === 'function';
    return h('section', { class: 'sg-share', 'aria-label': 'Compartir sugerencia' },
      h('h3', null, 'Tu sugerencia está lista'),
      h('p', { class: 'small' }, remoteEnabled()
        ? 'La enviamos a Cupo para revisarla. Si quieres, compártela también con este enlace.'
        : 'Envía este enlace a quien mantiene Cupo (por WhatsApp o correo). Al abrirlo verá tu recorrido sobre el mapa.'),
      h('label', { class: 'sr-only', for: 'sgLink' }, 'Enlace de la sugerencia'),
      h('input', { id: 'sgLink', class: 'sg-input sg-link', type: 'text', readonly: true, value: link, onfocus: (e) => e.target.select() }),
      h('div', { class: 'sg-actions' },
        remoteEnabled() && !ed.shared.sent ? h('button', { type: 'button', class: 'btn btn--primary sg-resend', onclick: () => send(s, status) }, 'Enviar a Cupo') : null,
        canShare ? h('button', { type: 'button', class: `btn ${remoteEnabled() ? '' : 'btn--primary'}`, onclick: async () => {
          try { await navigator.share({ title: 'Sugerencia para Cupo', text: shareText, url: link }); status.textContent = 'Compartida.'; } catch (e) { if (e && e.name !== 'AbortError') status.textContent = 'No se pudo abrir el menú de compartir. Copia el enlace.'; }
        } }, 'Compartir') : null,
        h('button', { type: 'button', class: `btn ${canShare || remoteEnabled() ? '' : 'btn--primary'}`, onclick: () => copy(link, status) }, 'Copiar enlace'),
        h('button', { type: 'button', class: 'btn', onclick: () => download(s) }, 'Descargar archivo')),
      status,
      h('button', { type: 'button', class: 'btn btn--dark', onclick: exit }, 'Cerrar el editor'));
  }

  async function copy(text, status) {
    try { await navigator.clipboard.writeText(text); status.textContent = 'Enlace copiado.'; } catch {
      const inp = panel.querySelector('#sgLink');
      if (inp) { inp.focus(); inp.select(); }
      status.textContent = 'Selecciona el enlace y cópialo.';
    }
    announce(status.textContent);
  }

  function download(s) {
    const blob = new Blob([JSON.stringify(s, null, 1)], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `cupo-sugerencia-${(s.code || s.kind).replace(/[^\w-]+/g, '')}-${s.id}.json` });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function send(s, status) {
    const btn = panel.querySelector('.sg-resend');
    if (btn) btn.disabled = true;
    if (status) status.textContent = 'Enviando…';
    let msg;
    try {
      await sendSuggestion(s); // 'dup' = this exact suggestion already arrived
      msg = '¡Gracias! Recibimos tu sugerencia. La revisaremos pronto.';
      upsertStored(s, 'sent');
      if (ed && ed.shared && ed.shared.s.id === s.id) { ed.shared.sent = true; ed.wasSent = true; ed.status = 'sent'; }
      if (btn) btn.remove();
    } catch (err) {
      msg = `${err && err.message ? err.message : 'No pudimos enviarla.'} Puedes intentar de nuevo, o compartir el enlace.`;
      if (btn) btn.disabled = false;
    }
    if (status && status.isConnected) status.textContent = msg;
    announce(msg);
  }

  function persistDraft() {
    if (!ed || ed.mode !== 'edit') return;
    if (!ed.coords.length && !ed.s.comment && !ed.s.name) return; // nothing worth keeping yet
    if (!upsertStored(currentSuggestion(), (ed.status === 'shared' || ed.status === 'sent') && !ed.dirty ? ed.status : 'draft')) {
      announce('No hay espacio para guardar el borrador en este navegador.');
    }
  }
  function scheduleSave() {
    // editing a suggestion that was already sent starts a new one; the sent one stays as it was
    if (ed && ed.wasSent && ed.dirty) { ed.s = { ...ed.s, id: newId() }; ed.wasSent = false; ed.status = 'draft'; }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persistDraft, 800);
    document.getElementById('sheetSummary').textContent = summaryText();
  }

  // ================================================================ review view
  function reviewView() {
    const s = ed.s;
    const r = s.routeId ? routeOf(s.routeId) : null;
    const color = safeColor(r && r.color);
    const c = r && ed.coords.length > 1 ? compareLines(ed.template, ed.coords) : null;
    const created = s.created && !Number.isNaN(Date.parse(s.created)) ? new Date(s.created).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
    const rows = [
      ['Tipo', KIND_LABEL[s.kind] || '—'],
      ['Ruta', r ? `${r.code} · ${r.name}` : s.kind === 'new' ? [s.code, s.name].filter(Boolean).join(' · ') : s.routeId],
      ['Empresa', s.kind === 'new' ? s.company : ''],
      ['Recorrido', ed.coords.length > 1 ? `${fmtKm(lengthM(ed.coords))}${s.loop ? ' · circular' : ''}` : ''],
      ['Comparado con Cupo', c ? `Mantiene ${pct(c.kept)} del trazado actual · ${fmtKm(Math.max(0, (1 - c.shared) * c.newKm * 1000))} por calles nuevas` : ''],
      ['Fecha', created],
      ['Datos de Cupo usados', s.dataVersion],
      ['Identificador', s.id],
    ].filter(([, v]) => v);
    return h('div', { class: 'sg' },
      h('button', { type: 'button', class: 'back-btn', onclick: exit }, icon('back', { size: 18 }), 'Cerrar'),
      h('header', { class: 'sg-title-row' },
        r ? h('span', { class: 'chip chip--xl', style: { '--c': color, '--on': textOn(color) } }, r.code) : h('span', { class: 'sg-newbadge' }, icon('pin', { size: 26 })),
        h('div', null, h('p', { class: 'sg-kicker' }, 'Sugerencia de la comunidad'), h('h2', { class: 'rdetail-name' }, KIND_LABEL[s.kind] || 'Sugerencia'))),
      ed.errors.length ? h('div', { class: 'notice', role: 'alert' }, icon('alert', { size: 20 }), h('ul', null, ed.errors.map((e) => h('li', null, e))), h('span')) : null,
      s.comment ? h('blockquote', { class: 'sg-quote' }, s.comment) : null,
      ed.coords.length > 1 ? h('p', { class: 'note' }, icon('info', { size: 16 }), r ? 'Naranja: la propuesta. Gris punteado: el recorrido que tiene Cupo hoy.' : 'Naranja: el recorrido propuesto.') : null,
      h('dl', { class: 'kvs' }, rows.map(([k, v]) => h('div', { class: 'kv' }, h('dt', null, k), h('dd', null, v)))),
      ed.errors.length ? null : h('div', { class: 'sg-actions' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: () => download(makeSuggestion({ ...s, coords: ed.coords })) }, 'Descargar archivo'),
        h('button', { type: 'button', class: 'btn', onclick: () => {
          const copyS = makeSuggestion({ ...s, id: newId(), created: undefined, coords: ed.coords });
          openEditor(copyS, ed.template);
        } }, 'Editar a partir de esta')),
      ed.errors.length ? null : h('p', { class: 'fine' }, 'Para aplicarla a los datos: descarga el archivo y corre "py -3 tools/apply_suggestion.py <archivo>" y luego "py -3 tools/build_data.py".'));
  }

  // ================================================================ "Mis sugerencias" (routes tab)
  function mineList() {
    const list = loadStore();
    const wrap = h('section', { class: 'sg-mine', 'aria-label': 'Sugerencias de rutas' });
    const fileInput = h('input', {
      type: 'file', accept: '.json,application/json', class: 'sr-only', id: 'sgFile', onchange: async (e) => {
        const f = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!f) return;
        try {
          if (f.size > 2e6) throw new Error('grande');
          openReview(parseSuggestionText(await f.text()), 'file');
        } catch { announce('Ese archivo no es una sugerencia de Cupo.'); window.alert('Ese archivo no es una sugerencia de Cupo.'); }
      },
    });
    wrap.append(
      h('div', { class: 'sg-mine-head' },
        h('button', { type: 'button', class: 'btn btn--dark', onclick: () => startNew() }, icon('pin', { size: 18 }), 'Sugerir una ruta nueva'),
        h('label', { class: 'btn', for: 'sgFile' }, 'Abrir archivo'), fileInput),
      h('p', { class: 'fine' }, '¿Una ruta cambió de recorrido? Ábrela y toca "Sugerir cambio".'));
    if (list.length) {
      wrap.append(h('p', { class: 'list-head' }, 'Mis sugerencias'),
        h('ul', { class: 'route-list' }, list.map(({ s, status, updated }) => {
          const r = s.routeId ? routeOf(s.routeId) : null;
          const title = s.kind === 'new' ? (s.name || 'Ruta nueva sin nombre') : `Ruta ${s.code || s.routeId}`;
          const date = new Date(updated).toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
          return h('li', { class: 'sg-mine-item' },
            h('button', { type: 'button', class: 'route-item', onclick: () => resume(s.id) },
              r ? h('span', { class: 'chip', style: { '--c': safeColor(r.color), '--on': textOn(safeColor(r.color)) } }, r.code) : h('span', { class: 'chip', style: { '--c': EDIT_COLOR, '--on': '#fff' } }, '+'),
              h('span', { class: 'route-item-txt' }, h('strong', null, title),
                s.comment ? h('span', { class: 'sg-mine-desc' }, `«${s.comment}»`) : null,
                h('span', null, `${KIND_LABEL[s.kind]} · ${status === 'draft' ? 'borrador' : status === 'sent' ? 'enviada' : 'compartida'} · ${date}`)),
              icon('chevron', { size: 18, cls: 'route-item-chev' })),
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Borrar sugerencia: ${title}`, onclick: () => {
              if (window.confirm(`¿Borrar "${title}" de este teléfono?`)) { removeStored(s.id); wrap.replaceWith(mineList()); }
            } }, icon('trash', { size: 18 })));
        })));
    }
    return wrap;
  }

  return { active, startFix, startNew, resume, openReview, handleHash, mineList, exit, cancel, summaryText };
}
