// Accessible autocomplete (ARIA combobox + listbox).
// Empty box: my location, recent places, kinds of place, popular places.
// Typing: address (parsed) -> places (popular + data/places.json, instant) -> more from Photon, one list without repeats.
import { h, icon } from './dom.js';
import { POPULAR, matchPlaces, norm, getRecent, addRecent, clearRecent } from './places.js';
import { searchLocal, mergeResults, loadPlaces, kmBetween } from './localsearch.js';
import { searchPlaces, getCachedSearch } from './geocode.js';
import { parseAddress, lookupAddress, looksLikeAddress, loadStreets } from './address.js';

const DEBOUNCE_MS = 350;
const MIN_CHARS = 3;
const FIRST = 8;          // results shown before "Ver más"
const MAX_RESULTS = 40;
const ICON_ALIAS = { transport: 'bus', place: 'pin' };
const KINDS = [['Supermercados', 'supermercado', 'shop'], ['Hospitales', 'hospital', 'health'], ['Droguerías', 'drogueria', 'health'], ['Bancos', 'banco', 'bank'],
  ['Colegios', 'colegio', 'edu'], ['Restaurantes', 'restaurante', 'food'], ['Parques', 'parque', 'park'], ['Centros comerciales', 'centro comercial', 'shop']];

const stripMarks = (c) => c.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Text node(s) with the parts that match the typed words wrapped in <mark>. Builds nodes only (no innerHTML). */
function highlight(text, q) {
  const words = norm(q).split(' ').filter((w) => w.length >= 2);
  const src = String(text);
  if (!words.length) return src;
  let flat = '';
  const map = [];
  for (let i = 0; i < src.length; i++) {
    const n = stripMarks(src[i]);
    for (let k = 0; k < n.length; k++) {
      flat += n[k];
      map.push(i);
    }
  }
  const hit = new Array(src.length).fill(false);
  for (const w of words) {
    let from = 0;
    for (;;) {
      const at = flat.indexOf(w, from);
      if (at < 0) break;
      for (let k = at; k < at + w.length; k++) hit[map[k]] = true;
      from = at + w.length;
    }
  }
  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < src.length) {
    let j = i;
    while (j < src.length && hit[j] === hit[i]) j++;
    const chunk = src.slice(i, j);
    frag.appendChild(hit[i] ? h('mark', { class: 'hl' }, chunk) : document.createTextNode(chunk));
    i = j;
  }
  return frag;
}

