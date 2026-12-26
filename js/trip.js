// What a walk is like, in words, and trips as links. Pure ES module, no DOM.
import { fmtMeters, plural } from './dom.js';

/**
 * Things worth knowing about a walk ({ parts, estimated } from the router), at most one line each:
 * [{ kind: 'info' | 'warn', icon, text }]
 */
export function walkNotes(walk) {
  if (walk.estimated) return [{ kind: 'warn', icon: 'alert', text: 'Distancia estimada en línea recta: ese punto queda lejos de una calle.' }];
  const parts = walk.parts || [];
  const sum = (kinds) => parts.filter((p) => kinds.includes(p.kind)).reduce((m, p) => m + p.meters, 0);
  const notes = [];
  const bridges = parts.filter((p) => p.kind === 'b' && p.meters >= 12).length;
  if (bridges) notes.push({ kind: 'info', icon: 'bridge', text: `Cruza por ${bridges === 1 ? 'el puente peatonal' : `${bridges} puentes peatonales`}.` });
  if (sum('u') >= 5) notes.push({ kind: 'info', icon: 'walk', text: 'Usa el paso peatonal subterráneo.' });
  const steps = sum('s');
  if (steps >= 8) notes.push({ kind: 'info', icon: 'walk', text: `Tiene escaleras (${fmtMeters(steps)}).` });
  const trail = sum('t');
  if (trail >= 40) notes.push({ kind: 'warn', icon: 'alert', text: `${fmtMeters(trail)} por sendero sin pavimentar.` });
  const fast = sum('fF');
  if (fast >= 40) notes.push({ kind: 'warn', icon: 'alert', text: `${fmtMeters(fast)} al borde de una vía rápida: ve con cuidado.` });
  const gates = parts.filter((p) => p.kind === 'g').length;
  if (gates) notes.push({ kind: 'warn', icon: 'alert', text: `Pasa por ${plural(gates, 'una reja', 'rejas')} que puede estar cerrada.`.replace('rejas que puede estar cerrada', 'rejas que pueden estar cerradas') });
  return notes;
}

/** "#viaje=lat,lng,name;lat,lng,name". It goes after the #, so it is never sent to a server. */
export function tripHash(origin, dest) {
  const one = (p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)},${encodeURIComponent(p.label)}`;
  return `#viaje=${one(origin)};${one(dest)}`;
}

export function tripFromHash(hash) {
  const m = /^#viaje=([^;]+);([^;]+)$/.exec(hash || '');
  if (!m) return null;
  const read = (s) => {
    const [lat, lng, ...name] = s.split(',');
    const p = { lat: parseFloat(lat), lng: parseFloat(lng), label: 'Punto en el mapa' };
    try { p.label = decodeURIComponent(name.join(',')).slice(0, 120) || p.label; } catch { /* keep the generic name */ }
    return Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 ? p : null;
  };
  const origin = read(m[1]);
  const dest = read(m[2]);
  return origin && dest ? { origin, dest } : null;
}
