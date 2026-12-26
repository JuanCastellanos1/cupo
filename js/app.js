// Cupo: UI orchestration. Routing logic lives in router.js; map in mapview.js.
import { buildNetwork, planTrips } from './router.js';
import { h, icon, textOn, safeColor, fmtMin, fmtMeters, plural } from './dom.js';
import { POPULAR, norm, routeResults } from './places.js';
import { reverseStreet } from './geocode.js';
import { createCombobox } from './combobox.js';
import { createMapView } from './mapview.js';
import { createSheet } from './sheet.js';
import { createSuggest } from './suggest.js';
import { fetchAccepted } from './remote.js';
import { applyAccepted } from './suggest-core.js';
import { busFare, tripCost, fmtCop, offHours, serviceAt } from './fares.js';
import { walkNotes, tripHash, tripFromHash } from './trip.js';

const $ = (id) => document.getElementById(id);
const desktopMq = window.matchMedia('(min-width: 900px)');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const MAP_POINT = 'Punto en el mapa';
const AMB_URL = 'https://www.amb.gov.co/rutas-publico-colectivo-complementario/';

const state = {
  routes: [],
  byId: new Map(),
  network: null,
  bounds: null,
  origin: null,
  dest: null,
  status: 'idle', // idle | need-one | loading | planning | results | noroute | outside | error | dataError
  outsideWho: null,
  options: [],
  walkOnly: null,
  selected: 0, // option index, or 'walk'
  notice: null,
  streets: new Map(),
  tab: 'plan',
  routeId: null,
  routeQuery: '',
  routeMore: false,
  fares: null,
  depart: null, // 'HH:MM', or null = now
  start: null,  // Date the current results were planned for
};

let ui = {};
let mapView = null;
let sheet = null;
let suggest = null;
let planToken = 0;
let streetCtrl = null;
let focusAfterRender = null;

// ---------------------------------------------------------------- helpers
function announce(msg) {
  const live = $('live');
  live.textContent = '';
  setTimeout(() => { live.textContent = msg; }, 60);
}

