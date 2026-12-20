// A route cut into "minitramos": short pieces between nodes. Each piece knows how many times the bus
// runs it each way: fwd (a -> b) and bwd (b -> a). A street the bus runs both ways is ONE piece with
// fwd = bwd = 1, so a person can delete one direction or the other, draw new pieces and set their direction.
// When the person is done, the pieces are joined back into one line (an Euler circuit), which is what the
// rest of Cupo (router, database, admin panel) stores. Pure module, no DOM.
import { hav, simplify, densify } from './suggest-core.js';

const KY = 110574;
const kxAt = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const copy = (c) => c.map((p) => [p[0], p[1]]);

/** Distance in meters from point p to polyline c (local flat projection; fine for a city). */
export function distToPolyline(p, c) {
  return nearestOnPolyline(p, c).d;
}

/** Nearest point of polyline c to p: { d, p: [lat,lng], k: segment index, t: 0..1 }. */
export function nearestOnPolyline(p, c) {
  const kx = kxAt(p[0]);
  let best = { d: Infinity, p: null, k: -1, t: 0 };
  for (let k = 0; k + 1 < c.length; k++) {
    const ax = (c[k][1] - p[1]) * kx, ay = (c[k][0] - p[0]) * KY;
    const bx = (c[k + 1][1] - p[1]) * kx, by = (c[k + 1][0] - p[0]) * KY;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) best = { d, k, t, p: [r6(c[k][0] + t * (c[k + 1][0] - c[k][0])), r6(c[k][1] + t * (c[k + 1][1] - c[k][1]))] };
  }
  if (c.length === 1) best = { d: hav(p, c[0]), k: 0, t: 0, p: [c[0][0], c[0][1]] };
  return best;
}

function lenM(c) {
  let s = 0;
  for (let k = 1; k < c.length; k++) s += hav(c[k - 1], c[k]);
  return s;
}

/** Mean distance from sampled points of a to polyline b. */
function meanDist(a, b) {
  const n = Math.min(10, a.length);
  let s = 0;
  for (let k = 0; k < n; k++) s += distToPolyline(a[Math.round((k * (a.length - 1)) / Math.max(1, n - 1))], b);
  return s / n;
}

// ---------------------------------------------------------------- building
function newNet() {
  return { nodes: {}, tramos: [], next: 1 };
}

function addNode(net, p) {
  const id = net.next++;
  net.nodes[id] = [r6(p[0]), r6(p[1])];
  return id;
}

function pushTramo(net, a, b, coords, fwd, bwd, of = [], ob = []) {
  const c = simplify(coords, 2).map((q) => [r6(q[0]), r6(q[1])]);
  c[0] = [...net.nodes[a]];
  c[c.length - 1] = [...net.nodes[b]];
  const t = { id: net.next++, a, b, coords: c.length >= 2 ? c : [[...net.nodes[a]], [...net.nodes[b]]], fwd, bwd, of, ob };
  net.tramos.push(t);
  return t;
}

/** A line that is not a loop ("ida y regreso"): the bus runs every piece both ways. */
function pathNet(coords, maxLenM) {
  const net = newNet();
  const c = copy(coords);
  const total = lenM(c);
  const k = Math.max(1, Math.ceil(total / maxLenM));
  const step = total / k;
  let prev = addNode(net, c[0]);
  let piece = [c[0]];
  let acc = 0, order = 0;
  for (let i = 1; i < c.length; i++) {
    let a = c[i - 1];
    const b = c[i];
    let d = hav(a, b);
    while (acc + d >= step - 1e-6 && order < k - 1) {
      const t = (step - acc) / d;
      const cut = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      piece.push(cut);
      const node = addNode(net, cut);
      pushTramo(net, prev, node, piece, 1, 1, [order], [2 * k - 1 - order]);
      order++;
      prev = node;
      piece = [cut];
      a = cut;
      d = hav(a, b);
      acc = 0;
    }
    acc += d;
    piece.push(b);
  }
  const end = addNode(net, c[c.length - 1]);
  pushTramo(net, prev, end, piece, 1, 1, [order], [2 * k - 1 - order]);
  return net;
}

