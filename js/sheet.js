// Bottom sheet with three snap states (peek / half / full) for narrow screens.
// On desktop (>= 900 px) it is a static panel and none of this applies.
const PEEK = 118;

export function createSheet({ sheet, handle, onChange }) {
  const desktopMq = window.matchMedia('(min-width: 900px)');
  let snap = 'peek';
  let drag = null;

  const isDesktop = () => desktopMq.matches;
  const fullH = () => sheet.offsetHeight;
  const visFor = (s) => {
    if (s === 'peek') return PEEK;
    if (s === 'half') return Math.max(PEEK + 40, Math.min(Math.round(window.innerHeight * 0.5), fullH() - 40));
    return fullH();
  };

  function apply(vis) {
    if (isDesktop()) {
      sheet.style.transform = '';
      document.documentElement.style.setProperty('--sheet-visible', '0px');
      document.documentElement.style.setProperty('--sheet-hidden', '0px');
      return;
    }
    sheet.style.transform = `translateY(${Math.max(0, fullH() - vis)}px)`;
    document.documentElement.style.setProperty('--sheet-visible', `${Math.round(vis)}px`);
    // part of the sheet below the screen edge: sticky footers inside it use this to stay in view
    document.documentElement.style.setProperty('--sheet-hidden', `${Math.round(Math.max(0, fullH() - vis))}px`);
  }

  // while the sheet slides, taps would land on whatever is passing under the finger
  let movingTimer = null;
  function markMoving() {
    if (isDesktop()) return;
    sheet.classList.add('is-moving');
    clearTimeout(movingTimer);
    movingTimer = setTimeout(() => sheet.classList.remove('is-moving'), 380);
  }

  function setSnap(name, { silent = false } = {}) {
    if (name !== snap) markMoving();
    snap = name;
    sheet.dataset.snap = name;
    handle.setAttribute('aria-expanded', String(name !== 'peek'));
    apply(visFor(name));
    if (!silent && onChange) onChange(name);
  }

  const order = ['peek', 'half', 'full'];
  const toggle = () => setSnap(snap === 'peek' ? 'half' : 'peek');

  handle.addEventListener('pointerdown', (e) => {
    if (isDesktop() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    drag = { id: e.pointerId, y0: e.clientY, v0: visFor(snap), last: e.clientY, t: performance.now(), vel: 0, moved: false, vis: visFor(snap) };
    handle.setPointerCapture(e.pointerId);
    sheet.classList.add('dragging');
  });

  handle.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = drag.y0 - e.clientY;
    if (Math.abs(dy) > 6) drag.moved = true;
    const now = performance.now();
    const dt = now - drag.t;
    if (dt > 0) drag.vel = 0.6 * drag.vel + 0.4 * ((drag.last - e.clientY) / dt);
    drag.last = e.clientY;
    drag.t = now;
    drag.vis = Math.min(fullH(), Math.max(PEEK - 30, drag.v0 + dy));
    if (drag.moved) apply(drag.vis);
  });

  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    sheet.classList.remove('dragging');
    if (!d.moved) {
      toggle();
      return;
    }
    const snaps = order.map((n) => [n, visFor(n)]);
    let target;
    if (d.vel > 0.4) target = (snaps.find((s) => s[1] > d.vis + 4) || snaps[2])[0];
    else if (d.vel < -0.4) target = ([...snaps].reverse().find((s) => s[1] < d.vis - 4) || snaps[0])[0];
    else target = snaps.reduce((a, b) => (Math.abs(b[1] - d.vis) < Math.abs(a[1] - d.vis) ? b : a))[0];
    setSnap(target);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);

  // Keyboard / assistive tech: click with detail === 0 is a synthesized activation.
  handle.addEventListener('click', (e) => {
    if (e.detail === 0 && !isDesktop()) toggle();
  });
  handle.addEventListener('keydown', (e) => {
    if (isDesktop()) return;
    const i = order.indexOf(snap);
    if (e.key === 'ArrowUp' && i < 2) { e.preventDefault(); setSnap(order[i + 1]); }
    if (e.key === 'ArrowDown' && i > 0) { e.preventDefault(); setSnap(order[i - 1]); }
  });

  const refresh = () => setSnap(snap, { silent: true });
  window.addEventListener('resize', refresh);
  desktopMq.addEventListener('change', refresh);

  setSnap('peek', { silent: true });

  return {
    setSnap,
    refresh,
    get snap() { return snap; },
    /** Pixels of the sheet currently (or about to be) visible; 0 on desktop. */
    visible: () => (isDesktop() ? 0 : visFor(snap)),
    isDesktop,
  };
}
