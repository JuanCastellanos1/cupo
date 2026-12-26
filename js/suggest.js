// Community route reports, kept deliberately simple: say what is wrong, tap the map, write one line, send.
// Pure helpers live in suggest-core.js. The app (app.js) owns tabs and the sheet; this module takes over
// the map and the sheet body while it is open (onEnter / onExit).
//
// Steps: 'pick' (what is wrong with this route) -> 'draw' (tap the map; segments follow the streets)
//        -> 'describe' (one sentence, plus a name for a new route) -> 'done'.
// A received link (#sug=...) opens a read-only 'review' view.
import { h, icon, safeColor, textOn } from './dom.js';
import { snap as walkSnap, route as walkRoute } from './walk.js';
import { loadStreets } from './address.js';
import {
  makeSuggestion, validateSuggestion, suggestionLink, suggestionFromHash,
  lengthM, simplify, LIMITS, MAX_POINTS, cleanText, hav,
} from './suggest-core.js';
import {
  buildNet, checkNet, netToRoute, cloneNet, netSignature, setDirection, tramoAt, nodeAt, attachPoint, addTramo, lengthOf,
} from './tramos.js';
import { remoteEnabled, sendSuggestion } from './remote.js';
import { createCombobox } from './combobox.js';

const STORE = 'cupo.suggestions.v1';
const DRAW_COLOR = '#C2410C';
const BASE_COLOR = '#4B5563';
const SNAP_M = 120;
const MIN_DESC = 8;
const LOOP_M = 150;
const EDIT_ZOOM = 14;   // a fix edits the route's pieces: taps choose one from this zoom in (farther out they zoom in)
const ON_LINE_PX = 14;  // half a finger: a tap this close to the line is on it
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
    if (card) { card.remove(); card = null; }
    document.body.classList.remove('sg-card-on');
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
    if (ed.net) ed.check = checkNet(ed.net);
    drawAll();
    renderToolbar();
    renderCard();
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
  const TRACE = { trace: true }; // buses use tunnels and viaducts: follow every street, not only the walkable ones
  const round6 = (v) => Math.round(v * 1e6) / 1e6;

  function snapPt(p) {
    const g = getWalk();
    const sp = g ? walkSnap(g, { lat: p[0], lng: p[1] }, 60, TRACE) : null;
    return sp ? [round6(sp.lat), round6(sp.lng)] : p;
  }

  function streetPath(a, b) {
    const g = getWalk();
    const sa = g && walkSnap(g, { lat: a[0], lng: a[1] }, SNAP_M, TRACE);
    const sb = g && walkSnap(g, { lat: b[0], lng: b[1] }, SNAP_M, TRACE);
    const r = sa && sb ? walkRoute(g, sa, sb, 15000, TRACE) : null;
    if (!r || r.path.length < 2) return [b];
    const path = r.path.slice(0, -1);
    path.push([sb.lat, sb.lng]);
    const simp = simplify(path, 2).slice(1).map(([la, lo]) => [round6(la), round6(lo)]);
    return simp.length ? simp : [b];
  }

  const drawn = () => (ed.taps.length ? [ed.taps[0], ...ed.segs.flat()] : []);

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

  // ================================================================ fixing: the route cut into minitramos
  // The route is shown as short pieces. Tap one to choose which way the bus runs it (this way, the other
  // way, both) or to delete it. "Dibujar tramo" adds a new piece along the streets, starting on the route
  // or anywhere. Red dots mark where the line is cut; when there are none, the pieces join into one route.
  const ONE_COLOR = '#C2410C';   // one way
  const BOTH_COLOR = '#7C3AED';  // both ways
  const SEL_COLOR = '#FACC15';
  const canvasR = L.canvas({ padding: 0.4 });
  const edited = () => !!(ed && ed.kind === 'fix' && ed.net && netSignature(ed.net) !== ed.baseSig);
  const editing = () => !!(ed && ed.kind === 'fix' && ed.step === 'draw' && ed.net);
  const tramoById = (id) => (ed && ed.net ? ed.net.tramos.find((t) => t.id === id) : null);

  /** Meters per screen pixel at the current zoom. */
  function mpp() {
    return 156543.03 * Math.cos(map.getCenter().lat * Math.PI / 180) / Math.pow(2, map.getZoom());
  }
  const fingerM = () => Math.max(15, ON_LINE_PX * 2 * mpp());

  // street corners ("Calle 56 con Carrera 33"): the route is cut there, so a piece is a block with a name
  let corners = null;
  function loadCorners() {
    if (corners) return Promise.resolve(corners);
    return loadStreets().then((d) => {
      const out = [];
      for (const table of Object.values(d)) for (const [k, v] of Object.entries(table)) for (const q of (Array.isArray(v[0]) ? v : [v])) out.push([q[0], q[1], k]);
      corners = out;
      return corners;
    });
  }

  function startFixEditor() {
    ed.kind = 'fix';
    ed.baseNet = buildNet(ed.route.coords, { loop: !!ed.route.loop, corners });
    ed.baseSig = netSignature(ed.baseNet);
    ed.net = cloneNet(ed.baseNet);
    ed.hist = []; ed.sel = null; ed.more = []; ed.pen = null; ed.touched = [];
    ed.check = checkNet(ed.net);
    if (!corners) {
      // the corners arrive a moment later: cut the route again by blocks if nothing was changed yet
      const mine = ed;
      loadCorners().then(() => {
        if (ed !== mine || ed.kind !== 'fix' || ed.hist.length || ed.pen) return;
        startFixEditor();
        if (ed.step === 'draw') refreshEdit();
      }).catch(() => {});
    }
  }

  /** "C56|K33" -> ["Calle 56", "Carrera 33"]. */
  const STREET_KIND = { C: 'Calle', K: 'Carrera', T: 'Transversal', D: 'Diagonal', V: 'Circunvalar' };
  const streetsOf = (key) => (key ? key.split('|').map((k) => `${STREET_KIND[k[0]] || ''} ${k.slice(1)}`.trim()) : null);

  /** A name for the stretch between two nodes: "Carrera 33, de la Calle 56 a la Calle 58", or null. */
  function stretchName(u, v) {
    const labels = ed.net.labels || {};
    const A = streetsOf(labels[u]), B = streetsOf(labels[v]);
    if (!A || !B) return null;
    const common = A.find((x) => B.includes(x));
    if (common) {
      const from = A.find((x) => x !== common), to = B.find((x) => x !== common);
      if (from && to && from !== to) return `${common}, de la ${from} a la ${to}`;
      return null;
    }
    return `De la ${A.join(' con ')} a la ${B.join(' con ')}`;
  }

  /** Live pieces at each node. */
  function piecesAt() {
    const at = {};
    for (const t of ed.net.tramos) if (t.fwd + t.bwd > 0) for (const nd of [t.a, t.b]) (at[nd] = at[nd] || []).push(t);
    return at;
  }

  /**
   * The blocks between the marked ones and a block farther along the route (shortest way along the
   * route, at most ~700 m), not counting either end. null when there is no such way.
   */
  function blocksBetween(chosenIds, target) {
    const chosen = new Set(chosenIds);
    const at = piecesAt();
    const dist = {}, prev = {};
    const open = [];
    for (const id of chosenIds) { const t = tramoById(id); for (const nd of [t.a, t.b]) { dist[nd] = 0; open.push(nd); } }
    const goal = new Set([target.a, target.b]);
    while (open.length) {
      open.sort((x, y) => dist[x] - dist[y]);
      const nd = open.shift();
      if (goal.has(nd)) {
        const out = [];
        for (let k = nd; prev[k]; k = prev[k].from) out.push(prev[k].t.id);
        return out;
      }
      for (const t of at[nd] || []) {
        if (chosen.has(t.id) || t.id === target.id) continue;
        const nx = t.a === nd ? t.b : t.a;
        const d = dist[nd] + lengthOf(t.coords);
        if (d > 700 || (dist[nx] != null && dist[nx] <= d)) continue;
        dist[nx] = d; prev[nx] = { from: nd, t };
        open.push(nx);
      }
    }
    return null;
  }

  /** The block that continues the marked stretch straight past its end node nd (or null). */
  function nextBlock(sl, nd) {
    const chosen = new Set(selIds());
    const end = sl.run.find((x) => x.t.a === nd || x.t.b === nd);
    if (!end) return null;
    const q = ed.net.nodes[nd];
    const far = (t, from) => { const c = t.coords; return t.a === from ? c[Math.min(c.length - 1, 3)] : c[Math.max(0, c.length - 4)]; };
    const back = far(end.t, nd);
    const inx = q[1] - back[1], iny = q[0] - back[0];
    let best = null, bd = -2;
    for (const t of piecesAt()[nd] || []) {
      if (chosen.has(t.id)) continue;
      const o = far(t, nd);
      const ox = o[1] - q[1], oy = o[0] - q[0];
      const dot = (inx * ox + iny * oy) / ((Math.hypot(inx, iny) * Math.hypot(ox, oy)) || 1);
      if (dot > bd) { bd = dot; best = t; }
    }
    return bd > 0.3 ? best : null;          // only straight on (or a gentle bend), never a turn back
  }

  function extendTo(nd) {
    const sl = selection();
    const t = sl && nextBlock(sl, nd);
    if (!t) return;
    ed.more = [...(ed.more || []), t.id];
    refreshEdit();
    const c = t.coords;
    keepVisible(t.a === nd ? c[c.length - 1] : c[0], 60);
    announce(`Sumaste otra cuadra: ${selIds().length} marcadas.`);
  }

  const selIds = () => [ed.sel, ...(ed.more || [])].filter((id) => id != null && tramoById(id));

  /**
   * The chosen pieces as one stretch: run = [{ t, along }] in order (along: the piece runs a -> b
   * the same way as the stretch), the end nodes, and the length. null when nothing is chosen.
   */
  function selection() {
    const ts = selIds().map(tramoById);
    if (!ts.length) return null;
    const deg = {};
    for (const t of ts) for (const nd of [t.a, t.b]) deg[nd] = (deg[nd] || 0) + 1;
    const ends = Object.keys(deg).filter((nd) => deg[nd] === 1).map(Number);
    let run = null;
    if (ends.length === 2 && Object.values(deg).every((d) => d <= 2)) {
      const left = new Set(ts);
      run = [];
      let at = ends[0];
      while (left.size) {
        const t = [...left].find((x) => x.a === at || x.b === at);
        if (!t) { run = null; break; }
        const along = t.a === at;
        run.push({ t, along });
        at = along ? t.b : t.a;
        left.delete(t);
      }
    }
    if (!run) {
      // not one straight stretch: orient each piece like the main one
      const m = ts[0];
      const vx = (t) => [t.coords[t.coords.length - 1][1] - t.coords[0][1], t.coords[t.coords.length - 1][0] - t.coords[0][0]];
      const r = vx(m);
      run = ts.map((t) => { const v = vx(t); return { t, along: v[0] * r[0] + v[1] * r[1] >= 0 }; });
      return { run, u: m.a, v: m.b, len: ts.reduce((x, t) => x + lengthOf(t.coords), 0) };
    }
    // keep the main piece running a -> b, so its buttons keep their meaning
    const main = run.find((x) => x.t.id === ed.sel);
    if (main && !main.along) { run.reverse(); for (const x of run) x.along = !x.along; }
    const f = run[0], l = run[run.length - 1];
    return { run, u: f.along ? f.t.a : f.t.b, v: l.along ? l.t.b : l.t.a, len: ts.reduce((x, t) => x + lengthOf(t.coords), 0) };
  }

  function remember() {
    ed.hist.push({ net: cloneNet(ed.net), sel: ed.sel, more: [...(ed.more || [])] });
    if (ed.hist.length > 60) ed.hist.shift();
  }

  function refreshEdit() {
    if (ed && ed.net) ed.check = checkNet(ed.net);
    drawAll(); renderToolbar(); renderCard(); renderPanel();
  }

  function editTap(p) {
    if (map.getZoom() < EDIT_ZOOM) {
      zoomTo(p, DRAW_ZOOM);
      announce(ed.pen ? 'Acercamos el mapa. Ahora toca dónde empieza la calle nueva.' : 'Acercamos el mapa. Ahora toca una cuadra de la ruta.');
      return;
    }
    if (ed.pen) { penTap(p); return; }
    const hit = tramoAt(ed.net, p, fingerM());
    if (!hit) {
      ed.sel = null; ed.more = [];
      refreshEdit();
      announce('Toca justo sobre la línea de la ruta. Para agregar una calle, toca Dibujar calle.');
      flashHint();
      return;
    }
    const id = hit.t.id;
    const chosen = selIds();
    const touches = chosen.some((x) => { const c = tramoById(x); return [c.a, c.b].some((nd) => nd === hit.t.a || nd === hit.t.b); });
    if (chosen.includes(id)) {
      const rest = chosen.filter((x) => x !== id);
      ed.sel = rest.length ? rest[0] : null; ed.more = rest.slice(1);
      refreshEdit();
      announce(rest.length ? `Quitaste esa cuadra. Quedan ${rest.length === 1 ? 'una marcada' : `${rest.length} marcadas`}.` : 'Ya no hay nada marcado.');
      return;
    }
    // a block next to the marked ones, or farther along the route: mark it and every block in between
    const fill = chosen.length ? (touches ? [] : blocksBetween(chosen, hit.t)) : null;
    if (fill) {
      ed.more = [...(ed.more || []), ...fill, id];
      refreshEdit();
      keepVisible(hit.at.p, 40);
      announce(`Quedaron marcadas ${selIds().length} cuadras seguidas. Abajo eliges qué pasa con todas.`);
      return;
    }
    ed.sel = id; ed.more = [];
    refreshEdit();
    keepVisible(hit.at.p, 40);
    announce('Marcaste una cuadra. ¿Son varias? Toca la última y se marcan todas las del medio.');
  }

  // ---------------------------------------------------------------- drawing a new piece
  function startPen() {
    if (ed.pen) { cancelPen(); return; }
    ed.sel = null; ed.more = [];
    ed.pen = { start: null, segs: [] };
    refreshEdit();
    announce(map.getZoom() < EDIT_ZOOM ? 'Toca el mapa para acercarte donde va la calle nueva.' : 'Toca dónde empieza la calle nueva: casi siempre, un punto rojo.');
  }

  function cancelPen() {
    ed.pen = null;
    refreshEdit();
    announce('Dejaste de dibujar.');
  }

  /** Where a tap lands: on a node or a piece of the route (connects there), or on the nearest street. */
  function landing(p) {
    const tol = fingerM();
    const nd = nodeAt(ed.net, p, tol);
    if (nd != null) return { p: [...ed.net.nodes[nd]], onRoute: true };
    const hit = tramoAt(ed.net, p, tol);
    if (hit) return { p: hit.at.p, onRoute: true };
    return { p: snapPt(p), onRoute: false };
  }

  function penTap(p) {
    const pen = ed.pen;
    const at = landing(p);
    if (!pen.start) {
      pen.start = at.p;
      refreshEdit();
      announce(at.onRoute ? 'Empieza aquí, en la ruta. Ahora toca cada esquina por donde sigue.' : 'Empieza aquí. Ahora toca cada esquina por donde sigue.');
      return;
    }
    const pts = pen.segs.flat();
    const last = pts.length ? pts[pts.length - 1] : pen.start;
    if (hav(last, at.p) < 5) return;
    let seg = streetPath(last, at.p);
    // the street map misses a few short streets: a big detour means the way is straight to the tap
    const direct = hav(last, at.p);
    if (lengthOf([last, ...seg]) > 1.5 * direct + 40) seg = [at.p];
    if (at.onRoute) seg[seg.length - 1] = at.p;     // land exactly on the route so the pieces connect
    pen.segs.push(seg);
    if (at.onRoute) { finishPen(); return; }
    refreshEdit();
    keepVisible(at.p);
    const far = hav(at.p, p);
    announce(far > 25
      ? 'La línea llegó hasta la calle más cercana a donde tocaste. Si no llegó donde querías, toca más adelante sobre la calle.'
      : `Vas en ${Math.round(lengthOf([pen.start, ...pen.segs.flat()]))} m. Toca la siguiente esquina, y termina tocando la ruta (el otro punto rojo).`);
  }

  function penUndo() {
    const pen = ed.pen;
    if (pen.segs.length) pen.segs.pop();      // back to the previous tap
    else if (pen.start) pen.start = null;
    else { cancelPen(); return; }
    refreshEdit();
    announce('Último punto deshecho.');
  }

  function finishPen() {
    const pen = ed.pen;
    if (!pen || !pen.start || !pen.segs.length) { announce('Toca al menos dónde empieza y por dónde sigue la calle.'); return; }
    const line = [pen.start, ...pen.segs.flat()];
    if (lengthOf(line) < 15) { announce('Es muy corto. Toca un poco más lejos.'); return; }
    remember();
    const tol = 15;
    const a = attachPoint(ed.net, line[0], tol);
    const b = attachPoint(ed.net, line[line.length - 1], tol);
    const t = addTramo(ed.net, a, b, line, 1, 0);
    // start with the direction that closes the route (drawing direction, both ways, or the reverse)
    let whole = false;
    for (const [f, w] of [[1, 0], [1, 1], [0, 1]]) {
      t.fwd = f; t.bwd = w;
      if (checkNet(ed.net).ok) { whole = true; break; }
    }
    if (!whole) { t.fwd = 1; t.bwd = 0; }
    ed.touched.push(line);
    ed.pen = null;
    ed.sel = t.id; ed.more = [];
    ed.fresh = t.id;
    refreshEdit();
    announce(whole
      ? `Listo: la ruta quedó completa. La calle nueva quedó ${t.fwd && t.bwd ? 'en los dos sentidos' : 'en un sentido'}: si no es así, cámbialo abajo.`
      : 'Calle nueva lista. Abajo elige hacia dónde va el bus. Si quedan puntos rojos, la ruta sigue cortada ahí: dibuja otra calle hasta ellos.');
  }

  // ---------------------------------------------------------------- changing a piece
  /** fwd / bwd are along the chosen stretch (from its first end to its last). */
  function setDir(fwd, bwd) {
    const sl = selection();
    if (!sl) return;
    const want = (x) => (x.along ? [fwd, bwd] : [bwd, fwd]);
    if (sl.run.every((x) => { const [f, b] = want(x); return x.t.fwd === f && x.t.bwd === b; })) return;
    const dirWord = fwd ? toward(ed.net.nodes[sl.u], ed.net.nodes[sl.v]) : toward(ed.net.nodes[sl.v], ed.net.nodes[sl.u]);
    remember();
    for (const x of sl.run) {
      ed.touched.push(x.t.coords);
      const [f, b] = want(x);
      setDirection(ed.net, x.t.id, f, b);
    }
    if (!fwd && !bwd) { ed.sel = null; ed.more = []; }
    refreshEdit();
    const many = sl.run.length > 1;
    const tail = ed.check.ok ? ' La ruta sigue completa.' : ` ${cutText(false, !fwd && !bwd ? 'gone' : fwd && bwd ? '' : 'oneway')}`;
    announce((!fwd && !bwd ? (many ? `Borraste ${sl.run.length} cuadras.` : 'Cuadra borrada.') : fwd && bwd ? 'Ahora el bus pasa por aquí en ambos sentidos.' : `Ahora el bus va por aquí solo hacia el ${dirWord}.`) + tail);
    // after the message: it makes the toolbar taller
    if (!ed.check.ok) { const around = sl.run.flatMap((x) => x.t.coords); requestAnimationFrame(() => showCuts(around)); }
  }

  function undoEdit() {
    if (ed.pen) { penUndo(); return; }
    if (!ed.hist.length) return;
    const st = ed.hist.pop();
    ed.net = st.net;
    ed.sel = tramoById(st.sel) ? st.sel : null;
    ed.more = (st.more || []).filter((id) => tramoById(id));
    refreshEdit();
    announce('Último cambio deshecho.');
  }

  async function resetEdit() {
    if (!edited()) return;
    const ok = await askConfirm({ title: '¿Empezar de nuevo?', text: 'Se borran tus cambios y la ruta vuelve a como está hoy.', yes: 'Sí, empezar de nuevo', no: 'No, dejarlos' });
    if (!ok || !ed) return;
    remember();
    ed.net = cloneNet(ed.baseNet);
    ed.sel = null; ed.more = []; ed.pen = null; ed.touched = [];
    refreshEdit();
    announce('La ruta volvió a como está hoy.');
  }

  /** Points around what changed (for framing the form's map). */
  function changedPart() {
    const pts = ed.touched.flat();
    return pts.length ? pts : ed.route.coords;
  }

  function onMove() {
    if (!editing()) return;
    // close in, the pieces get dots where they meet: redraw when crossing those zoom levels
    const z = map.getZoom(), level = z >= EDIT_ZOOM + 1 ? 2 : z >= EDIT_ZOOM ? 1 : 0;
    if (level !== ed.zl) { ed.zl = level; ed.near = level > 0; refreshEdit(); }
  }

  // ---------------------------------------------------------------- map layers for the pieces
  function drawNet() {
    const net = ed.net;
    for (const id of selIds()) L.polyline(tramoById(id).coords, { renderer: canvasR, color: SEL_COLOR, weight: 18, opacity: 0.95, lineCap: 'round', interactive: false }).addTo(drawLayer);
    // white edges first, colors on top: the line reads as one; the dots (closer in) show where pieces meet
    for (const t of net.tramos) L.polyline(t.coords, { renderer: canvasR, color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
    for (const t of net.tramos) {
      L.polyline(t.coords, { renderer: canvasR, color: t.fwd > 0 && t.bwd > 0 ? BOTH_COLOR : ONE_COLOR, weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(drawLayer);
    }
    // where a piece ends and the next one starts (small) and where the line is cut (red)
    if (map.getZoom() >= EDIT_ZOOM + 1) {
      // where one piece ends and the next begins: visible before tapping, so people know what a tap picks
      for (const q of Object.values(net.nodes)) L.circleMarker(q, { renderer: canvasR, radius: 4.5, color: '#fff', weight: 2, fillColor: '#111827', fillOpacity: 1, interactive: false }).addTo(drawLayer);
    }
    for (const q of cutPoints()) {
      L.marker(q, { interactive: false, keyboard: false, zIndexOffset: 800,
        icon: L.divIcon({ className: 'mk-wrap', html: '<span class="sg-cut" aria-hidden="true">!</span>', iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(drawLayer);
    }
    const pen = ed.pen;
    if (pen && pen.start) {
      const line = [pen.start, ...pen.segs.flat()];
      if (line.length > 1) {
        L.polyline(line, { color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', interactive: false }).addTo(drawLayer);
        L.polyline(line, { color: ONE_COLOR, weight: 5, dashArray: '8 8', opacity: 1, lineCap: 'round', interactive: false }).addTo(drawLayer);
      }
      const dot = (q, cls, label) => L.marker(q, { interactive: false, keyboard: false, zIndexOffset: 700,
        icon: L.divIcon({ className: 'mk-wrap', html: `<span class="sg-v ${cls}">${label}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(drawLayer);
      dot(pen.start, 'sg-v--start', '1');
      if (line.length > 1) dot(line[line.length - 1], 'sg-v--end', '2');
    }
  }

  /** Red dots: where the bus arrives and cannot go on, and the loose ends where the line split in parts. */
  function cutPoints() {
    const ck = ed.check || checkNet(ed.net);
    return [...ck.problems.map((x) => x.pos), ...(ck.gaps || []).flatMap((g) => [g.a, g.b])];
  }

  /** What is wrong with the line, in one sentence (empty when it is whole). */
  /** why: 'oneway' when a stretch was left one way (the bus has no way back). */
  function cutText(short = false, why = '') {
    const ck = ed.check || checkNet(ed.net);
    if (ck.ok) return '';
    if (short) return 'La ruta quedó cortada en los puntos rojos. Toca Dibujar calle y únelos.';
    if (why === 'oneway') return 'Es normal: ahora el bus no tiene por dónde volver (los puntos rojos). Dibuja la calle del regreso con Dibujar calle, o deja los dos sentidos.';
    return 'Es normal mientras corriges: la ruta quedó cortada en los puntos rojos. Ahora toca Dibujar calle, empieza en un punto rojo y termina en el otro.';
  }

  function drawNetArrows() {
    if (map.getZoom() < EDIT_ZOOM + 1) return;
    // white arrows: an arrow the color of its line disappears into it
    for (const t of ed.net.tramos) {
      if (t.fwd) mapView.addArrows(t.coords, '#FFFFFF', arrowLayer, 110);
      if (t.bwd) mapView.addArrows([...t.coords].reverse(), '#FFFFFF', arrowLayer, 110);
    }
  }

  // ---------------------------------------------------------------- the card under the map: the chosen piece, or the pen
  let card = null;
  function renderCard() {
    const show = editing() && (ed.pen || tramoById(ed.sel));
    document.body.classList.toggle('sg-card-on', !!show);
    if (!show) { if (card) { card.remove(); card = null; } return; }
    if (!card) {
      card = h('div', { class: 'sg-card', role: 'group' });
      L.DomEvent.disableClickPropagation(card);
      L.DomEvent.disableScrollPropagation(card);
      mapHost.appendChild(card);
    }
    const btn = (label, ic, onclick, extra = {}) => h('button', { type: 'button', class: 'sg-tbtn', onclick, ...extra }, ic, h('span', null, label));
    if (ed.pen) {
      const pen = ed.pen;
      card.setAttribute('aria-label', 'Dibujando una calle nueva');
      card.replaceChildren(
        h('p', { class: 'sg-card-title' }, 'Dibujando una calle nueva'),
        h('p', { class: 'sg-card-text' }, !pen.start ? 'Toca dónde empieza: sobre la ruta o en cualquier calle.' : 'Toca cada esquina por donde sigue. Termina tocando la ruta (un punto rojo): ahí se une.'),
        h('div', { class: 'sg-card-row' },
          btn('Deshacer punto', icon('undo', { size: 18 }), penUndo, { disabled: !pen.start }),
          btn('Terminar', icon('check', { size: 18 }), finishPen, { class: 'sg-tbtn sg-tbtn--primary', disabled: !pen.segs.length }),
          btn('No dibujar', icon('close', { size: 18 }), cancelPen)));
      liftControls();
      return;
    }
    const sl = selection();
    const P0 = ed.net.nodes[sl.u], P1 = ed.net.nodes[sl.v];
    // the arrows on the buttons point the way the stretch runs on screen
    const a = map.latLngToContainerPoint(P0), b = map.latLngToContainerPoint(P1);
    const deg = Math.round((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI);
    const arrow = (d) => h('span', { class: 'sg-dir', style: { transform: `rotate(${d}deg)` }, 'aria-hidden': 'true' }, icon('arrow', { size: 26 }));
    const both = h('span', { class: 'sg-dir sg-dir--both', style: { transform: `rotate(${deg}deg)` }, 'aria-hidden': 'true' }, icon('arrow', { size: 22 }), icon('arrow', { size: 22, cls: 'sg-dir-back' }));
    const rel = sl.run.map((x) => (x.along ? [x.t.fwd, x.t.bwd] : [x.t.bwd, x.t.fwd]).join('/'));
    const same = rel.every((r) => r === rel[0]);
    const state = !same ? 'mixed' : rel[0] === '1/1' ? 'both' : rel[0] === '1/0' ? 'fwd' : 'bwd';
    const goes = toward(P0, P1), back = toward(P1, P0);
    const n = sl.run.length;
    const isNew = n === 1 && ed.fresh === sl.run[0].t.id;
    const name = isNew ? null : stretchName(sl.u, sl.v);
    const title = isNew ? 'Calle nueva' : name || (n > 1 ? `${n} cuadras marcadas` : 'Cuadra marcada');
    const now = state === 'mixed' ? 'Ahora cada cuadra tiene su sentido' : state === 'both' ? 'Ahora el bus pasa en ambos sentidos' : `Ahora el bus va hacia el ${state === 'fwd' ? goes : back}`;
    card.setAttribute('aria-label', 'Cuadras marcadas');
    card.replaceChildren(
      h('div', { class: 'sg-card-head' },
        h('p', { class: 'sg-card-title' }, title),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Quitar la marca', onclick: () => { ed.sel = null; ed.more = []; refreshEdit(); } }, icon('close', { size: 18 }))),
      h('p', { class: 'sg-card-text' }, `${now}. ${Math.round(sl.len)} m${n > 1 ? `, ${n} cuadras` : ''}.`,
        isNew ? null : h('span', { class: 'sg-card-tip' }, ' ¿Son más? Toca la última cuadra y se marcan las del medio.')),
      h('div', { class: 'sg-card-row sg-card-row--4' },
        // always the same order: the way toward the north (or east) first, so the buttons never swap places
        ...(['noroccidente', 'norte', 'nororiente', 'oriente'].includes(goes)
          ? [btn(`Solo hacia el ${goes}`, arrow(deg), () => setDir(1, 0), { 'aria-pressed': String(state === 'fwd') }),
            btn(`Solo hacia el ${back}`, arrow(deg + 180), () => setDir(0, 1), { 'aria-pressed': String(state === 'bwd') })]
          : [btn(`Solo hacia el ${back}`, arrow(deg + 180), () => setDir(0, 1), { 'aria-pressed': String(state === 'bwd') }),
            btn(`Solo hacia el ${goes}`, arrow(deg), () => setDir(1, 0), { 'aria-pressed': String(state === 'fwd') })]),
        btn('En ambos sentidos', both, () => setDir(1, 1), { 'aria-pressed': String(state === 'both') }),
        btn('No pasa por aquí', icon('trash', { size: 18 }), () => setDir(0, 0), { class: 'sg-tbtn sg-tbtn--danger' })),
      ...(isNew ? [] : [extendRow(sl, goes, back)].filter(Boolean)));
    liftControls();
  }

  /** "+ Una cuadra más hacia el norte" / "... hacia el sur": grow the marked stretch without moving the map. */
  function extendRow(sl, goes, back) {
    const atEnd = nextBlock(sl, sl.v) ? sl.v : null, atStart = nextBlock(sl, sl.u) ? sl.u : null;
    if (atEnd == null && atStart == null) return null;
    const mk = (nd, word) => (nd == null ? null : h('button', { type: 'button', class: 'sg-more-btn', onclick: () => extendTo(nd) }, `+ Cuadra al ${word}`));
    const northFirst = ['noroccidente', 'norte', 'nororiente', 'oriente'].includes(goes);
    return h('div', { class: 'sg-more' }, ...(northFirst ? [mk(atEnd, goes), mk(atStart, back)] : [mk(atStart, back), mk(atEnd, goes)]));
  }

  /** The route was cut: if a red dot is out of view (or under the toolbar), frame them all. */
  function showCuts(around = []) {
    const pts = cutPoints();
    if (!pts.length) return;
    const ins = { ...insets() };
    // the yellow message hangs below the toolbar: keep the dots below it too
    const top0 = map.getContainer().getBoundingClientRect().top;
    if (tb && !tb.msg.hidden) ins.t = Math.max(ins.t, tb.msg.getBoundingClientRect().bottom - top0 + 12);
    const size = map.getSize();
    const bottom = size.y - (card ? card.offsetHeight + 12 : 0);
    const hidden = pts.some((q) => {
      const c = map.latLngToContainerPoint(q);
      return c.x < 20 || c.x > size.x - 20 || c.y < ins.t + 10 || c.y > bottom - 20;
    });
    if (!hidden) return;
    const all = [...pts, ...around];
    map.fitBounds(L.latLngBounds(all), { paddingTopLeft: [ins.l + 20, ins.t + 20], paddingBottomRight: [ins.r + 20, size.y - bottom + 30], maxZoom: Math.max(map.getZoom(), EDIT_ZOOM + 1) });
  }

  /** Compass word for going from a to b, the way people in the city say it. */
  function toward(a, b) {
    const y = (b[0] - a[0]), x = (b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180);
    const deg = (Math.atan2(x, y) * 180 / Math.PI + 360) % 360;   // 0 = north, 90 = east
    return ['norte', 'nororiente', 'oriente', 'suroriente', 'sur', 'suroccidente', 'occidente', 'noroccidente'][Math.round(deg / 45) % 8];
  }

  /** The zoom and "Ver ruta" buttons move up above the card so it never covers them. */
  function liftControls() {
    if (card) document.body.style.setProperty('--sg-card-h', `${card.offsetHeight + 12}px`);
  }

  /** If what was just touched sits under the card, slide the map up just enough to show it with room around it. */
  function keepVisible(q, room = 140) {
    if (!card || !q) return;
    const y = map.latLngToContainerPoint(q).y;
    const top = map.getSize().y - card.offsetHeight - 12;
    if (y > top - room) map.panBy([0, y - (top - room)], { animate: true, duration: 0.3 });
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
    if (ed.kind === 'fix') {
      const res = netToRoute(ed.net, ed.route.coords[0]);
      if (!res) return { coords: [], mode: 'replace', loop: !!ed.route.loop };
      let coords = simplify(res.coords, 2);
      for (let tol = 4; coords.length > MAX_POINTS; tol *= 2) coords = simplify(res.coords, tol);
      return { coords: coords.map(([la, lo]) => [round6(la), round6(lo)]), mode: 'replace', loop: res.loop };
    }
    const line = drawn();
    return { coords: line, mode: 'new', loop: line.length > 2 && hav(line[0], line[line.length - 1]) < LOOP_M };
  }

  function doneDrawing() {
    if (ed.kind === 'fix') {
      if (ed.pen) { announce('Primero termina la calle que estás dibujando, o toca No dibujar.'); return; }
      if (!edited()) { announce('Todavía no cambiaste nada. Toca una cuadra de la ruta para cambiar su sentido o borrarla, o dibuja una calle nueva.'); flashHint(); return; }
      if (!ed.check.ok) {
        announce(cutText());
        flashHint();
        const pts = cutPoints();
        if (pts.length) mapView.fit(pts.length > 1 ? pts : [pts[0], pts[0]], insets());
        return;
      }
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
      // while editing pieces everything goes on one canvas, in this order: today's route under the pieces
      const renderer = editing() ? canvasR : undefined;
      if (ed.kind === 'fix' && (ed.step === 'describe' || ed.step === 'done')) {
        // the result: today's route only as a thin dashed trace, the new one reads as the route
        L.polyline(base, { color: BASE_COLOR, weight: 4, opacity: 0.8, dashArray: '2 9', lineCap: 'round', interactive: false }).addTo(baseLayer);
      } else {
        L.polyline(base, { renderer, color: '#fff', weight: 11, opacity: 0.85, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(baseLayer);
        L.polyline(base, { renderer, color: BASE_COLOR, weight: 7, opacity: 0.75, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(baseLayer);
      }
    }
    if (editing()) { drawNet(); drawArrows(); return; }
    let line = [];
    if (ed.step === 'draw') line = drawn();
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
    if (!ed) return;
    if (editing()) { drawNetArrows(); if (card && ed.sel) renderCard(); return; }
    const pts = Array.isArray(line) ? line : (ed.step === 'draw' ? drawn() : ed.result ? ed.result.coords : []);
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
      const ck = ed.check || { ok: true, problems: [] };
      if (ed.pen) return ed.pen.start ? 'Toca cada esquina por donde sigue. Termina tocando la ruta.' : 'Toca dónde empieza la calle nueva: casi siempre, un punto rojo.';
      if (map.getZoom() < EDIT_ZOOM) return 'Toca la parte de la ruta que quieres cambiar para acercarte.';
      if (ed.sel != null) return 'Abajo elige qué pasa en lo amarillo. ¿Son más cuadras? Toca la última.';
      if (!ck.ok) return cutText(true);
      if (edited()) return '¿Quedó bien? Toca Listo. O sigue cambiando cuadras.';
      return 'Toca una cuadra de la ruta para cambiarla o borrarla. Para agregar una calle, toca Dibujar calle.';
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
      enterkeyhint: 'search', placeholder: 'Ir a una calle o lugar (Ej.: Calle 56 con Carrera 33)', class: 'sg-search',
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
          announce(`El mapa está en ${pt.label}. Ahora toca una cuadra de la ruta, o Dibujar calle.`);
        }
      },
    });
    const hint = h('p', { class: 'sg-hint', 'aria-live': 'polite' });
    const msg = h('p', { class: 'sg-msg', hidden: true });
    const row = h('div', { class: 'sg-row' });
    let search;
    const item = (cls, text) => h('span', { class: 'sg-legend-item' }, h('span', { class: `sg-sw ${cls}`, 'aria-hidden': 'true' }), text);
    const legend = h('p', { class: 'sg-legend' },
      item('sg-sw--new', 'Va en un sentido'), item('sg-sw--both', 'Va y vuelve'),
      item('sg-sw--old', 'Gris: como está hoy'), item('sg-sw--sel', 'Amarillo: el elegido'));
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
    // a fix: the search only takes the map to a street or place (hidden while a piece is chosen or drawn)
    tb.search.hidden = ed.kind === 'fix' && !!(ed.pen || ed.sel);
    const btn = (label, ic, onclick, extra = {}) => h('button', { type: 'button', class: 'sg-tbtn', onclick, ...extra }, icon(ic, { size: 18 }), h('span', null, label));
    if (ed.kind === 'fix') {
      const ch = edited();
      tb.row.replaceChildren(
        btn('Deshacer', 'undo', undoEdit, { disabled: !ed.hist.length && !ed.pen }),
        btn('Dibujar calle', 'edit', startPen, { 'aria-pressed': String(!!ed.pen) }),
        btn('Empezar de nuevo', 'redo', resetEdit, { disabled: !ch }),
        btn('Salir', 'close', cancel),
        btn('Listo', 'check', doneDrawing, { class: 'sg-tbtn sg-tbtn--primary', disabled: !ch || !!ed.pen }));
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
    if (ed.step === 'draw' && ed.kind === 'fix') return edited() ? 'Corrigiendo la ruta' : `Corrige la ruta ${ed.route.code}`;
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
    loadCorners().catch(() => {});   // ready by the time the editor opens
    const choice = (title, sub, ic, onclick) => h('button', { type: 'button', class: 'sg-choice', onclick },
      icon(ic, { size: 24 }), h('span', null, h('strong', null, title), h('span', null, sub)), icon('chevron', { size: 18, cls: 'sg-choice-chev' }));
    return [
      header(`¿Qué pasa con la ruta ${ed.route.code}?`),
      h('div', { class: 'sg-choices' },
        choice('El recorrido está mal', 'Borra cuadras, cambia su sentido o dibuja calles nuevas.', 'edit', () => {
          startFixEditor();
          go('draw'); announce('La ruta está dividida en cuadras. Toca la parte que quieres cambiar para acercarte.');
        }),
        choice('Ya no pasa o no existe', 'Solo cuéntanos qué pasó.', 'alert', () => { ed.kind = 'gone'; go('describe'); })),
    ];
  }

  function drawView() {
    const n = ed.taps.length;
    const fix = ed.kind === 'fix';
    const now = fix
      ? (ed.pen ? 2 : ed.sel != null ? 1 : edited() ? 3 : 0)
      : n === 0 ? 0 : n === 1 ? 1 : 2;
    const items = fix
      ? [['Toca una cuadra de la ruta (naranja o morada). Si son varias, toca también las de al lado.'],
        ['Elige hacia dónde va el bus ahí, o ', h('strong', null, 'no pasa'), '.'],
        ['Para agregar calles toca ', h('strong', null, 'Dibujar calle'), ': empieza en un punto de la ruta y toca cada esquina por donde sigue.'],
        ['Cuando no queden puntos rojos, toca ', h('strong', null, 'Listo'), '.']]
      : [['Busca el lugar arriba o toca el mapa donde empieza la ruta.'],
        ['Toca las calles por donde pasa. La línea sigue las calles sola.'],
        ['Cuando llegues al final, toca ', h('strong', null, 'Listo'), '.']];
    return [
      header(fix ? `Corrige la ruta ${ed.route.code}` : 'Dibuja la ruta'),
      h('ol', { class: 'sg-steps' }, items.map((parts, k) => h('li', { class: k < now ? 'is-done' : k === now ? 'is-now' : null, 'aria-current': k === now ? 'step' : null }, ...parts))),
      h('p', { class: 'sg-help' }, fix
        ? 'Naranja: el bus va en un solo sentido (mira las flechas). Morado: va y vuelve por esa calle. Gris: como está hoy. Un punto rojo es donde la ruta quedó cortada.'
        : 'Si la línea se va por otra calle, toca más puntos sobre la calle correcta.'),
      errorBox(),
      h('div', { class: 'sg-actions' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: doneDrawing, disabled: fix ? !edited() || !!ed.pen : ed.taps.length < 2 }, icon('check', { size: 18 }), 'Listo'),
        fix ? h('button', { type: 'button', class: 'btn', onclick: startPen, 'aria-pressed': String(!!ed.pen) }, ed.pen ? 'No dibujar' : 'Dibujar calle') : null),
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
    const back = gone ? null : h('button', { type: 'button', class: 'btn sg-back', onclick: () => go('draw') }, icon('undo', { size: 18 }), ed.kind === 'fix' ? 'Seguir corrigiendo el mapa' : 'Volver a dibujar');
    return [
      header(title),
      back,
      !gone && ed.result ? h('p', { class: 'note' }, icon('info', { size: 16 }), r ? (ed.kind === 'fix' ? 'En naranja, cómo quedaría la ruta. Punteado gris: por donde va hoy.' : 'En naranja, cómo quedaría la ruta. En gris, como está hoy.') : `Tu ruta mide ${fmtKm(lengthM(ed.result.coords))}.`) : null,
      nameIn ? h('div', { class: 'sg-field' }, h('label', { for: 'sgName' }, 'Número o nombre de la ruta'), nameIn) : null,
      h('div', { class: 'sg-field' },
        h('label', { for: 'sgComment' }, gone ? '¿Qué pasó?' : 'Explícalo en una frase (opcional)'), area,
        h('p', { class: 'sg-help' }, 'Se muestra a quien revisa. No escribas datos personales.')),
      errorBox(),
      h('div', { class: 'sg-actions sg-actions--sticky' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: submit, disabled: ed.sending }, icon('check', { size: 18 }), ed.sending ? 'Enviando…' : 'Enviar')),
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
