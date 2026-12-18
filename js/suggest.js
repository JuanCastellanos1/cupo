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

const STORE = 'cupo.suggestions.v1';
const DRAW_COLOR = '#C2410C';
const BASE_COLOR = '#4B5563';
const SNAP_M = 120;
const MIN_DESC = 8;
const LOOP_M = 150;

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
  let toolbar = null;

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
    go(ed.step);
    fit();
  }

  function close() {
    if (!ed) return;
    mapView.setIntercept(null);
    map.off('zoomend', drawArrows);
    layer.remove();
    [baseLayer, drawLayer, arrowLayer].forEach((l) => l.clearLayers());
    if (toolbar) { toolbar.remove(); toolbar = null; }
    const wasReview = ed.step === 'review';
    ed = null;
    panel.replaceChildren();
    panel.hidden = true;
    if (wasReview && /sug=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    onExit();
  }

  function cancel() {
    if (ed && ed.step === 'draw' && ed.taps.length > 1 && !window.confirm('¿Salir? Se pierde lo que dibujaste.')) return;
    close();
  }

  function go(step) {
    ed.step = step;
    ed.error = '';
    if (step === 'describe') ed.result = buildResult();
    drawAll();
    renderToolbar();
    renderPanel();
    if (!desktopMq.matches) sheet.setSnap(step === 'draw' ? 'peek' : 'half', { silent: true });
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

  function onMapTap(ll) {
    if (!ed || ed.step !== 'draw') return;
    const p = [round6(ll.lat), round6(ll.lng)];
    if (!ed.taps.length) {
      ed.taps.push(snapPt(p));
    } else {
      if (drawn().length >= MAX_POINTS) { announce('El recorrido ya es muy largo.'); return; }
      const seg = streetPath(ed.taps[ed.taps.length - 1], p);
      ed.taps.push(seg[seg.length - 1]);
      ed.segs.push(seg);
    }
    drawAll();
    renderToolbar();
    renderPanel();
    announce(ed.taps.length === 1 ? 'Inicio marcado. Sigue tocando por donde pasa el bus.' : `Tramo añadido. Llevas ${fmtKm(lengthM(drawn()))}.`);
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
    if (ed.kind === 'fix' && !buildResult()) {
      ed.error = 'Empieza o termina tu dibujo sobre la línea gris de la ruta, para saber dónde cambia.';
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
  function renderToolbar() {
    if (!ed || ed.step !== 'draw') { if (toolbar) { toolbar.remove(); toolbar = null; } return; }
    const n = ed.taps.length;
    const hint = n === 0
      ? (ed.kind === 'fix' ? 'Toca la línea gris donde el bus empieza a ir por otro lado.' : 'Toca el mapa donde empieza la ruta.')
      : ed.kind === 'fix' ? 'Toca por donde pasa de verdad, en el sentido del bus, hasta volver a la línea gris.'
        : 'Sigue tocando por donde pasa el bus, hasta donde termina.';
    const btn = (label, ic, onclick, extra = {}) => h('button', { type: 'button', class: 'sg-tbtn', onclick, ...extra }, icon(ic, { size: 18 }), h('span', null, label));
    const el = h('div', { class: 'sg-toolbar', role: 'toolbar', 'aria-label': 'Dibujar en el mapa' },
      h('p', { class: 'sg-hint' }, hint),
      h('div', { class: 'sg-row' },
        btn('Deshacer', 'undo', undoTap, { disabled: !n }),
        btn('Borrar', 'trash', clearDrawing, { disabled: !n }),
        btn('Listo', 'check', doneDrawing, { class: 'sg-tbtn sg-tbtn--primary', disabled: n < 2 })));
    if (toolbar) toolbar.replaceWith(el); else mapHost.appendChild(el);
    toolbar = el;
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
    return [
      header(ed.kind === 'new' ? 'Dibuja la ruta' : `Corrige la ruta ${ed.route.code}`),
      h('ol', { class: 'sg-steps' },
        ed.kind === 'fix'
          ? [h('li', null, 'Toca la ', h('strong', null, 'línea gris'), ' donde el bus se desvía.'),
            h('li', null, 'Toca por donde pasa de verdad. La línea sigue las calles sola.'),
            h('li', null, 'Termina otra vez sobre la línea gris y toca ', h('strong', null, 'Listo'), '.')]
          : [h('li', null, 'Toca donde empieza la ruta.'),
            h('li', null, 'Sigue tocando por donde pasa. La línea sigue las calles sola.'),
            h('li', null, 'Cuando llegues al final, toca ', h('strong', null, 'Listo'), '.')]),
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
        h('label', { for: 'sgComment' }, gone ? '¿Qué pasó?' : 'Explícalo en una frase'), area,
        h('p', { class: 'sg-help' }, 'Se muestra a quien revisa. No escribas datos personales.')),
      errorBox(),
      h('div', { class: 'sg-actions' },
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
    const comment = cleanText(ed.comment);
    if (ed.kind === 'new' && !cleanText(ed.name)) { ed.error = 'Escribe el número o el nombre de la ruta.'; renderPanel(); panel.querySelector('#sgName').focus(); return; }
    if (comment.length < MIN_DESC) { ed.error = 'Escribe una frase corta para que entendamos el cambio.'; renderPanel(); panel.querySelector('#sgComment').focus(); return; }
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