/**
 * Cuts a route into minitramos. loop: the bus comes back to where it started (most routes).
 * Where the line runs the same street both ways (within tolM, opposite headings) the two passes
 * become one piece with fwd = bwd = 1. Pieces are at most about maxLenM long.
 */
export function buildNet(coords, { loop = true, stepM = 10, tolM = 12, maxLenM = 180, corners = null, cornerM = 15 } = {}) {
  if (!coords || coords.length < 2) return newNet();
  if (!loop) return pathNet(coords, maxLenM);
  const c = copy(coords);
  if (hav(c[0], c[c.length - 1]) > 1) c.push([c[0][0], c[0][1]]);
  const P = densify(c, stepM);
  P.pop();                                  // last == first: the circuit is cyclic
  const n = P.length;
  if (n < 6) return pathNet(coords, maxLenM);

  // flat coordinates, distance along the circuit and heading
  const kx = kxAt(P[0][0]);
  const X = P.map((p) => p[1] * kx), Y = P.map((p) => p[0] * KY);
  const S = new Float64Array(n);
  for (let i = 1; i < n; i++) S[i] = S[i - 1] + Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]);
  const L = S[n - 1] + Math.hypot(X[0] - X[n - 1], Y[0] - Y[n - 1]);
  const nx = (i) => (i + 1) % n, pv = (i) => (i - 1 + n) % n;
  const HX = new Float64Array(n), HY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const dx = X[nx(i)] - X[pv(i)], dy = Y[nx(i)] - Y[pv(i)], l = Math.hypot(dx, dy) || 1;
    HX[i] = dx / l; HY[i] = dy / l;
  }
  const along = (i, j) => { const d = Math.abs(S[i] - S[j]); return Math.min(d, L - d); };
  const idxGap = (a, b) => { let d = (b - a) % n; if (d > n / 2) d -= n; if (d < -n / 2) d += n; return d; };

  // the same street run the other way: partner[i] = that point, or -1
  const cell = tolM;
  const grid = new Map();
  for (let i = 0; i < n; i++) {
    const key = `${Math.floor(X[i] / cell)},${Math.floor(Y[i] / cell)}`;
    (grid.get(key) || grid.set(key, []).get(key)).push(i);
  }
  const partner = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const cx = Math.floor(X[i] / cell), cy = Math.floor(Y[i] / cell);
    let best = -1, bd = tolM;
    for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
      for (const j of grid.get(`${gx},${gy}`) || []) {
        const d = Math.hypot(X[i] - X[j], Y[i] - Y[j]);
        if (d >= bd || HX[i] * HX[j] + HY[i] * HY[j] > -0.5 || along(i, j) < 2 * tolM) continue;
        bd = d; best = j;
      }
    }
    partner[i] = best;
  }
  // a run of shared points must move backwards along the other pass; short runs are crossings, not shared streets
  const cont = (i) => partner[i] >= 0 && partner[pv(i)] >= 0 && idxGap(partner[pv(i)], partner[i]) <= 1 && idxGap(partner[pv(i)], partner[i]) >= -4;
  const minRun = 3;
  {
    let start = -1;
    for (let i = 0; i < n; i++) if (partner[i] >= 0 && !cont(i)) { start = i; break; }
    if (start >= 0) {
      let i = start;
      for (let seen = 0; seen < n;) {
        if (partner[i] < 0) { i = nx(i); seen++; continue; }
        const run = [i];
        let j = nx(i);
        seen++;
        while (seen < n && cont(j)) { run.push(j); j = nx(j); seen++; }
        if (run.length < minRun) for (const k of run) partner[k] = -1;
        i = j;
      }
    }
  }

  // breakpoints: where sharing starts or stops, then every ~maxLenM
  const brk = new Uint8Array(n);
  const shared = (i) => partner[i] >= 0;
  for (let i = 0; i < n; i++) {
    if (shared(i) !== shared(pv(i)) || (shared(i) && !cont(i))) brk[i] = 1;
  }
  // with corners, pieces are blocks: the length cut is only a backstop for long stretches with no corner
  const longest = corners && corners.length ? Math.max(maxLenM, 400) : maxLenM;
  if (!brk.some((v) => v)) brk[0] = 1;
  const firstBrk = brk.indexOf(1);
  const segs = [];
  for (let k = 0, i = firstBrk; k < n;) {
    let j = nx(i), len = 1;
    while (!brk[j]) { j = nx(j); len++; }
    segs.push([i, len]);
    k += len;
    i = j;
  }
  for (const [i, len] of segs) {
    const isShared = shared(i);
    if (isShared && partner[i] < i) continue;                 // the other pass of this street does the cutting
    const end = (i + len) % n;
    const segLen = (S[end] - S[i] + L) % L || L;
    const parts = Math.ceil(segLen / longest);
    for (let m = 1; m < parts; m++) {
      // walk forward along this stretch to the m-th cut
      let q = i, acc = 0;
      for (let s = 0; s < len && acc < (segLen * m) / parts; s++) { acc += Math.hypot(X[nx(q)] - X[q], Y[nx(q)] - Y[q]); q = nx(q); }
      const k = q;
      brk[k] = 1;
      if (isShared && partner[k] >= 0) brk[partner[k]] = 1;
    }
  }

  // street corners ([lat, lng, label]): the line is also cut where it passes a corner, so a piece is a block
  const cornerAt = new Map();
  if (corners && corners.length) {
    const minLat = Math.min(...P.map((p) => p[0])) - 0.001, maxLat = Math.max(...P.map((p) => p[0])) + 0.001;
    const minLng = Math.min(...P.map((p) => p[1])) - 0.001, maxLng = Math.max(...P.map((p) => p[1])) + 0.001;
    const reach = Math.ceil(cornerM / cell);
    for (const cn of corners) {
      if (cn[0] < minLat || cn[0] > maxLat || cn[1] < minLng || cn[1] > maxLng) continue;
      const x = cn[1] * kx, y = cn[0] * KY;
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      const near = [];
      for (let gx = cx - reach; gx <= cx + reach; gx++) for (let gy = cy - reach; gy <= cy + reach; gy++) {
        for (const i of grid.get(`${gx},${gy}`) || []) {
          const d = Math.hypot(X[i] - x, Y[i] - y);
          if (d <= cornerM) near.push([i, d]);
        }
      }
      // each pass of the line by this corner: its nearest point
      near.sort((u, v) => u[0] - v[0]);
      const passes = [];
      for (const [i, d] of near) {
        const last = passes[passes.length - 1];
        if (last && Math.abs(idxGap(last.end, i)) <= 2) { last.end = i; if (d < last.d) { last.i = i; last.d = d; } }
        else passes.push({ i, d, end: i });
      }
      for (const ps of passes) {
        brk[ps.i] = 1;
        if (!cornerAt.has(ps.i)) cornerAt.set(ps.i, cn[2]);
        if (shared(ps.i)) { brk[partner[ps.i]] = 1; continue; }   // the other pass of the street is cut at the same corner
        // a divided avenue: the other carriageway, a little farther away, is cut there too
        const i = ps.i, gx0 = Math.floor(X[i] / cell), gy0 = Math.floor(Y[i] / cell);
        let best = -1, bd = 2.5 * tolM;
        for (let gx = gx0 - 3; gx <= gx0 + 3; gx++) for (let gy = gy0 - 3; gy <= gy0 + 3; gy++) {
          for (const j of grid.get(`${gx},${gy}`) || []) {
            const d = Math.hypot(X[i] - X[j], Y[i] - Y[j]);
            if (d >= bd || HX[i] * HX[j] + HY[i] * HY[j] > -0.5 || along(i, j) < 2 * tolM) continue;
            bd = d; best = j;
          }
        }
        if (best >= 0) brk[best] = 1;
      }
    }
  }
  // nodes: a breakpoint and the matching breakpoint on the other pass are the same place
  const bs = [];
  for (let i = 0; i < n; i++) if (brk[i]) bs.push(i);
  const parent = new Map(bs.map((b) => [b, b]));
  const find = (b) => { while (parent.get(b) !== b) { parent.set(b, parent.get(parent.get(b))); b = parent.get(b); } return b; };
  const join = 2.5 * tolM;
  for (const b of bs) {
    const cx = Math.floor(X[b] / cell), cy = Math.floor(Y[b] / cell);
    for (let gx = cx - 3; gx <= cx + 3; gx++) for (let gy = cy - 3; gy <= cy + 3; gy++) {
      for (const c2 of grid.get(`${gx},${gy}`) || []) {
        if (!brk[c2] || c2 === b) continue;
        if (Math.hypot(X[b] - X[c2], Y[b] - Y[c2]) > join || along(b, c2) < 2 * tolM) continue;
        parent.set(find(b), find(c2));
      }
    }
  }
  // two breakpoints a few meters apart along the line (a U-turn at a dead end): one node, no tiny piece
  for (let k = 0; k < bs.length; k++) {
    const b = bs[k], c2 = bs[(k + 1) % bs.length];
    if (b !== c2 && along(b, c2) < 2 * tolM) parent.set(find(b), find(c2));
  }
  const net = newNet();
  const nodeOf = new Map();
  const groups = new Map();
  for (const b of bs) { const r = find(b); (groups.get(r) || groups.set(r, []).get(r)).push(b); }
  net.labels = {};
  for (const g of groups.values()) {
    const lat = g.reduce((s, b) => s + P[b][0], 0) / g.length, lng = g.reduce((s, b) => s + P[b][1], 0) / g.length;
    const id = addNode(net, [lat, lng]);
    for (const b of g) { nodeOf.set(b, id); if (cornerAt.has(b) && !net.labels[id]) net.labels[id] = cornerAt.get(b); }
  }

  // arcs between consecutive breakpoints, merged into tramos (the two passes of a street = one tramo)
  for (let k = 0; k < bs.length; k++) {
    const i = bs[k], j = bs[(k + 1) % bs.length];
    const geo = [P[i]];
    let q = i;
    do { q = nx(q); geo.push(P[q]); } while (q !== j);
    const u = nodeOf.get(i), v = nodeOf.get(j);
    if (u === v && lenM(geo) < 4 * tolM) continue;        // a tiny loop made by joining nearby breakpoints
    const same = net.tramos.find((t) => ((t.a === u && t.b === v) || (t.a === v && t.b === u))
      && meanDist(geo, t.coords) < 2 * tolM);
    if (same && same.a === u && same.b === v && same.a !== same.b) { same.fwd++; same.of.push(k); }
    else if (same && same.a !== same.b) { same.bwd++; same.ob.push(k); }
    else pushTramo(net, u, v, geo, 1, 0, [k], []);
  }
  return net;
}