export function createCombobox({ input, list, allowLocate = false, browse = false, getBias, getOther, onSelect, onLocate, onClear, onValue, onShowMap, onQuery, announce }) {
  let options = []; // selectable entries currently rendered
  let active = -1;
  let isOpen = false;
  let committed = '';
  let remote = { state: 'idle', results: [], query: '' };
  let addr = { query: '', list: [] };
  let streetsData = null;
  let places = null;        // local index, loaded the first time the box is used
  let expanded = false;     // "Ver más" pressed for this query
  let timer = null;
  let ctrl = null;

  const effectiveQuery = () => (input.value === committed ? '' : input.value.trim());

  function setOpen(v) {
    isOpen = v;
    list.hidden = !v;
    input.setAttribute('aria-expanded', String(v));
    if (!v) {
      active = -1;
      input.removeAttribute('aria-activedescendant');
    }
  }

  function optionEl(item, idx, q) {
    const id = `${list.id}-opt-${idx}`;
    const ic = item.icon || (item.kind === 'locate' ? 'locate' : item.kind === 'popular' ? 'star' : item.kind === 'recent' ? 'clock' : item.kind === 'more' ? 'plus' : item.kind === 'map' ? 'map' : item.kind === 'address' ? 'addr' : 'pin');
    const tone = item.kind === 'locate' ? 'locate' : item.kind === 'popular' ? 'popular' : item.kind === 'address' ? 'addr' : ic;
    const li = h('li', { role: 'option', id, class: `opt-row opt-row--${item.kind}`, 'aria-selected': 'false' },
      h('span', { class: `opt-ic opt-ic--${tone}`, 'aria-hidden': 'true' }, icon(ICON_ALIAS[ic] || ic, { size: 18 })),
      h('span', { class: 'opt-txt' },
        h('span', { class: 'opt-title' }, item.kind === 'locate' || item.kind === 'more' || item.kind === 'map' ? item.title : highlight(item.title, q)),
        item.sub ? h('span', { class: 'opt-sub' }, item.sub) : null),
      item.far ? h('span', { class: 'opt-far' }, item.far) : null);
    li.addEventListener('mousedown', (e) => e.preventDefault()); // keep input focus
    li.addEventListener('click', () => choose(idx));
    li.addEventListener('mousemove', () => { if (active !== idx) setActive(idx, false); });
    return li;
  }

  function catEl(item, idx) {
    const el = h('span', { role: 'option', id: `${list.id}-opt-${idx}`, class: 'opt-cat', 'aria-selected': 'false' }, icon(item.icon, { size: 16 }), item.title);
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => choose(idx));
    return el;
  }

  /** Everything we know for q, best first: popular places, the local index, then what only Photon has. */
  function results(q) {
    const popular = matchPlaces(q, 4).map((p) => ({ ...p, popular: true }));
    const local = places ? searchLocal(places, q, { bias: currentBias(), limit: MAX_RESULTS }) : [];
    const far = remote.query === q && remote.state === 'done' ? remote.results : [];
    return mergeResults(popular, local, far).slice(0, MAX_RESULTS);
  }

  function render() {
    const q = effectiveQuery();
    let found = [];
    const rows = [];
    options = [];
    const addOption = (item) => { options.push(item); rows.push({ option: options.length - 1 }); };

    if (allowLocate && !q) addOption({ kind: 'locate', title: 'Mi ubicación', sub: 'Usar el GPS de tu teléfono' });

    const addrList = addr.query === q ? addr.list : [];
    if (addrList.length) {
      rows.push({ head: 'Dirección' });
      for (const a of addrList) addOption({ kind: 'address', title: a.label, sub: a.sub, lat: a.lat, lng: a.lng, label: a.label });
    }

    if (!q) {
      const recent = browse ? getRecent() : [];
      if (recent.length) {
        rows.push({ head: 'Recientes', action: { text: 'Borrar', run: () => { clearRecent(); render(); } } });
        for (const p of recent) addOption({ kind: 'recent', title: p.label, sub: p.sub, lat: p.lat, lng: p.lng, label: p.label });
      }
      if (browse && places) {
        rows.push({ head: 'Buscar por tipo' });
        const from = options.length;
        for (const [title, query, ic] of KINDS) options.push({ kind: 'cat', title, query, icon: ic });
        rows.push({ cats: options.slice(from).map((_, k) => from + k) });
      }
      rows.push({ head: 'Lugares populares' });
      for (const p of POPULAR) addOption({ kind: 'popular', title: p.name, sub: p.sub, lat: p.lat, lng: p.lng, label: p.name });
    } else {
      found = results(q);
      if (found.length) {
        rows.push({ head: found.length > 1 ? `Lugares (${found.length})` : 'Lugares' });
        const other = getOther ? getOther() : null;
        for (const r of expanded ? found : found.slice(0, FIRST)) {
          const km = other ? kmBetween(other, r) : 0;
          addOption({ kind: r.popular ? 'popular' : 'osm', title: r.name, sub: r.sub, lat: r.lat, lng: r.lng, label: r.label, icon: r.popular ? null : r.icon,
            far: other ? (km < 1 ? `${Math.max(10, Math.round(km * 100) * 10)} m` : `${km.toFixed(1).replace('.', ',')} km`) : null });
        }
        if (!expanded && found.length > FIRST) addOption({ kind: 'more', title: `Ver ${found.length - FIRST} resultados más` });
        if (onShowMap && found.length > 1) addOption({ kind: 'map', title: 'Ver todos en el mapa' });
      }
      const mine = remote.query === q;
      if (mine && remote.state === 'loading') rows.push({ note: found.length ? 'Buscando más…' : 'Buscando lugares y direcciones…', busy: true });
      else if (mine && remote.state === 'error' && !found.length) rows.push({ note: 'No pudimos buscar en internet. Revisa tu conexión o elige un lugar de la lista.' });
      else if (!found.length && !addrList.length) {
        rows.push({ note: q.length < MIN_CHARS ? 'Escribe al menos 3 letras.' : 'Sin resultados. Prueba con otro nombre, una dirección (Calle 45 # 27-10) o toca el punto en el mapa.' });
      }
      if (q.length >= MIN_CHARS) rows.push({ note: 'Búsqueda © OpenStreetMap · Photon', small: true });
    }

    const frag = document.createDocumentFragment();
    for (const r of rows) {
      if (r.option != null) frag.appendChild(optionEl(options[r.option], r.option, q));
      else if (r.cats) frag.appendChild(h('li', { role: 'presentation', class: 'opt-cats' }, r.cats.map((i) => catEl(options[i], i))));
      else if (r.head) {
        frag.appendChild(h('li', { role: 'presentation', class: 'sug-head' }, r.head,
          r.action ? h('button', { type: 'button', class: 'sug-act', tabindex: '-1', onmousedown: (e) => e.preventDefault(), onclick: r.action.run }, r.action.text) : null));
      }
      else frag.appendChild(h('li', { role: 'presentation', class: 'opt-note' + (r.small ? ' opt-note--small' : '') + (r.busy ? ' is-busy' : '') }, r.note));
    }
    list.replaceChildren(frag);
    active = -1;
    input.removeAttribute('aria-activedescendant');
  }

  function open() {
    render();
    setOpen(true);
  }

  function setActive(i, scroll = true) {
    const prev = list.querySelector('[aria-selected="true"]');
    if (prev) prev.setAttribute('aria-selected', 'false');
    active = i;
    if (i < 0) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const el = document.getElementById(`${list.id}-opt-${i}`);
    if (!el) return;
    el.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', el.id);
    if (scroll) el.scrollIntoView({ block: 'nearest' });
  }

  function choose(i) {
    const item = options[i];
    if (!item) return;
    if (item.kind === 'more') {
      const at = i;
      expanded = true;
      render();
      setActive(at);
      return;
    }
    if (item.kind === 'cat') {
      input.value = item.query;
      input.dispatchEvent(new Event('input'));
      return;
    }
    setOpen(false);
    if (item.kind === 'map') {
      onShowMap(results(effectiveQuery()));
      input.blur();
      return;
    }
    if (item.kind === 'locate') {
      onLocate && onLocate();
      return;
    }
    committed = item.label;
    input.value = item.label;
    onValue && onValue(input.value);
    if (browse) addRecent({ label: item.label, sub: item.sub, lat: item.lat, lng: item.lng });
    onSelect({ lat: item.lat, lng: item.lng, label: item.label });
  }

  function scheduleAddress() {
    const q = effectiveQuery();
    const parsed = looksLikeAddress(q) ? parseAddress(q) : null;
    if (!parsed || !parsed.cross) {
      addr = { query: q, list: [] };
      return;
    }
    if (streetsData) {
      addr = { query: q, list: lookupAddress(streetsData, parsed) };
      return;
    }
    addr = { query: q, list: [] };
    loadStreets().then((d) => {
      streetsData = d;
      if (effectiveQuery() !== q) return;
      addr = { query: q, list: lookupAddress(d, parsed) };
      if (isOpen) {
        render();
        if (addr.list.length) announce && announce('Dirección encontrada. Usa las flechas para elegir.');
      }
    }).catch(() => {});
  }

  function scheduleRemote() {
    clearTimeout(timer);
    if (ctrl) ctrl.abort();
    const q = effectiveQuery();
    scheduleAddress();
    if (q.length < MIN_CHARS) {
      remote = { state: 'idle', results: [], query: q };
      return;
    }
    const cached = getCachedSearch(q);
    if (cached) {
      remote = { state: 'done', results: cached, query: q };
      return;
    }
    remote = { state: 'loading', results: [], query: q };
    timer = setTimeout(() => run(q), DEBOUNCE_MS);
  }

  function needPlaces() {
    if (!places) loadPlaces().then((p) => { places = p; if (isOpen) render(); }).catch(() => {});
  }

  function currentBias() {
    try {
      return getBias ? getBias() : null;
    } catch (e) {
      return null;
    }
  }

  async function run(q) {
    ctrl = new AbortController();
    const mine = ctrl;
    try {
      const answer = await searchPlaces(q, mine.signal, currentBias());
      if (mine.signal.aborted || effectiveQuery() !== q) return;
      remote = { state: 'done', results: answer, query: q };
      if (isOpen) {
        const kept = options[active];
        render();
        if (kept) setActive(options.findIndex((o) => o.kind === kept.kind && o.title === kept.title && o.lat === kept.lat), false);
        const n = options.filter((o) => o.kind === 'osm' || o.kind === 'popular' || o.kind === 'address').length;
        announce && announce(n ? `${n} resultados encontrados. Usa las flechas para elegir.` : 'Sin resultados de búsqueda.');
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (effectiveQuery() !== q) return;
      remote = { state: 'error', results: [], query: q };
      if (isOpen) render();
    }
  }

  input.addEventListener('input', () => {
    onValue && onValue(input.value);
    if (input.value === '') {
      committed = '';
      onClear && onClear();
    }
    expanded = false;
    needPlaces();
    onQuery && onQuery();
    scheduleRemote();
    open();
  });

  input.addEventListener('focus', () => {
    needPlaces();
    if (input.value && input.value === committed) setTimeout(() => input.select(), 0);
    scheduleRemote();
    open();
  });

  input.addEventListener('blur', () => {
    setOpen(false);
  });

  input.addEventListener('keydown', (e) => {
    const n = options.length;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (!isOpen) open();
        if (n) setActive(active < n - 1 ? active + 1 : 0);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (!isOpen) open();
        if (n) setActive(active > 0 ? active - 1 : n - 1);
        break;
      case 'Home':
        if (isOpen && active >= 0) { e.preventDefault(); setActive(0); }
        break;
      case 'End':
        if (isOpen && active >= 0) { e.preventDefault(); setActive(n - 1); }
        break;
      case 'Enter':
        e.preventDefault();
        if (isOpen && n) {
          if (active >= 0) choose(active);
          else if (effectiveQuery()) choose(options.findIndex((o) => o.lat != null));
        }
        break;
      case 'Escape':
        if (isOpen) {
          e.preventDefault();
          setOpen(false);
        }
        break;
      case 'Tab':
        setOpen(false);
        break;
      default:
    }
  });

  return {
    setValue(text) {
      committed = text || '';
      input.value = committed;
      onValue && onValue(input.value);
    },
    close: () => setOpen(false),
    focus: () => input.focus(),
  };
}