const routeOf = (id) => state.byId.get(String(id));
const ptKey = (p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

function insets() {
  const tb = document.querySelector('.sg-toolbar:not([hidden])');
  if (desktopMq.matches) return { t: tb ? tb.getBoundingClientRect().bottom + 16 : 24, r: 24, b: 24, l: 24 };
  if (tb) return { t: tb.getBoundingClientRect().bottom + 12, r: 14, b: document.body.classList.contains('sg-drawing') ? 16 : Math.min(sheet.visible(), window.innerHeight * 0.5) + 10, l: 14 };
  const top = $('searchCard').getBoundingClientRect().bottom + 10;
  return { t: top, r: 14, b: Math.min(sheet.visible(), window.innerHeight * 0.5) + 10, l: 14 };
}

function inAmb(p) {
  const b = state.bounds;
  return !b || (p.lat >= b.s && p.lat <= b.n && p.lng >= b.w && p.lng <= b.e);
}

function routeChip(id) {
  const r = routeOf(id);
  const color = safeColor(r && r.color);
  return h('span', { class: 'chip', style: { '--c': color, '--on': textOn(color) }, title: r ? `Ruta ${r.code} · ${r.name}` : null }, r ? r.code : String(id));
}

const codeOf = (id) => { const r = routeOf(id); return r ? r.code : String(id); };

function freqText(r) {
  const parts = [];
  if (r.freqPeak) parts.push(`${r.freqPeak} min en hora pico`);
  if (r.freqValley) parts.push(`${r.freqValley} min en valle`);
  if (r.freqLow) parts.push(`${r.freqLow} min en baja demanda`);
  return parts.length ? `Cada ${parts.join(' · ')}` : '';
}

// ---------------------------------------------------------------- points & planning
function setPoint(kind, pt, { fly = true } = {}) {
  state[kind] = pt ? { lat: pt.lat, lng: pt.lng, label: pt.label } : null;
  mapView.setPoint(kind, state[kind]);
  mapView.clearPins();
  ui[kind].setValue(pt ? pt.label : '');
  if (pt) state.notice = null;
  if (pt && fly && !(state.origin && state.dest) && inAmb(pt)) mapView.flyTo(pt);
  maybePlan();
}

/** A tapped point gets the name of its street as soon as we know it. */
async function nameByStreet(kind, pt) {
  try {
    const name = await reverseStreet(pt.lat, pt.lng);
    const p = state[kind];
    if (!name || !p || p.lat !== pt.lat || p.lng !== pt.lng || p.label !== MAP_POINT) return;
    p.label = `Cerca de ${name}`;
    ui[kind].setValue(p.label);
    if (state.status === 'results') render();
  } catch { /* the generic name stays */ }
}

/** When the trip starts: now, or today at the chosen time (tomorrow if that time already passed by more than an hour). */
function startTime() {
  const d = new Date();
  if (!state.depart) return d;
  const [hh, mm] = state.depart.split(':').map(Number);
  const t = new Date(d);
  t.setHours(hh, mm, 0, 0);
  if (d - t > 3600e3) t.setDate(t.getDate() + 1);
  return t;
}

const fmtClock = (d) => {
  const hh = d.getHours();
  return `${hh % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${hh < 12 ? 'a.\u00a0m.' : 'p.\u00a0m.'}`.replace(' ', '\u00a0');
};

function maybePlan() {
  planToken += 1;
  state.options = [];
  state.walkOnly = null;
  state.selected = 0;
  if (state.tab === 'plan') mapView.clearOverlay();
  if (!state.origin || !state.dest) {
    state.status = state.origin || state.dest ? 'need-one' : 'idle';
    render();
    return;
  }
  if (!state.network) {
    state.status = state.dataFailed ? 'dataError' : 'loading';
    render();
    return;
  }
  const out = !inAmb(state.origin) ? 'origen' : !inAmb(state.dest) ? 'destino' : null;
  if (out) {
    state.status = 'outside';
    state.outsideWho = out;
    render();
    announce('Ese punto queda fuera de la zona de las rutas.');
    return;
  }
  state.status = 'planning';
  render();
  const token = planToken;
  setTimeout(() => {
    if (token !== planToken) return;
    try {
      const from = { lat: state.origin.lat, lng: state.origin.lng };
      const to = { lat: state.dest.lat, lng: state.dest.lng };
      state.start = startTime();
      let res = planTrips(state.network, from, to, { now: state.start, active: (r, now) => serviceAt(r, now) === 'ok' });
      // nothing runs at this time: show the trips anyway, each one says so
      if (!res.options.length) res = planTrips(state.network, from, to, { now: state.start });
      state.options = (res && res.options) || [];
      state.walkOnly = (res && res.walkOnly) || null;
      state.status = state.options.length ? 'results' : 'noroute';
      // so close that the bus saves less than 5 min: suggest walking first
      const w = state.walkOnly;
      state.selected = w && w.meters <= 1200 && state.options.length && Math.min(...state.options.map((o) => o.totalMin)) > w.minutes - 5 ? 'walk' : 0;
    } catch (err) {
      console.error(err);
      state.status = 'error';
    }
    render();
    if (state.status === 'results') {
      const n = state.options.length;
      announce(`${n} ${plural(n, 'opción encontrada', 'opciones encontradas')}. La mejor tarda ${fmtMin(state.options[0].totalMin)} minutos.`);
      if (!desktopMq.matches) sheet.setSnap('half', { silent: true });
      drawSelection();
    } else if (state.status === 'noroute') {
      announce('No encontramos una ruta entre esos dos puntos.');
      if (!desktopMq.matches) sheet.setSnap('half', { silent: true });
    }
  }, 30);
}

function drawSelection() {
  if (state.tab !== 'plan') return;
  if (state.selected === 'walk' && state.walkOnly) {
    mapView.drawWalk(state.origin, state.dest, insets(), state.walkOnly.path, state.walkOnly.parts);
    return;
  }
  const opt = state.options[state.selected];
  if (!opt) return;
  mapView.drawTrip(opt, routeOf, insets());
  lookupStreets(opt);
}

function selectOption(i) {
  state.selected = i;
  focusAfterRender = `opt-${i}`;
  render();
  drawSelection();
  if (i !== 'walk') announce(`Opción ${i + 1} seleccionada: ${fmtMin(state.options[i].totalMin)} minutos.`);
}

function lookupStreets(opt) {
  if (streetCtrl) streetCtrl.abort();
  streetCtrl = new AbortController();
  const signal = streetCtrl.signal;
  const pts = [];
  for (const leg of opt.legs) if (leg.type === 'bus') pts.push(leg.from, leg.to);
  (async () => {
    for (const p of pts) {
      const k = ptKey(p);
      if (state.streets.has(k)) continue;
      try {
        state.streets.set(k, await reverseStreet(p.lat, p.lng, signal));
        applyStreets();
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        state.streets.set(k, null);
      }
    }
  })();
}

function applyStreets() {
  for (const el of document.querySelectorAll('.street[data-k]')) {
    const name = state.streets.get(el.dataset.k);
    if (name) {
      el.textContent = name;
      el.classList.add('is-named');
    }
  }
}

// ---------------------------------------------------------------- geolocation
function locate() {
  if (!navigator.geolocation) {
    state.notice = { kind: 'warn', text: 'Tu navegador no permite usar la ubicación. Escribe tu origen o toca el mapa.' };
    render();
    return;
  }
  const btn = $('locateBtn');
  btn.classList.add('is-busy');
  btn.disabled = true;
  announce('Buscando tu ubicación…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      setPoint('origin', { lat: pos.coords.latitude, lng: pos.coords.longitude, label: 'Mi ubicación' });
    },
    (err) => {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      const denied = err.code === 1;
      state.notice = {
        kind: 'warn',
        text: denied
          ? 'No tenemos permiso para ver tu ubicación. Actívala en el navegador o escribe tu origen, o toca el mapa.'
          : 'No pudimos encontrar tu ubicación. Escribe tu origen o toca el mapa.',
      };
      render();
      announce(state.notice.text);
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
  );
}

function swap() {
  const o = state.origin;
  const d = state.dest;
  state.origin = d;
  state.dest = o;
  mapView.setPoint('origin', d);
  mapView.setPoint('dest', o);
  ui.origin.setValue(d ? d.label : '');
  ui.dest.setValue(o ? o.label : '');
  maybePlan();
}

// ---------------------------------------------------------------- rendering: plan tab
function render() {
  const nodes = [];
  if (state.notice) nodes.push(noticeEl(state.notice));
  switch (state.status) {
    case 'idle': nodes.push(introCard()); break;
    case 'need-one': nodes.push(needOneCard()); break;
    case 'loading': nodes.push(messageCard('clock', 'Cargando las rutas del AMB…', 'Ya casi. En un momento calculamos tu viaje.')); break;
    case 'planning': nodes.push(skeleton()); break;
    case 'dataError':
      nodes.push(messageCard('alert', 'No pudimos cargar las rutas', 'Revisa tu conexión e inténtalo de nuevo.',
        [h('button', { type: 'button', class: 'btn btn--primary', onclick: () => location.reload() }, 'Reintentar')]));
      break;
    case 'error':
      nodes.push(messageCard('alert', 'Algo salió mal al calcular', 'Prueba moviendo un poco los puntos o vuelve a intentarlo.',
        [h('button', { type: 'button', class: 'btn btn--primary', onclick: maybePlan }, 'Volver a intentar')]));
      break;
    case 'outside':
      nodes.push(messageCard('pin', `Tu ${state.outsideWho} queda fuera de la zona`,
        'Las rutas del AMB cubren Bucaramanga, Floridablanca, Girón y Piedecuesta. Elige un punto dentro de esa zona o toca el mapa.',
        [h('button', { type: 'button', class: 'btn', onclick: swap }, 'Intercambiar puntos')]));
      break;
    case 'noroute':
      nodes.push(departRow());
      if (walkCard(4000)) nodes.push(walkCard(4000));
      nodes.push(messageCard('alert', 'No encontramos una ruta', 'Ninguna combinación de buses conecta bien esos dos puntos. Prueba así:',
        [], [
          'Mueve el origen o el destino hacia una avenida principal (arrastra el marcador).',
          'Revisa que ambos puntos estén en el área metropolitana.',
          state.walkOnly ? 'Si es cerca, quizá te convenga caminar.' : 'A pie tampoco hay un paso seguro: hay una vía rápida o un terreno sin camino en medio.',
        ]));
      break;
    case 'results': {
      nodes.push(departRow());
      const wc = walkCard();
      if (wc) nodes.push(wc);
      nodes.push(h('p', { class: 'list-head' }, `${state.options.length} ${plural(state.options.length, 'opción', 'opciones')} para llegar`));
      state.options.forEach((o, i) => nodes.push(optionCard(o, i)));
      nodes.push(h('p', { class: 'fine' }, 'Tiempos y costos aproximados. Los buses complementarios paran donde les haces la parada.'));
      break;
    }
    default:
  }
  ui.results.replaceChildren(...nodes);
  ui.results.setAttribute('aria-busy', state.status === 'planning' ? 'true' : 'false');
  applyStreets();
  if (focusAfterRender) {
    const el = document.querySelector(`[data-focus="${focusAfterRender}"]`);
    if (el) el.focus({ preventScroll: true });
    focusAfterRender = null;
  }
  updateSummary();
}

function updateSummary() {
  let t;
  if (suggest && suggest.active()) t = suggest.summaryText();
  else if (state.tab === 'routes') t = state.routeId ? `Ruta ${codeOf(state.routeId)}` : `${state.routes.length} rutas`;
  else if (state.status === 'results') {
    const o = state.options[state.selected] || state.options[0];
    t = state.selected === 'walk' ? 'Ir caminando' : `${fmtMin(o.totalMin)} min · ${o.buses} ${plural(o.buses, 'bus', 'buses')} · ${state.options.length} ${plural(state.options.length, 'opción', 'opciones')}`;
  } else if (state.status === 'planning') t = 'Buscando rutas…';
  else if (state.status === 'noroute') t = 'Sin ruta encontrada';
  else if (state.status === 'outside') t = 'Punto fuera de la zona';
  else if (state.status === 'need-one') t = state.origin ? 'Ahora elige tu destino' : 'Ahora elige tu origen';
  else t = 'Elige origen y destino';
  $('sheetSummary').textContent = t;
}

function noticeEl(n) {
  return h('div', { class: `notice notice--${n.kind}`, role: 'status' },
    icon('alert', { size: 20 }), h('p', null, n.text),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Cerrar aviso', onclick: () => { state.notice = null; render(); } }, icon('close', { size: 18 })));
}

function messageCard(ic, title, text, actions = [], tips = []) {
  return h('div', { class: 'empty' },
    h('span', { class: 'empty-ic' }, icon(ic, { size: 26 })),
    h('h2', { class: 'empty-title' }, title),
    text ? h('p', { class: 'empty-text' }, text) : null,
    tips.length ? h('ul', { class: 'tips' }, tips.map((t) => h('li', null, t))) : null,
    actions.length ? h('div', { class: 'empty-actions' }, actions) : null);
}

function skeleton() {
  return h('div', { class: 'skeletons', 'aria-hidden': 'true' }, [0, 1, 2].map(() => h('div', { class: 'skel' })));
}

function popularChips(kind) {
  const picks = ['UIS', 'Cabecera', 'Centro', 'Terminal de Transportes', 'Megamall', 'Parque de Floridablanca', 'Parque de Piedecuesta', 'Parque de Girón'];
  return h('div', { class: 'quick', role: 'group', 'aria-label': kind === 'origin' ? 'Orígenes populares' : 'Destinos populares' },
    picks.map((name) => {
      const p = POPULAR.find((x) => x.name === name);
      return h('button', {
        type: 'button', class: 'quick-chip',
        onclick: () => setPoint(kind, { lat: p.lat, lng: p.lng, label: p.name }),
      }, p.name);
    }));
}

function introCard() {
  return h('div', null,
    h('div', { class: 'hero' },
      h('p', { class: 'hero-kicker' }, 'Bucaramanga · Floridablanca · Girón · Piedecuesta'),
      h('h2', { class: 'hero-title' }, '¿A dónde vas hoy?'),
      h('p', { class: 'hero-text' }, 'Dinos de dónde sales y a dónde llegas. Te mostramos qué buses tomar, cuánto caminar y cuánto esperar. Pocos buses, poco enredo.'),
      h('button', { type: 'button', class: 'btn btn--dark', onclick: locate }, icon('locate', { size: 18 }), 'Salir desde mi ubicación')),
    h('p', { class: 'list-head' }, 'Prueba con un destino'),
    popularChips('dest'),
    h('p', { class: 'fine' }, 'También puedes tocar el mapa y elegir "Salir de aquí" o "Ir aquí".'));
}

function needOneCard() {
  const kind = state.origin ? 'dest' : 'origin';
  return h('div', null,
    messageCard(kind === 'dest' ? 'flag' : 'pin',
      kind === 'dest' ? 'Ahora elige tu destino' : 'Ahora dinos desde dónde sales',
      kind === 'dest' ? 'Escríbelo arriba, toca el mapa o escoge un lugar popular.' : 'Escríbelo arriba, toca el mapa o usa tu ubicación.',
      kind === 'origin' ? [h('button', { type: 'button', class: 'btn btn--primary', onclick: locate }, icon('locate', { size: 18 }), 'Usar mi ubicación')] : []),
    popularChips(kind));
}

/** Departure time + share, above the results. */
function departRow() {
  const input = h('input', { type: 'time', id: 'departInput', class: 'depart-input', 'aria-label': 'Hora de salida', value: state.depart || '', hidden: !state.depart,
    onchange: (e) => { state.depart = e.target.value || null; focusAfterRender = 'depart'; maybePlan(); } });
  const sel = h('select', { class: 'depart-select', 'aria-label': 'Cuándo sales', 'data-focus': 'depart',
    onchange: (e) => {
      if (e.target.value === 'now') { state.depart = null; focusAfterRender = 'depart'; maybePlan(); return; }
      const d = new Date();
      input.value = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      input.hidden = false;
      input.focus();
    } }, h('option', { value: 'now', selected: !state.depart }, 'Salgo ahora'), h('option', { value: 'at', selected: !!state.depart }, 'Salgo a las'));
  return h('div', { class: 'depart' }, icon('clock', { size: 18 }), sel, input,
    h('button', { type: 'button', class: 'depart-share', onclick: share }, icon('share', { size: 18 }), 'Compartir'));
}

async function share() {
  const url = `${location.origin}${location.pathname}${tripHash(state.origin, state.dest)}`;
  const text = `De ${state.origin.label} a ${state.dest.label} en bus`;
  try {
    if (navigator.share && !desktopMq.matches) { await navigator.share({ title: 'Cupo', text, url }); return; }
    await navigator.clipboard.writeText(url);
    state.notice = { kind: 'ok', text: 'Enlace del viaje copiado. Incluye los dos puntos: compártelo solo con quien quieras que los vea.' };
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    state.notice = { kind: 'warn', text: `No pudimos copiarlo. Este es el enlace: ${url}` };
  }
  render();
  announce(state.notice.text);
}

function walkCard(max = 1200) {
  const w = state.walkOnly;
  if (!w || !(w.meters <= max)) return null;
  const notes = walkNotes(w).map((n) => n.text);
  const selected = state.selected === 'walk';
  return h('button', {
    type: 'button', class: 'walkcard', 'data-selected': String(selected), 'data-focus': 'opt-walk', 'aria-pressed': String(selected),
    onclick: () => selectOption('walk'),
  },
  h('span', { class: 'walkcard-ic' }, icon('walk', { size: 24 })),
  h('span', { class: 'walkcard-txt' },
    h('strong', null, `${w.meters <= 1200 ? 'Te queda cerca: camina' : 'A pie son'} ${fmtMin(w.minutes)} min`),
    h('span', null, `${fmtMeters(w.meters)} · gratis. Ver en el mapa`),
    notes.length ? h('span', null, notes.join(' ')) : null));
}

function optionCard(o, i) {
  const sel = state.selected === i;
  const tags = o.tags || [];
  const rid = `steps-${i}`;
  const cost = state.fares && tripCost(state.fares, o, routeOf);
  const off = offHours(o, routeOf, state.start || new Date());
  const arrive = new Date((state.start || new Date()).getTime() + o.totalMin * 60000);
  const head = h('button', {
    type: 'button', class: 'opt-head', 'aria-expanded': String(sel), 'aria-controls': rid, 'data-focus': `opt-${i}`,
    onclick: () => selectOption(i),
  },
  h('span', { class: 'opt-time' }, h('span', { class: 'num' }, String(fmtMin(o.totalMin))), h('span', { class: 'unit' }, 'min')),
  h('span', { class: 'opt-main' },
    h('span', { class: 'opt-chips' }, o.legs.filter((l) => l.type === 'bus').flatMap((l, k) => [
      k ? icon('arrow', { size: 14, cls: 'chip-arrow' }) : null, routeChip(l.routeId)])),
    h('span', { class: 'opt-meta' }, `${o.buses} ${plural(o.buses, 'bus', 'buses')} · camina ${fmtMin(o.walkMin)} min · llegas ~${fmtClock(arrive)}`),
    off ? h('span', { class: 'opt-off' }, icon('alert', { size: 15 }), `La ruta ${codeOf(off.routeId)} ${off.state === 'early' ? 'aún no sale' : 'ya no pasa'} a esa hora`) : null,
    tags.length ? h('span', { class: 'tags' },
      tags.includes('fewest') ? h('span', { class: 'tag tag--fewest' }, 'Menos buses') : null,
      tags.includes('fastest') ? h('span', { class: 'tag tag--fast' }, 'Más rápida') : null) : null),
  h('span', { class: 'opt-side' },
    cost ? h('span', { class: 'opt-cost', title: 'Costo estimado por persona' }, h('span', { class: 'sr-only' }, 'Costo estimado: '), fmtCop(cost.total)) : null,
    h('span', { class: 'opt-chev' }, icon('chevron', { size: 18 }))));

  const art = h('article', { class: 'opt', 'data-selected': String(sel) }, head);
  if (sel) art.appendChild(h('div', { class: 'opt-body', id: rid }, timeBar(o), stepsList(o), cost ? costBox(cost) : null));
  return art;
}

function timeBar(o) {
  const w = Math.max(0, o.walkMin || 0);
  const wt = Math.max(0, o.waitMin || 0);
  const r = Math.max(0, o.rideMin || 0);
  const seg = (cls, v) => (v > 0.4 ? h('span', { class: `seg seg--${cls}`, style: { flexGrow: String(v) } }) : null);
  return h('div', { class: 'timebar-wrap' },
    h('div', { class: 'timebar', role: 'img', 'aria-label': `Caminando ${fmtMin(w)} min, esperando ${fmtMin(wt)} min, en bus ${fmtMin(r)} min` },
      seg('walk', w), seg('wait', wt), seg('ride', r)),
    h('ul', { class: 'legend' },
      h('li', null, h('i', { class: 'dot dot--walk' }), `Caminas ${fmtMin(w)} min`),
      h('li', null, h('i', { class: 'dot dot--wait' }), `Esperas ~${fmtMin(wt)} min`),
      h('li', null, h('i', { class: 'dot dot--ride' }), `Vas en bus ${fmtMin(r)} min`)));
}

function costBox(cost) {
  const f = state.fares;
  const old = (state.start || new Date()).getFullYear() > f.year;
  const unsure = cost.items.filter((i) => !i.sure);
  return h('div', { class: 'cost' },
    h('p', { class: 'cost-head' }, icon('coin', { size: 18 }), h('strong', null, `${fmtCop(cost.total)} por persona`), h('span', null, `ida y vuelta ${fmtCop(cost.total * 2)}`)),
    cost.items.length > 1 ? h('ul', { class: 'cost-items' }, cost.items.map((i) => h('li', null, routeChip(i.routeId), fmtCop(i.value)))) : null,
    h('p', { class: 'cost-note' },
      cost.items.length > 1 ? 'Cada bus cobra su pasaje. ' : null,
      cost.sitmeTransfer ? 'Entre buses del SITME el transbordo podría no cobrarse: pregunta antes de pagar. ' : null,
      unsure.length ? `La tarifa de la ${unsure.map((i) => codeOf(i.routeId)).join(' y la ')} no está confirmada. ` : null,
      old ? `Ojo: son tarifas de ${f.year} y pueden haber subido. ` : `Tarifas ${f.year}. `,
      h('a', { href: f.source.url, target: '_blank', rel: 'noopener noreferrer' }, 'Fuente')));
}

function street(p, fallback) {
  return h('span', { class: 'street', 'data-k': ptKey(p) }, fallback);
}

function step(cls, mark, color, title, detail) {
  return h('li', { class: `step ${cls}`, style: color ? { '--c': safeColor(color), '--on': textOn(color) } : null },
    h('span', { class: 'step-mark', 'aria-hidden': 'true' }, mark),
    h('div', { class: 'step-body' }, h('p', { class: 'step-title' }, title), detail ? h('p', { class: 'step-detail' }, detail) : null));
}

function stepsList(o) {
  const legs = o.legs;
  const ol = h('ol', { class: 'steps' });
  let n = 0;
  legs.forEach((leg, idx) => {
    if (leg.type === 'walk') {
      if (leg.meters < 15) return;
      const nextBus = legs.slice(idx + 1).find((l) => l.type === 'bus');
      const hadBus = legs.slice(0, idx).some((l) => l.type === 'bus');
      let to;
      if (!nextBus) to = 'hasta tu destino';
      else if (!hadBus) to = `hasta donde tomas la ruta ${codeOf(nextBus.routeId)}`;
      else to = `hasta la ruta ${codeOf(nextBus.routeId)} (transbordo)`;
      ol.appendChild(step('step--walk', icon('walk', { size: 16 }), null, `Camina ${fmtMin(leg.minutes)} min`,
        h('span', null, `${fmtMeters(leg.meters)} ${to}`, walkNotes(leg).map((x) => h('span', { class: `wnote wnote--${x.kind}` }, icon(x.icon, { size: 15 }), x.text)))));
    } else {
      n += 1;
      const r = routeOf(leg.routeId);
      const color = r && r.color;
      const rawSign = r && r.signIda ? String(r.signIda).replace(/\s+/g, ' ').trim() : '';
      const sign = rawSign ? ` Cartel: «${rawSign.length > 70 ? `${rawSign.slice(0, 68).trim()}…` : rawSign}».` : '';
      ol.appendChild(step('step--bus', String(n), color,
        `Espera ~${fmtMin(leg.waitMinutes)} min la ruta ${codeOf(leg.routeId)}`,
        h('span', null, 'Súbete en ', street(leg.from, `el punto ${n} del mapa`), '.', sign)));
      ol.appendChild(step('step--ride', icon('bus', { size: 16 }), color,
        `Viaja ~${fmtMin(leg.minutes)} min`, `${fmtMeters(leg.meters)} en bus. Hazle la parada al conductor al llegar.`));
      ol.appendChild(step('step--alight', String(n), color,
        'Bájate aquí', h('span', null, street(leg.to, `el punto ${n} marcado en el mapa`), '.')));
    }
  });
  ol.appendChild(step('step--end', icon('flag', { size: 16 }), null, 'Llegas a tu destino', state.dest ? state.dest.label : ''));
  return ol;
}

// ---------------------------------------------------------------- routes tab
function sortedRoutes() {
  return [...state.routes].sort((a, b) => {
    // AMB routes by number first, then SITME routes (codes like P16N) alphabetically
    const sa = a.system ? 1 : 0, sb = b.system ? 1 : 0;
    if (sa !== sb) return sa - sb;
    const na = parseInt(a.code, 10) || 1e6;
    const nb = parseInt(b.code, 10) || 1e6;
    return na - nb || String(a.code).localeCompare(String(b.code));
  });
}

function renderMine() {
  const host = $('sgMineHost');
  if (host && suggest) host.replaceChildren(suggest.mineList());
}

function renderRouteList() {
  const q = norm(state.routeQuery);
  const { byCode, byText } = routeResults(sortedRoutes(), state.routeQuery);
  // a route number: that route alone; the ones that only mention the number ("Carrera 33") on request
  const list = byCode.length && !state.routeMore ? byCode : [...byCode, ...byText];
  const more = byCode.length && byText.length
    ? h('li', { class: 'route-more' }, h('button', { type: 'button', class: 'linkish', 'aria-expanded': String(state.routeMore),
      onclick: () => { state.routeMore = !state.routeMore; renderRouteList(); } },
      state.routeMore ? 'Ver solo la ruta ' + byCode.map((r) => r.code).join(', ') : `Ver ${byText.length} ${plural(byText.length, 'ruta más que menciona', 'rutas más que mencionan')} «${state.routeQuery.trim()}» en su recorrido`))
    : null;
  ui.routeList.replaceChildren(...list.map((r) => h('li', null,
    h('button', { type: 'button', class: 'route-item', 'data-route': r.id, onclick: () => openRoute(r.id) },
      routeChip(r.id),
      h('span', { class: 'route-item-txt' },
        h('strong', null, r.name),
        h('span', null, [r.system ? 'SITME' : r.company, r.freqPeak ? `cada ${r.freqPeak} min` : null, r.approx ? 'trazado aproximado' : null].filter(Boolean).join(' · '))),
      icon('chevron', { size: 18, cls: 'route-item-chev' })))));
  if (more) ui.routeList.appendChild(more);
  $('routeFilterInfo').textContent = state.routes.length
    ? (q ? (byCode.length ? `${byCode.length === 1 ? 'La ruta' : 'Las rutas'} con el número «${state.routeQuery.trim()}»` : `${list.length} ${plural(list.length, 'ruta encontrada', 'rutas encontradas')}`) : `${state.routes.length} rutas del AMB y del SITME. Toca una para verla en el mapa.`)
    : 'Cargando rutas…';
  if (state.routes.length && !list.length) ui.routeList.replaceChildren(h('li', { class: 'muted pad' }, 'No hay rutas con esa búsqueda.'));
}

function row(label, value) {
  if (value == null || value === '' || value === 0) return null;
  return h('div', { class: 'kv' }, h('dt', null, label), h('dd', null, value));
}

function openRoute(id) {
  const r = routeOf(id);
  if (!r) return;
  state.routeId = r.id;
  const sched = [r.firstDeparture ? `Primer despacho ${r.firstDeparture}` : null, r.lastDeparture ? `Último ${r.lastDeparture}` : null].filter(Boolean).join(' · ');
  const color = safeColor(r.color);
  const card = h('article', { class: 'rdetail', style: { '--c': color, '--on': textOn(color) } },
    h('button', { type: 'button', class: 'back-btn', id: 'routeBack', onclick: closeRoute }, icon('back', { size: 18 }), 'Todas las rutas'),
    h('header', { class: 'rdetail-head' },
      h('span', { class: 'chip chip--xl', style: { '--c': color, '--on': textOn(color) } }, r.code),
      h('div', null,
        h('h2', { class: 'rdetail-name' }, r.name),
        h('p', { class: 'rdetail-badges' },
          r.system ? h('span', { class: 'tag tag--fewest' }, r.system) : null,
          r.integrated && !r.system ? h('span', { class: 'tag tag--fewest' }, 'Integrada') : null,
          r.approx ? h('span', { class: 'tag tag--fast' }, 'Trazado aproximado') : null,
          h('span', { class: 'tag tag--soft' }, r.loop ? 'Circular' : 'Ida y regreso')))),
    h('p', { class: 'note' }, icon('info', { size: 16 }), 'Las flechas del mapa muestran el sentido del recorrido.'),
    // the one way to report a problem with this route, near the top so it is seen without scrolling
    h('button', { type: 'button', class: 'sg-fixlink', onclick: () => suggest.startFix(r.id) }, icon('edit', { size: 16 }), 'Reportar un error en esta ruta'),
    r.community ? h('p', { class: 'note note--warn' }, icon('info', { size: 16 }),
      h('span', null, `Recorrido corregido con una sugerencia de la comunidad (${r.community.date}).${r.community.comment ? ` «${r.community.comment}»` : ''}`)) : null,
    r.gone ? h('p', { class: 'note note--warn' }, icon('alert', { size: 16 }),
      h('span', null, `La comunidad avisa que esta ruta podría ya no operar (${r.gone.date}).${r.gone.comment ? ` «${r.gone.comment}»` : ''}`)) : null,
    r.approx ? h('p', { class: 'note note--warn' }, icon('info', { size: 16 }),
      h('span', null, r.sourceName === 'Comunidad'
        ? 'Esta ruta la dibujó un usuario de Cupo y todavía no está confirmada por el operador. '
        : r.sourceName === 'Paradas'
        ? 'Esta ruta no tiene mapa oficial publicado: la dibujamos por las calles de sus paradas, así que puede variar en algunas cuadras. '
        : r.sourceName === 'Ajuste'
        ? 'Partimos del mapa oficial del AMB y ajustamos algunos tramos a las calles por donde pasan sus paradas, así que puede variar en algunas cuadras. '
        : 'El SITME no publica el mapa de esta ruta: la dibujamos por las calles de su recorrido oficial, así que puede variar en algunas cuadras. ',
        r.source ? h('a', { href: r.source, target: '_blank', rel: 'noopener noreferrer' }, `Fuente (${r.sourceDate || 'ver'})`) : null)) : null,
    r.extNote ? h('p', { class: 'note note--warn' }, icon('info', { size: 16 }),
      h('span', null, r.extNote)) : null,
    h('dl', { class: 'kvs' },
      row('Empresa', r.company),
      row('Terminal', r.terminal),
      row('Frecuencia', freqText(r)),
      row('Horario', sched),
      row('Pasaje', state.fares ? `${fmtCop(busFare(state.fares, r).value)}${busFare(state.fares, r).sure ? '' : ' (sin confirmar)'} · tarifa ${state.fares.year}` : ''),
      row('Longitud', r.lengthKm ? `${String(r.lengthKm).replace('.', ',')} km` : ''),
      row('Cartel de ida', r.signIda),
      row('Cartel de regreso', r.signRegreso),
      row('Recorrido', r.itinerary)),
  );
  ui.routeDetail.replaceChildren(card);
  ui.routeDetail.hidden = false;
  $('routesIndex').hidden = true;
  if (!desktopMq.matches && sheet.snap === 'full') sheet.setSnap('half');
  mapView.drawRoute(r, insets());
  updateSummary();
  announce(`Ruta ${r.code}, ${r.name}.`);
  $('routeBack').focus({ preventScroll: true });
  $('sheetBody').scrollTop = 0;
}

function closeRoute() {
  const id = state.routeId;
  state.routeId = null;
  ui.routeDetail.hidden = true;
  $('routesIndex').hidden = false;
  mapView.clearOverlay();
  if (!desktopMq.matches && sheet.snap !== 'full') sheet.setSnap('full');   // back to the list
  updateSummary();
  const btn = ui.routeList.querySelector(`[data-route="${CSS.escape(String(id))}"]`);
  if (btn) btn.focus({ preventScroll: false });
}

// ---------------------------------------------------------------- tabs
function setTab(tab, { focus = false } = {}) {
  state.tab = tab;
  const plan = tab === 'plan';
  $('tabPlan').setAttribute('aria-selected', String(plan));
  $('tabRoutes').setAttribute('aria-selected', String(!plan));
  $('tabPlan').tabIndex = plan ? 0 : -1;
  $('tabRoutes').tabIndex = plan ? -1 : 0;
  $('planPanel').hidden = !plan;
  $('routesPanel').hidden = plan;
  $('sheetBody').scrollTop = 0;
  mapView.clearOverlay();
  if (plan) {
    if (state.status === 'results') drawSelection();
  } else if (state.routeId) {
    mapView.drawRoute(routeOf(state.routeId), insets());
  }
  if (focus) (plan ? $('tabPlan') : $('tabRoutes')).focus();
  updateSummary();
}

// ---------------------------------------------------------------- boot
function wireUi() {
  const clearBtns = { origin: $('clearOrigin'), dest: $('clearDest') };
  clearBtns.origin.appendChild(icon('close', { size: 18 }));
  clearBtns.dest.appendChild(icon('close', { size: 18 }));
  $('locateBtn').appendChild(icon('locate', { size: 20 }));
  $('swapBtn').appendChild(icon('swap', { size: 20 }));

  const make = (kind, extra) => createCombobox({
    input: $(`${kind}Input`),
    list: $(`${kind}List`),
    announce,
    getBias: () => {
      const c = mapView.map.getCenter();
      return c.lng > -73.25 && c.lng < -72.98 && c.lat > 6.92 && c.lat < 7.2 ? { lat: c.lat, lng: c.lng } : null;
    },
    browse: true,
    getOther: () => state[kind === 'origin' ? 'dest' : 'origin'],
    onQuery: () => mapView.clearPins(),
    onShowMap: (items) => {
      if (!desktopMq.matches) sheet.setSnap('peek', { silent: true });
      mapView.showPins(items, insets());
      announce(`${items.length} lugares en el mapa. Toca uno para elegirlo.`);
    },
    onSelect: (pt) => setPoint(kind, pt),
    onClear: () => { if (state[kind]) { state[kind] = null; mapView.setPoint(kind, null); maybePlan(); } },
    onValue: (v) => { clearBtns[kind].hidden = !v; },
    ...extra,
  });
  ui.origin = make('origin', { allowLocate: true, onLocate: locate });
  ui.dest = make('dest', {});

  clearBtns.origin.addEventListener('click', () => { ui.origin.setValue(''); state.origin = null; mapView.setPoint('origin', null); maybePlan(); ui.origin.focus(); });
  clearBtns.dest.addEventListener('click', () => { ui.dest.setValue(''); state.dest = null; mapView.setPoint('dest', null); maybePlan(); ui.dest.focus(); });
  $('locateBtn').addEventListener('click', locate);
  $('swapBtn').addEventListener('click', swap);
  $('searchForm').addEventListener('submit', (e) => e.preventDefault());

  ui.results = $('results');
  ui.routeList = $('routeList');
  ui.routeDetail = $('routeDetail');

  sheet = createSheet({ sheet: $('sheet'), handle: $('sheetHandle') });
  const ro = new ResizeObserver(() => {
    document.documentElement.style.setProperty('--search-h', `${$('searchCard').offsetHeight}px`);
    sheet.refresh();
  });
  ro.observe($('searchCard'));

  // tabs
  $('tabPlan').addEventListener('click', () => setTab('plan'));
  $('tabRoutes').addEventListener('click', () => setTab('routes'));
  for (const t of [$('tabPlan'), $('tabRoutes')]) {
    t.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const to = e.key === 'ArrowLeft' || e.key === 'Home' ? 'plan' : 'routes';
        setTab(to, { focus: true });
      }
    });
  }
  // peek sheet: picking a tab should reveal its content
  for (const t of [$('tabPlan'), $('tabRoutes')]) {
    t.addEventListener('click', () => {
      if (desktopMq.matches) return;
      // Rutas is a list to scroll: open it tall. With a route open (its map matters), or Planear: half
      if (t.id === 'tabRoutes' && !state.routeId) { if (sheet.snap !== 'full') sheet.setSnap('full'); }
      else if (sheet.snap === 'peek') sheet.setSnap('half');
    });
  }

  $('routeFilter').addEventListener('input', (e) => { state.routeQuery = e.target.value; state.routeMore = false; renderRouteList(); });
  // typing a route: the list gets the whole screen (the keyboard takes the bottom half)
  $('routeFilter').addEventListener('focus', () => { if (!desktopMq.matches && sheet.snap !== 'full') sheet.setSnap('full'); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.tab === 'routes' && state.routeId && !e.defaultPrevented && !(suggest && suggest.active())) closeRoute();
  });
}