// ---------------------------------------------------------------- checking and joining
/**
 * Can the pieces be joined into one bus line? Every node must have as many ways in as out, and all
 * pieces must be connected. problems: nodes where the line arrives but cannot leave (extra > 0) or the reverse.
 */
export function checkNet(net) {
  const io = {};
  const parent = {};
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  let arcs = 0;
  for (const t of net.tramos) {
    if (!(t.fwd + t.bwd)) continue;
    arcs += t.fwd + t.bwd;
    for (const id of [t.a, t.b]) { io[id] = io[id] || { in: 0, out: 0 }; if (parent[id] == null) parent[id] = id; }
    io[t.a].out += t.fwd; io[t.b].in += t.fwd;
    io[t.b].out += t.bwd; io[t.a].in += t.bwd;
    parent[find(t.a)] = find(t.b);
  }
  const problems = Object.entries(io).filter(([, v]) => v.in !== v.out)
    .map(([id, v]) => ({ node: Number(id), pos: net.nodes[id], extra: v.in - v.out }));
  const comps = new Map();
  for (const id of Object.keys(parent)) { const r = find(id); (comps.get(r) || comps.set(r, []).get(r)).push(id); }
  const parts = comps.size;
  // the line split in parts: where each smaller part comes closest to the biggest one (what to join)
  const gaps = [];
  if (parts > 1) {
    const list = [...comps.values()].sort((x, y) => y.length - x.length);
    const main = list[0];
    for (const other of list.slice(1)) {
      let best = null;
      for (const u of other) for (const v of main) {
        const d = hav(net.nodes[u], net.nodes[v]);
        if (!best || d < best.d) best = { d, a: net.nodes[u], b: net.nodes[v] };
      }
      gaps.push(best);
    }
  }
  return { ok: arcs > 0 && !problems.length && parts === 1, problems, parts, gaps, empty: arcs === 0 };
}

