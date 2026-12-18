// Cupo admin panel: review community route suggestions stored in Supabase.
// Security does not depend on this page being hidden: the database rules (supabase/schema.sql) only let
// accounts listed in private.admins read or change suggestions. This page just shows what the rules allow.
import { h } from './dom.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { rowToSuggestion, compareLines, lengthM } from './suggest-core.js';

const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIB = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>';
const EDIT_COLOR = '#C2410C';
const STATUS = { pending: 'Pendiente', accepted: 'Aceptada', rejected: 'Rechazada' };
const KIND = { fix: 'Corrección de recorrido', new: 'Ruta nueva', gone: 'Ya no opera' };
const FILTERS = [['pending', 'Pendientes'], ['accepted', 'Aceptadas'], ['rejected', 'Rechazadas'], ['all', 'Todas']];

const $ = (id) => document.getElementById(id);
const main = $('main');
const who = $('who');
const say = (t) => { $('live').textContent = t; };

let sb = null;
let user = null;
let routes = new Map();
let dataVersion = '';
let rows = [];
let filter = 'pending';
let selId = null;
let map = null;
let layer = null;
let busy = false;
let loaded = false;

const fmtDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });
};
const km = (m) => `${(m / 1000).toLocaleString('es-CO', { maximumFractionDigits: 1 })} km`;

function show(...children) {
  if (map) { map.remove(); map = null; layer = null; }
  main.replaceChildren(...children);
}
const message = (title, ...body) => show(h('section', { class: 'ad-card ad-narrow' }, h('h2', null, title), ...body));

// ---------------------------------------------------------------- auth
async function boot() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    message('Falta conectar Supabase', h('p', null, 'Pon la URL del proyecto y la clave pública en js/config.js. Los pasos están en docs/SUPABASE.md.'));
    return;
  }
  let createClient;
  try {
    ({ createClient } = await import(SUPABASE_JS));
  } catch {
    message('No se pudo cargar Supabase', h('p', null, 'Revisa tu conexión y recarga la página.'));
    return;
  }
  sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  // Supabase advises against awaiting its own calls inside this callback: defer the work.
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'SIGNED_OUT') {
      setTimeout(() => onSession(session), 0);
    }
  });
}

async function onSession(session) {
  const newUser = session ? session.user : null;
  if (newUser && user && newUser.id === user.id && loaded) return; // token refresh / duplicate event
  user = newUser;
  if (location.search.includes('code=') || location.hash.includes('access_token')) {
    history.replaceState(null, '', location.pathname); // drop the one-time login code from the address bar
  }
  if (!user) { who.replaceChildren(); loginScreen(); return; }
  who.replaceChildren(
    h('span', null, user.email || 'Sesión iniciada'),
    h('button', { type: 'button', class: 'ad-btn ad-btn--ghost', onclick: signOut }, 'Salir'));
  const { data: isAdmin, error } = await sb.rpc('cupo_am_admin');
  if (error) {
    message('No se pudo comprobar tu cuenta', h('p', null, `Supabase respondió: ${error.message}`),
      h('p', null, '¿Ejecutaste supabase/schema.sql en el SQL Editor?'));
    return;
  }
  if (!isAdmin) { notAdminScreen(); return; }
  await loadAll();
}

function loginScreen() {
  message('Acceso restringido',
    h('p', null, 'Entra con la cuenta de Google autorizada.'),
    h('button', { type: 'button', class: 'ad-btn ad-btn--primary', onclick: signIn }, 'Entrar con Google'));
}

async function signIn() {
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: `${location.origin}${location.pathname}` },
  });
  if (error) say(`No se pudo iniciar sesión: ${error.message}`);
}

async function signOut() {
  await sb.auth.signOut();
  rows = []; selId = null; loaded = false;
}