async function loadData() {
  // the street graph only improves walks: if it fails we still plan with straight-line estimates
  const walkP = fetch('data/walk.json', { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const faresP = fetch('data/fares.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null); // no fares: trips show no cost
  const acceptedP = fetchAccepted(); // community fixes you approved in the admin panel ([] if off or offline)
  const res = await fetch('data/routes.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`routes.json ${res.status}`);
  const data = await res.json();
  const walkData = await walkP;
  state.fares = await faresP;
  if (!walkData) console.warn('walk.json no disponible: caminatas estimadas en línea recta');
  const base = (data.routes || []).map((r) => ({ ...r, id: String(r.id), code: String(r.code ?? r.id) }));
  state.routes = applyAccepted(base, await acceptedP).routes;
  state.byId = new Map(state.routes.map((r) => [r.id, r]));
  let s = 90; let n = -90; let w = 180; let e = -180;
  for (const r of state.routes) {
    for (const [la, lo] of r.coords || []) {
      if (la < s) s = la; if (la > n) n = la; if (lo < w) w = lo; if (lo > e) e = lo;
    }
  }
  const m = 0.03; // ~3 km margin
  state.bounds = state.routes.length ? { s: s - m, n: n + m, w: w - m, e: e + m } : null;
  state.network = buildNetwork(state.routes, walkData);
  state.dataVersion = data.generated || '';
  $('routeCount').textContent = String(state.routes.length);
}

async function boot() {
  if (typeof L === 'undefined') {
    document.getElementById('results').replaceChildren(h('p', { class: 'pad' }, 'No pudimos cargar el mapa. Revisa tu conexión y recarga la página.'));
    return;
  }
  mapView = createMapView({
    el: $('map'),
    reduceMotion,
    onPick: (kind, pt) => {
      setPoint(kind, { ...pt, label: pt.label || MAP_POINT }, { fly: false });
      if (!pt.label) nameByStreet(kind, pt);
    },
    onDragEnd: (kind, pt) => {
      state[kind] = { ...pt, label: MAP_POINT };
      ui[kind].setValue(MAP_POINT);
      state.notice = null;
      maybePlan();
      nameByStreet(kind, pt);
    },
  });
  wireUi();
  suggest = createSuggest({
    mapView, sheet, announce, routeOf, desktopMq, insets,
    getRoutes: sortedRoutes,
    getWalk: () => state.network && state.network.walk,
    getDataVersion: () => state.dataVersion || '',
    panel: $('suggestPanel'),
    mapHost: document.querySelector('.map-wrap'),
    onEnter: () => {
      document.body.classList.add('is-suggesting');
      for (const el of [$('planPanel'), $('routesPanel'), document.querySelector('.tabs')]) el.hidden = true;
      $('sheetBody').scrollTop = 0;
    },
    onExit: () => {
      document.body.classList.remove('is-suggesting');
      document.querySelector('.tabs').hidden = false;
      renderMine();
      setTab(state.tab);
      if (state.tab === 'routes' && state.routeId) openRoute(state.routeId);
    },
  });
  // a shared trip: #viaje=lat,lng,name;lat,lng,name
  const openShared = () => {
    const trip = tripFromHash(location.hash);
    if (!trip) return;
    setPoint('origin', trip.origin, { fly: false });
    setPoint('dest', trip.dest, { fly: false });
  };
  openShared();
  render();
  try {
    await loadData();
    if (state.bounds) {
      const m = 0.05;   // ~5 km beyond the network's own margin: room to look around, never an empty map
      mapView.setLimits({ s: state.bounds.s - m, n: state.bounds.n + m, w: state.bounds.w - m, e: state.bounds.e + m });
    }
    renderRouteList();
    renderMine();
    suggest.handleHash();
    window.addEventListener('hashchange', () => { if (!suggest.handleHash()) openShared(); });
    if (state.origin && state.dest) maybePlan();
    else render();
  } catch (err) {
    console.error(err);
    state.dataFailed = true;
    state.status = 'dataError';
    $('routeFilterInfo').textContent = 'No pudimos cargar las rutas.';
    render();
  }
}

boot();
