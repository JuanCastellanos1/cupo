// Small DOM helpers: element builder, inline icons, formatting, color contrast.
const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, sv);
          else el.style[sk] = sv;
        }
      } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

const ICONS = {
  locate: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7.4"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  swap: '<path d="M8 19V5M8 19l-3.5-3.5M8 19l3.5-3.5M16 5v14M16 5l-3.5 3.5M16 5l3.5 3.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  walk: '<circle cx="13.5" cy="4.6" r="1.8"/><path d="M9.5 21.5l2.3-6.2 2.6 2.4v3.8M11.8 15.3l-1-5.2 3.3.3 2.2 3.2M10.8 10.1L8 12.6"/>',
  bus: '<rect x="4" y="3.5" width="16" height="14" rx="3.2"/><path d="M4 11h16M7.5 20.5v-3M16.5 20.5v-3"/><circle cx="8.2" cy="14.3" r=".7" fill="currentColor"/><circle cx="15.8" cy="14.3" r=".7" fill="currentColor"/>',
  chevron: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  arrow: '<path d="M4.5 12h15M13.5 6l6 6-6 6"/>',
  pin: '<path d="M12 21.5s-6.5-5.8-6.5-11a6.5 6.5 0 0 1 13 0c0 5.2-6.5 11-6.5 11z"/><circle cx="12" cy="10.4" r="2.2"/>',
  star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z"/>',
  back: '<path d="M15 5.5L8.5 12l6.5 6.5"/>',
  alert: '<path d="M12 3.6l9.3 16.2H2.7z"/><path d="M12 10v4.6M12 17.4v.1"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.6M12 7.8v.1"/>',
  flag: '<path d="M6 21V4M6 5h11l-2.2 3.6L17 12H6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.4 2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  map: '<path d="M9 4.5L3.5 7v12.5L9 17l6 2.5 5.5-2.5V4.5L15 7zM9 4.5V17M15 7v12.5"/>',
  share: '<circle cx="6" cy="12" r="2.6"/><circle cx="17.5" cy="5.5" r="2.6"/><circle cx="17.5" cy="18.5" r="2.6"/><path d="M8.3 10.7l6.9-3.9M8.3 13.3l6.9 3.9"/>',
  bridge: '<path d="M2.5 16.5h19M5 16.5V20M19 16.5V20M3.5 12.5c5.5-7 11.5-7 17 0M8 9.4v7M12 7.5v9M16 9.4v7"/>',
  coin: '<circle cx="12" cy="12" r="9"/><path d="M14.8 9.2c-.5-1-1.5-1.5-2.8-1.5-1.6 0-2.8.8-2.8 2.1 0 3 5.8 1.4 5.8 4.4 0 1.3-1.3 2.1-3 2.1-1.4 0-2.5-.6-3-1.6M12 6v12"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  // route-suggestion editor
  undo: '<path d="M9 14L4.5 9.5 9 5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  redo: '<path d="M15 14l4.5-4.5L15 5"/><path d="M19.5 9.5H10a5.5 5.5 0 0 0 0 11h3"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  trash: '<path d="M4.5 6.5h15M9.5 6.5V4h5v2.5M6.5 6.5l1 14h9l1-14M10 10.5v6M14 10.5v6"/>',
  reroute: '<circle cx="5.5" cy="18.5" r="2"/><circle cx="18.5" cy="5.5" r="2"/><path d="M7.5 18.5h6a3.5 3.5 0 0 0 0-7h-3a3.5 3.5 0 0 1 0-7h6"/>',
  cutl: '<path d="M20 12H9M12.5 7.5L8 12l4.5 4.5M4 5v14"/>',
  cutr: '<path d="M4 12h11M11.5 7.5L16 12l-4.5 4.5M20 5v14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  // place categories (autocomplete rows)
  food: '<path d="M7 3v8M4.8 3v5.2a2.2 2.2 0 0 0 4.4 0V3M7 11v10M17.5 21V3C15.3 4.2 14.5 7 14.5 10c0 1.5 1 2.5 3 2.5"/>',
  shop: '<path d="M5 8h14l-1 12.5H6z"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8"/>',
  health: '<rect x="4" y="4" width="16" height="16" rx="4.5"/><path d="M12 8v8M8 12h8"/>',
  edu: '<path d="M2.5 9.5L12 5l9.5 4.5L12 14z"/><path d="M6.5 11.8v4.4c0 1.2 2.5 2.4 5.5 2.4s5.5-1.2 5.5-2.4v-4.4"/>',
  park: '<path d="M12 21v-6.5M12 14.5c-4 0-6-2.5-6-5.5 0-3.4 2.5-5.5 6-5.5s6 2.1 6 5.5c0 3-2 5.5-6 5.5z"/>',
  home: '<path d="M3.5 11.5L12 4l8.5 7.5M6 10v10h12V10M10 20v-5h4v5"/>',
  street: '<path d="M8.5 3L5 21M15.5 3L19 21M12 4v3M12 10.5v3M12 17v3"/>',
  bank: '<path d="M3 9.5L12 4l9 5.5M5.5 11v7M10 11v7M14 11v7M18.5 11v7M3 20.5h18"/>',
  church: '<path d="M12 2.5v4M10 4.5h4M12 6.5L6.5 10v10.5h11V10zM10 20.5v-4.5h4v4.5"/>',
  hotel: '<path d="M3 18.5V6M3 14.5h18v4M21 14.5V12a3 3 0 0 0-3-3h-7v5.5"/><circle cx="7" cy="11.2" r="1.7"/>',
  office: '<rect x="5" y="3.5" width="14" height="17" rx="1.5"/><path d="M9 8h1M14 8h1M9 12h1M14 12h1M10 20.5v-4h4v4.5"/>',
  addr: '<path d="M4 9.5h16M4 14.5h16M9.8 4L8.2 20M15.8 4l-1.6 16"/>',
};

export function icon(name, { size = 20, cls = '' } = {}) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', size);
  s.setAttribute('height', size);
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  if (cls) s.setAttribute('class', cls);
  s.innerHTML = ICONS[name] || '';
  return s;
}

export function safeColor(c, fallback = '#0F6B55') {
  return typeof c === 'string' && /^#[0-9a-f]{3,8}$/i.test(c) ? c : fallback;
}

function luminance(hex) {
  let c = hex.replace('#', '');
  if (c.length === 3) c = c.split('').map((x) => x + x).join('');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Readable text color (white or ink) on a given background color. */
export function textOn(hex) {
  const l = luminance(safeColor(hex));
  const white = 1.05 / (l + 0.05);
  const ink = (l + 0.05) / (0.0152 + 0.05);
  return white >= ink ? '#FFFFFF' : '#14211D';
}

export function fmtMin(n) {
  return Math.max(1, Math.round(Number(n) || 0));
}

export function fmtMeters(m) {
  m = Number(m) || 0;
  if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

export function plural(n, one, many) {
  return n === 1 ? one : many;
}