/**
 * Joins the pieces into one line. Returns { coords, loop } or null when checkNet fails.
 * start: a point; the line starts at the node nearest to it (the route's own start).
 * A line that is a single street run both ways comes back as a one-way path with loop = false.
 */
export function netToRoute(net, start) {
  if (!checkNet(net).ok) return null;
  const live = net.tramos.filter((t) => t.fwd + t.bwd > 0);
  const nearest = (ids) => {
    let best = ids[0], bd = Infinity;
    for (const id of ids) { const d = start ? hav(start, net.nodes[id]) : 0; if (d < bd) { bd = d; best = id; } }
    return best;
  };

  // "ida y regreso": every piece once each way, forming a simple path
  const deg = {};
  for (const t of live) { deg[t.a] = (deg[t.a] || 0) + 1; deg[t.b] = (deg[t.b] || 0) + 1; }
  const ends = Object.keys(deg).filter((id) => deg[id] === 1).map(Number);
  if (live.every((t) => t.fwd === 1 && t.bwd === 1 && t.a !== t.b) && ends.length === 2 && Object.values(deg).every((d) => d <= 2)) {
    let at = nearest(ends);
    const used = new Set();
    const out = [[...net.nodes[at]]];
    for (;;) {
      const t = live.find((x) => !used.has(x.id) && (x.a === at || x.b === at));
      if (!t) break;
      used.add(t.id);
      const c = t.a === at ? t.coords : [...t.coords].reverse();
      out.push(...c.slice(1));
      at = t.a === at ? t.b : t.a;
    }
    return { coords: out, loop: false };
  }

  // Euler circuit (Hierholzer). At each node prefer the piece that came next in the original route.
  const arcs = [];
  for (const t of live) {
    for (let k = 0; k < t.fwd; k++) arcs.push({ from: t.a, to: t.b, c: t.coords, ord: t.of[k] ?? 1e9 + t.id });
    for (let k = 0; k < t.bwd; k++) arcs.push({ from: t.b, to: t.a, c: [...t.coords].reverse(), ord: t.ob[k] ?? 1e9 + t.id });
  }
  const out = {};
  for (const a of arcs) (out[a.from] = out[a.from] || []).push(a);
  for (const list of Object.values(out)) list.sort((x, y) => x.ord - y.ord);
  const used = new Set();
  const first = nearest(Object.keys(out).map(Number));
  const stack = [{ node: first, arc: null }];
  const path = [];
  while (stack.length) {
    const top = stack[stack.length - 1];
    const list = out[top.node] || [];
    const last = top.arc ? top.arc.ord : -Infinity;
    let pick = list.find((a) => !used.has(a) && a.ord > last);
    if (!pick) pick = list.find((a) => !used.has(a));
    if (pick) { used.add(pick); stack.push({ node: pick.to, arc: pick }); }
    else { stack.pop(); if (top.arc) path.push(top.arc); }
  }
  path.reverse();
  const coords = [[...net.nodes[first]]];
  for (const a of path) coords.push(...a.c.slice(1).map((q) => [q[0], q[1]]));
  return { coords, loop: true, order: path.map((a) => a.ord) };
}