function notAdminScreen() {
  const sql = `insert into private.admins (user_id) values ('${user.id}');`;
  message('Esta cuenta no tiene acceso',
    h('p', null, 'Si eres quien administra Cupo y es la primera vez que entras, ejecuta esta línea en Supabase › SQL Editor y recarga la página:'),
    h('pre', { class: 'ad-code' }, sql),
    h('button', { type: 'button', class: 'ad-btn', onclick: () => navigator.clipboard.writeText(sql).then(() => say('Copiado.'), () => {}) }, 'Copiar'),
    h('p', { class: 'ad-fine' }, 'Después desactiva el registro de cuentas nuevas en Authentication (pasos en docs/SUPABASE.md).'));
}

// ---------------------------------------------------------------- data
async function loadAll() {
  show(h('p', { class: 'ad-msg' }, 'Cargando sugerencias…'));
  if (!routes.size) {
    try {
      const res = await fetch('data/routes.json', { cache: 'no-cache' });
      const data = await res.json();
      dataVersion = data.generated || '';
      routes = new Map((data.routes || []).map((r) => [String(r.id), r]));
    } catch { /* the list still works without base routes */ }
  }
  await refresh();
}

async function refresh() {
  const { data, error } = await sb.from('suggestions').select('*').order('created_at', { ascending: false }).limit(1000);
  if (error) {
    message('No se pudieron leer las sugerencias', h('p', null, error.message));
    return;
  }
  rows = data || [];
  loaded = true;
  if (selId && !rows.some((r) => r.id === selId)) selId = null;
  dashboard();
}

async function setStatus(row, status, note) {
  if (busy) return;
  busy = true;
  const patch = { status, review_note: note, reviewed_at: status === 'pending' ? null : new Date().toISOString() };
  const { data, error } = await sb.from('suggestions').update(patch).eq('id', row.id).select();
  busy = false;
  if (error || !data || data.length !== 1) {
    say(`No se guardó: ${error ? error.message : 'sin permiso'}`);
    window.alert(`No se guardó el cambio. ${error ? error.message : 'La base de datos no lo permitió.'}`);
    return;
  }
  Object.assign(row, data[0]);
  const next = status !== 'pending' && filter === 'pending' ? visible().find((r) => r.id !== row.id) : row;
  selId = next ? next.id : null;
  say(`Sugerencia ${STATUS[status].toLowerCase()}.`);
  dashboard();
}

async function remove(row) {
  if (!window.confirm('¿Borrar esta sugerencia para siempre? No se puede deshacer.')) return;
  const { data, error } = await sb.from('suggestions').delete().eq('id', row.id).select('id');
  if (error || !data || !data.length) { window.alert(`No se borró. ${error ? error.message : ''}`); return; }
  rows = rows.filter((r) => r.id !== row.id);
  selId = null;
  say('Sugerencia borrada.');
  dashboard();
}

function download(row) {
  const s = rowToSuggestion(row);
  const blob = new Blob([JSON.stringify(s, null, 1)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `cupo-sugerencia-${s.id}.json` });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------------------------------------------------------- view
const visible = () => (filter === 'all' ? rows : rows.filter((r) => r.status === filter));
const routeLabel = (row) => {
  if (row.kind === 'new') return row.name || 'Ruta nueva';
  const r = routes.get(String(row.route_id));
  return r ? `${r.code} · ${r.name}` : `Ruta ${row.route_id}`;
};

function dashboard() {
  const list = visible();
  if (!selId && list.length) selId = list[0].id;
  const sel = rows.find((r) => r.id === selId) || null;
  const count = (f) => (f === 'all' ? rows.length : rows.filter((r) => r.status === f).length);

  const aside = h('aside', { class: 'ad-list', 'aria-label': 'Sugerencias' },
    h('div', { class: 'ad-filters', role: 'tablist' }, FILTERS.map(([f, label]) =>
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(filter === f), class: `ad-chip${filter === f ? ' is-on' : ''}`,
        onclick: () => { filter = f; selId = null; dashboard(); } }, `${label} (${count(f)})`))),
    h('button', { type: 'button', class: 'ad-btn ad-btn--ghost ad-refresh', onclick: refresh }, 'Actualizar'),
    list.length ? h('ul', null, list.map((row) => h('li', null,
      h('button', { type: 'button', class: `ad-item${row.id === selId ? ' is-sel' : ''}`, 'aria-current': row.id === selId ? 'true' : null,
        onclick: () => { selId = row.id; dashboard(); } },
        h('span', { class: `ad-badge ad-badge--${row.kind}` }, KIND[row.kind] || row.kind),
        h('strong', null, routeLabel(row)),
        h('span', { class: 'ad-meta' }, `${fmtDate(row.created_at)} · ${STATUS[row.status] || row.status}`),
        row.comment ? h('span', { class: 'ad-snippet' }, row.comment) : null))))
      : h('p', { class: 'ad-empty' }, filter === 'pending' ? 'No hay sugerencias pendientes.' : 'Nada por aquí.'));

  show(aside, sel ? detail(sel) : h('section', { class: 'ad-detail ad-empty' }, 'Elige una sugerencia de la lista.'));
  if (sel) drawMap(sel);
}

