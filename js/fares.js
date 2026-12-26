// Trip cost and service hours. Pure ES module, no DOM. Data: data/fares.json (update it every January).

/** Fare of one bus: { value, sure }. sure = the route is in the AMB fare table. null without fare data. */
export function busFare(fares, route) {
  if (!fares || !route) return null;
  const id = String(route.id);
  if (fares.longRoutes.includes(id)) return { value: fares.long, sure: true };
  if (fares.shortRoutes.includes(id)) return { value: fares.short, sure: true };
  return { value: fares.longSitme.includes(id) ? fares.long : fares.short, sure: false };
}

/**
 * Cost of a trip: every bus charges its own fare.
 * -> { total, items: [{ routeId, value, sure }], sure, sitmeTransfer } | null
 * sitmeTransfer: two SITME buses in a row, where the second fare may not be charged (not confirmed).
 */
export function tripCost(fares, option, routeOf) {
  const items = [];
  let sitmeTransfer = false;
  let prev = null;
  for (const leg of option.legs) {
    if (leg.type !== 'bus') continue;
    const r = routeOf(leg.routeId);
    const f = busFare(fares, r);
    if (!f) return null;
    items.push({ routeId: leg.routeId, ...f });
    if (prev && prev.system === 'SITME' && r.system === 'SITME') sitmeTransfer = true;
    prev = r;
  }
  return { total: items.reduce((s, i) => s + i.value, 0), items, sure: items.every((i) => i.sure), sitmeTransfer };
}

/** 3000 -> "$3.000" */
export function fmtCop(n) {
  const s = String(Math.round(n));
  const groups = [];
  for (let end = s.length; end > 0; end -= 3) groups.unshift(s.slice(Math.max(0, end - 3), end));
  return '$' + groups.join('.');
}

/** "5:00 AM" -> minutes since midnight, or null. */
export function clockMin(s) {
  const m = /^(\d{1,2}):(\d{2})\s*([AP])M$/i.exec(String(s || '').trim());
  return m ? ((+m[1] % 12) + (m[3].toUpperCase() === 'P' ? 12 : 0)) * 60 + +m[2] : null;
}

/**
 * Is the route running when you reach its stop? 'ok' | 'early' | 'late'. Unknown schedule = 'ok'.
 * The last bus leaves its terminal at lastDeparture and still has to reach you: it counts for 30 min more.
 */
export function serviceAt(route, when) {
  const a = clockMin(route && route.firstDeparture);
  const b = clockMin(route && route.lastDeparture);
  if (a == null || b == null || b <= a) return 'ok';
  const t = when.getHours() * 60 + when.getMinutes();
  if (t < a) return 'early';
  return t > b + 30 ? 'late' : 'ok';
}

/** First bus of the trip that is probably not running when you would board it: { routeId, state } | null */
export function offHours(option, routeOf, start) {
  let min = 0;
  for (const leg of option.legs) {
    if (leg.type === 'bus') {
      const state = serviceAt(routeOf(leg.routeId), new Date(start.getTime() + min * 60000));
      if (state !== 'ok') return { routeId: leg.routeId, state };
      min += leg.waitMinutes;
    }
    min += leg.minutes;
  }
  return null;
}