// ---------------------------------------------------------------- editing
export const cloneNet = (net) => ({ nodes: { ...net.nodes }, next: net.next, labels: { ...(net.labels || {}) },
  tramos: net.tramos.map((t) => ({ ...t, coords: t.coords, of: [...t.of], ob: [...t.ob] })) });

/** Short text that changes whenever the pieces change (to tell an edited net from the original). */
export const netSignature = (net) => net.tramos.filter((t) => t.fwd + t.bwd > 0)
  .map((t) => `${t.id}:${t.a}>${t.b}:${t.fwd}/${t.bwd}`).sort().join('|');

/**
 * Sets how many times the bus runs a piece each way (0 or 1 for a person editing). Both 0 removes it.
 * Keeps the original order of the passes that stay, so the joined line follows the route as before.
 */
export function setDirection(net, id, fwd, bwd) {
  const t = net.tramos.find((x) => x.id === id);
  if (!t) return net;
  while (t.of.length > fwd) t.of.pop();
  while (t.ob.length > bwd) t.ob.pop();
  while (t.of.length < fwd) t.of.push(1e9 + t.id);
  while (t.ob.length < bwd) t.ob.push(1e9 + t.id + 0.5);
  t.fwd = fwd; t.bwd = bwd;
  if (!fwd && !bwd) removeTramo(net, id);
  return net;
}