function detail(row) {
  const s = rowToSuggestion(row);
  const base = row.kind === 'new' ? null : routes.get(String(row.route_id));
  const facts = [['Estado', STATUS[row.status] || row.status], ['Recibida', fmtDate(row.created_at)]];
  if (row.reviewed_at) facts.push(['Revisada', fmtDate(row.reviewed_at)]);
  if (row.kind === 'new') {
    facts.push(['Nombre', row.name || '—']);
    if (row.code) facts.push(['Código', row.code]);
    if (row.company) facts.push(['Empresa', row.company]);
  }
  if (s.coords.length > 1) facts.push(['Largo propuesto', km(lengthM(s.coords))]);
  if (base && s.coords.length > 1 && row.kind === 'fix') {
    const c = compareLines(base.coords || [], s.coords);
    facts.push(['Recorrido actual', `${c.baseKm.toLocaleString('es-CO', { maximumFractionDigits: 1 })} km`]);
    facts.push(['Mantiene', `${Math.round(c.kept * 100)} % del trazado actual`]);
    facts.push(['Por calles nuevas', km(Math.max(0, (1 - c.shared) * c.newKm * 1000))]);
  }
  if (row.loop) facts.push(['Circular', 'Sí']);
  const otherAccepted = row.kind !== 'new' && rows.find((r) => r.id !== row.id && r.status === 'accepted' && r.kind === row.kind && r.route_id === row.route_id);
  const stale = row.data_version && dataVersion && row.data_version !== dataVersion;

  const note = h('textarea', { id: 'adNote', class: 'ad-input', rows: '2', maxlength: '500', placeholder: 'Solo tú la ves' });
  note.value = row.review_note || '';
  const act = (status, label, cls = '') => h('button', { type: 'button', class: `ad-btn ${cls}`, onclick: () => setStatus(row, status, note.value.trim()) }, label);

  return h('section', { class: 'ad-detail', 'aria-label': 'Detalle' },
    h('div', { id: 'adMap', class: 'ad-map', role: 'img', 'aria-label': 'Mapa: la franja gris es la ruta actual; la línea naranja es la propuesta' }),
    h('div', { class: 'ad-legend' },
      base ? h('span', null, h('i', { class: 'ad-sw ad-sw--base' }), 'Ruta actual') : null,
      s.coords.length > 1 ? h('span', null, h('i', { class: 'ad-sw ad-sw--new' }), 'Propuesta') : null),
    h('div', { class: 'ad-card' },
      h('p', { class: `ad-badge ad-badge--${row.kind}` }, KIND[row.kind] || row.kind),
      h('h2', null, routeLabel(row)),
      row.comment ? h('blockquote', { class: 'ad-quote' }, row.comment) : h('p', { class: 'ad-fine' }, 'Sin comentario.'),
      h('dl', { class: 'ad-facts' }, facts.map(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      stale ? h('p', { class: 'ad-warn' }, 'Se dibujó sobre una versión anterior de las rutas. Revisa que siga teniendo sentido.') : null,
      otherAccepted ? h('p', { class: 'ad-warn' }, `Ya hay otra sugerencia aceptada para esta ruta (${fmtDate(otherAccepted.reviewed_at)}). La más reciente es la que se muestra en la app.`) : null,
      row.kind === 'gone' ? h('p', { class: 'ad-fine' }, 'Si la aceptas, la app avisará que la ruta podría ya no operar. La ruta no se borra.') : null,
      h('label', { class: 'ad-label', for: 'adNote' }, 'Nota interna'),
      note,
      h('div', { class: 'ad-actions' },
        row.status !== 'accepted' ? act('accepted', 'Aceptar', 'ad-btn--primary') : null,
        row.status !== 'rejected' ? act('rejected', 'Rechazar', 'ad-btn--danger') : null,
        row.status !== 'pending' ? act('pending', 'Volver a pendiente') : null),
      h('p', { class: 'ad-fine' }, row.status === 'accepted'
        ? 'Aceptada: ya se ve en Cupo para todos. Para dejarla fija en los datos, corre tools/pull_accepted.py.'
        : 'Al aceptarla se ve en Cupo para todos al recargar la página.'),
      h('div', { class: 'ad-actions ad-actions--minor' },
        h('button', { type: 'button', class: 'ad-btn ad-btn--ghost', onclick: () => download(row) }, 'Descargar JSON'),
        h('button', { type: 'button', class: 'ad-btn ad-btn--ghost ad-btn--danger-text', onclick: () => remove(row) }, 'Borrar')),
      h('p', { class: 'ad-fine ad-id' }, `id ${row.id}`)));
}

function drawMap(row) {
  const el = $('adMap');
  if (!el || typeof L === 'undefined') return;
  map = L.map(el, { zoomControl: true, attributionControl: true });
  L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIB }).addTo(map);
  layer = L.featureGroup().addTo(map);
  const base = row.kind === 'new' ? null : routes.get(String(row.route_id));
  const sugg = Array.isArray(row.coords) ? row.coords : [];
  if (base && base.coords && base.coords.length > 1) {
    L.polyline(base.coords, { color: '#4B5563', weight: 11, opacity: 0.45 }).addTo(layer);
    L.polyline(base.coords, { color: '#374151', weight: 2.5, opacity: 0.9, dashArray: '6 6' }).addTo(layer);
  }
  if (sugg.length > 1) {
        L.polyline(sugg, { color: EDIT_COLOR, weight: 5, opacity: 0.95 }).addTo(layer);
    L.circleMarker(sugg[0], { radius: 7, color: '#fff', weight: 2, fillColor: EDIT_COLOR, fillOpacity: 1 }).bindTooltip('Inicio').addTo(layer);
    L.circleMarker(sugg[sugg.length - 1], { radius: 7, color: EDIT_COLOR, weight: 3, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('Final').addTo(layer);
  }
  const line = sugg.length > 1 ? sugg : base && base.coords && base.coords.length > 1 ? base.coords : null;
  if (line && row.comment) {
    const text = row.comment.length > 90 ? `${row.comment.slice(0, 89)}…` : row.comment;
    L.tooltip({ permanent: true, direction: 'top', offset: [0, -10], className: 'ad-note-tip' })
      .setLatLng(line[Math.floor(line.length / 2)]).setContent(h('span', null, text)).addTo(layer);
  }
  const b = layer.getBounds();
  if (b.isValid()) map.fitBounds(b, { padding: [24, 24] });
  else map.setView([7.1, -73.12], 12);
}

document.addEventListener('visibilitychange', () => {
  const typing = document.activeElement && document.activeElement.id === 'adNote';
  if (document.visibilityState === 'visible' && sb && user && loaded && !busy && !typing) refresh();
});

boot();