export function removeTramo(net, id) {
  net.tramos = net.tramos.filter((x) => x.id !== id);
  const used = new Set();
  for (const t of net.tramos) { used.add(t.a); used.add(t.b); }
  for (const k of Object.keys(net.nodes)) if (!used.has(Number(k))) delete net.nodes[k];
  return net;
}

/** Nearest piece to p within tolM: { t, d, at } or null. */
export function tramoAt(net, p, tolM) {
  let best = null;
  for (const t of net.tramos) {
    const nr = nearestOnPolyline(p, t.coords);
    if (nr.d <= tolM && (!best || nr.d < best.d)) best = { t, d: nr.d, at: nr };
  }
  return best;
}

/** Nearest node to p within tolM, or null. */
export function nodeAt(net, p, tolM) {
  let best = null, bd = tolM;
  for (const [id, q] of Object.entries(net.nodes)) { const d = hav(p, q); if (d <= bd) { bd = d; best = Number(id); } }
  return best;
}

/**
 * The node a new piece should start or end at for point p: an existing node within tolM, else a new
 * node cutting the nearest piece in two (within tolM), else a new free node at p. Returns the node id.
 */
export function attachPoint(net, p, tolM) {
  const nd = nodeAt(net, p, tolM);
  if (nd != null) return nd;
  const hit = tramoAt(net, p, tolM);
  if (hit) return splitTramo(net, hit.t.id, hit.at);
  return addNode(net, p);
}

/** Cuts a piece in two at a point on it (nr from nearestOnPolyline). Returns the new node id. */
export function splitTramo(net, id, nr) {
  const t = net.tramos.find((x) => x.id === id);
  if (!t) return null;
  const node = addNode(net, nr.p);
  const left = [...t.coords.slice(0, nr.k + 1), nr.p];
  const right = [nr.p, ...t.coords.slice(nr.k + 1)];
  const i = net.tramos.indexOf(t);
  net.tramos.splice(i, 1);
  // both halves keep the passes and their order (the second half comes a hair later on the way out)
  const a = pushTramo(net, t.a, node, left, t.fwd, t.bwd, [...t.of], t.ob.map((o) => o + 0.5));
  const b = pushTramo(net, node, t.b, right, t.fwd, t.bwd, t.of.map((o) => o + 0.5), [...t.ob]);
  // keep list order stable-ish: move the halves where the original was
  net.tramos.splice(net.tramos.indexOf(a), 1);
  net.tramos.splice(net.tramos.indexOf(b), 1);
  net.tramos.splice(i, 0, a, b);
  return node;
}

/** Adds a piece drawn from node a to node b along coords (one way, a -> b, unless bwd). Returns it. */
export function addTramo(net, a, b, coords, fwd = 1, bwd = 0) {
  return pushTramo(net, a, b, coords, fwd, bwd, fwd ? [1e9 + net.next] : [], bwd ? [1e9 + net.next + 0.5] : []);
}

export { lenM as lengthOf };
