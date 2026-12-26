// Cupo routing engine. Pure ES module (no DOM). Works in browsers and Node >= 18.
// API: buildNetwork(routes, walkData?) -> network ; planTrips(network, origin, dest, opts) -> {options, walkOnly, maxWalkM}
// With walkData (data/walk.json) every walk is measured and drawn along the real street network;
// without it (or for a point too far from any street) walks fall back to straight line x WALK_FACTOR
// and are flagged `estimated`. If the network says you cannot walk there, there is no walk: never a guess.
import { decodeWalk, snap, tree, treeDist, route as walkRoute } from "./walk.js";

const R_EARTH = 6371008.8;
const STOP_SPACING = 120;       // m between virtual stops
const CELL_M = 250;             // grid cell size
const WALK_FACTOR = 1.25;      // fallback only: straight line -> street distance
const SNAP_STOP_M = 80;         // a virtual stop must be this close to a walkable street
const SNAP_POINT_M = 300;       // origin / destination
const MEDIAN_M = 45;            // widest median between the two carriageways of a fast road
const MAX_WALK_ONLY_M = 10000;
const WALK_KMH = 4.5;
const BUS_KMH = 17;
const WALK_M_PER_MIN = (WALK_KMH * 1000) / 60;
const BUS_M_PER_MIN = (BUS_KMH * 1000) / 60;
const TRANSFER_WALK_M = 300;
const WALK_PENALTY = 1.5;       // search-only weight: prefer less walking among similar options
const MAX_WALK_M = 1200;        // access/egress walk limit (street meters)
const MAX_CAND_PER_ROUTE = 6;
const CAND_SEPARATION = 400;    // m of route between candidate stops of the same route

const rad = Math.PI / 180;

export function haversine(a, b) {
  const p1 = a.lat * rad, p2 = b.lat * rad;
  const dp = p2 - p1, dl = (b.lng - a.lng) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}
const walkM = (a, b) => haversine(a, b) * WALK_FACTOR;

function cellOf(lat, lng, lat0) {
  const k = rad * R_EARTH;
  return [Math.floor((lng * k * Math.cos(lat0 * rad)) / CELL_M), Math.floor((lat * k) / CELL_M)];
}

// ---------------------------------------------------------------- network
function buildRoute(route, idx) {
  const pts = route.coords.map(([lat, lng]) => ({ lat, lng }));
  const ps = [0];
  for (let i = 1; i < pts.length; i++) ps.push(ps[i - 1] + haversine(pts[i - 1], pts[i]));
  const lineLen = ps[ps.length - 1];
  const gap = haversine(pts[pts.length - 1], pts[0]);
  const loop = !!route.loop;
  const total = loop ? lineLen + gap : lineLen;
  // virtual stops
  const n = Math.max(1, Math.round(lineLen / STOP_SPACING));
  const step = lineLen / n;
  const stops = [];
  let seg = 0;
  for (let k = 0; k <= n; k++) {
    const s = k === n ? lineLen : k * step;
    while (seg < pts.length - 2 && ps[seg + 1] < s) seg++;
    const segLen = ps[seg + 1] - ps[seg];
    const t = segLen > 0 ? (s - ps[seg]) / segLen : 0;
    stops.push({
      lat: pts[seg].lat + (pts[seg + 1].lat - pts[seg].lat) * t,
      lng: pts[seg].lng + (pts[seg + 1].lng - pts[seg].lng) * t,
      s,
    });
  }
  return { idx, id: route.id, code: route.code, name: route.name, color: route.color, loop, pts, ps, lineLen, total, stops, data: route };
}

export function buildNetwork(routes, walkData) {
  const rs = routes.map(buildRoute);
  const walk = walkData ? decodeWalk(walkData) : null;
  if (walk) for (const r of rs) snapStops(walk, r);
  let lat0 = 0, cnt = 0;
  for (const r of rs) for (const p of r.pts) { lat0 += p.lat; cnt++; }
  lat0 = cnt ? lat0 / cnt : 7.1;
  const grid = new Map();
  for (const r of rs) {
    r.stops.forEach((st, i) => {
      const [cx, cy] = cellOf(st.lat, st.lng, lat0);
      const key = cx + "," + cy;
      let arr = grid.get(key);
      if (!arr) grid.set(key, (arr = []));
      arr.push(r.idx, i);
    });
  }
  const net = { routes: rs, byId: new Map(rs.map((r) => [r.id, r])), grid, lat0, transfers: null, walk };
  net.transfers = buildTransfers(net);
  return net;
}

/**
 * Puts every virtual stop on the walk network. On a dual carriageway the drawn route can fall on the wrong
 * side of the median, and that would mean waiting across the road: prefer the side the bus really runs on.
 * A stop on a stretch only cars use (tunnel, viaduct) gets no snap: nobody boards there.
 */
function snapStops(walk, r) {
  r.stops.forEach((st, i) => {
    const any = snap(walk, st, SNAP_STOP_M, { trace: true });
    st.ws = snap(walk, st, SNAP_STOP_M);
    if (any && walk.kinds[any.edge] === "x" && any.off < 12 && (!st.ws || st.ws.off > any.off + 6) && walk.elen[any.edge] > 40) { st.ws = null; return; }
    if (!st.ws) return;
    const a = r.stops[Math.max(0, i - 1)], b = r.stops[Math.min(r.stops.length - 1, i + 1)];
    const dx = (b.lng - a.lng) * walk.kx, dy = (b.lat - a.lat) * walk.ky;
    const along = (e, k) => (walk.gLng[k + 1] - walk.gLng[k]) * walk.kx * dx + (walk.gLat[k + 1] - walk.gLat[k]) * walk.ky * dy;
    if (walk.kinds[st.ws.edge] === "f" && along(st.ws.edge, st.ws.segK) < 0) {
      const right = snap(walk, st, MEDIAN_M, { accept: (e, k) => walk.kinds[e] === "f" && along(e, k) > 0 });
      if (right) st.ws = right;
    }
  });
}

function queryGrid(net, pt, radius, cb) {
  const [cx, cy] = cellOf(pt.lat, pt.lng, net.lat0);
  const rc = Math.ceil(radius / CELL_M);
  for (let x = cx - rc; x <= cx + rc; x++)
    for (let y = cy - rc; y <= cy + rc; y++) {
      const arr = net.grid.get(x + "," + y);
      if (!arr) continue;
      for (let k = 0; k < arr.length; k += 2) cb(arr[k], arr[k + 1]);
    }
}

// transfers: Map<A, Map<B, Array<[iA, iB, walkMeters]>>>
function buildTransfers(net) {
  const rs = net.routes;
  const lim = net.walk ? TRANSFER_WALK_M : TRANSFER_WALK_M / WALK_FACTOR;
  const best = new Map(); // key "A|B|bucketA|bucketB" -> [iA,iB,w]
  for (const A of rs) {
    for (let iA = 0; iA < A.stops.length; iA++) {
      const sa = A.stops[iA];
      const bA = Math.floor(sa.s / 200);
      let tr; // walk tree from this stop, built lazily
      queryGrid(net, sa, lim, (bi, iB) => {
        if (bi === A.idx) return;
        const sb = rs[bi].stops[iB];
        const d = haversine(sa, sb);
        if (d > lim) return;
        let w;
        if (net.walk) {
          if (!sa.ws || !sb.ws) return;
          if (tr === undefined) tr = tree(net.walk, sa.ws, TRANSFER_WALK_M);
          w = treeDist(net.walk, tr, sb.ws);
          if (w > TRANSFER_WALK_M) return;
        } else w = d * WALK_FACTOR;
        const key = A.idx + "|" + bi + "|" + bA + "|" + Math.floor(sb.s / 400);
        const cur = best.get(key);
        if (!cur || w < cur[2]) best.set(key, [iA, iB, w, A.idx, bi]);
      });
    }
  }
  const T = new Map();
  for (const v of best.values()) {
    let m = T.get(v[3]);
    if (!m) T.set(v[3], (m = new Map()));
    let arr = m.get(v[4]);
    if (!arr) m.set(v[4], (arr = []));
    arr.push([v[0], v[1], v[2]]);
  }
  return T;
}

// ---------------------------------------------------------------- helpers
function circ(r, a, b) {
  const d = Math.abs(a - b);
  return r.loop ? Math.min(d, r.total - d) : d;
}

// forward riding distance from stop i to stop j on route r (Infinity if impossible/unreasonable)
function rideDist(r, i, j) {
  if (i === j) return Infinity;
  const si = r.stops[i].s, sj = r.stops[j].s;
  let d;
  if (j > i) d = sj - si;
  else if (r.loop) d = r.total - si + sj;
  else return Infinity;
  const straight = haversine(r.stops[i], r.stops[j]);
  if (d > 3 * straight + 2000) return Infinity;
  return d;
}

function waitMin(route, now) {
  const h = now.getHours() + now.getMinutes() / 60;
  const peak = (h >= 6 && h < 9) || (h >= 17 && h < 20);
  const d = route.data;
  const f = peak ? d.freqPeak : d.freqValley;
  return (f && f > 0 ? f : 10) / 2;
}

function candidates(net, pt, ps, maxWalk, runs) {
  const per = new Map();
  const tr = ps ? tree(net.walk, ps, maxWalk) : null;
  const lim = tr ? maxWalk : maxWalk / WALK_FACTOR;
  queryGrid(net, pt, lim, (ri, i) => {
    if (!runs(ri)) return;
    const st = net.routes[ri].stops[i];
    const d = haversine(pt, st);
    if (d > lim) return;
    if (net.walk && !st.ws) return;
    const w = tr ? treeDist(net.walk, tr, st.ws) : d * WALK_FACTOR;
    if (w > maxWalk) return;
    let a = per.get(ri);
    if (!a) per.set(ri, (a = []));
    a.push({ i, w });
  });
  const out = new Map();
  for (const [ri, arr] of per) {
    arr.sort((x, y) => x.w - y.w);
    const r = net.routes[ri];
    const acc = [];
    for (const c of arr) {
      if (acc.length >= MAX_CAND_PER_ROUTE) break;
      const sc = r.stops[c.i].s;
      if (acc.every((o) => circ(r, r.stops[o.i].s, sc) >= CAND_SEPARATION)) acc.push(c);
    }
    out.set(ri, acc);
  }
  return out;
}

function pointAt(r, s) {
  // interpolate on the polyline (s within [0, lineLen])
  const { ps, pts } = r;
  let lo = 0, hi = ps.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ps[m] <= s) lo = m; else hi = m; }
  const seg = ps[hi] - ps[lo];
  const t = seg > 0 ? Math.min(1, Math.max(0, (s - ps[lo]) / seg)) : 0;
  return [pts[lo].lat + (pts[hi].lat - pts[lo].lat) * t, pts[lo].lng + (pts[hi].lng - pts[lo].lng) * t];
}

function sliceForward(r, s1, s2, out) {
  out.push(pointAt(r, s1));
  const { ps, pts } = r;
  let lo = 0, hi = ps.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (ps[m] <= s1) lo = m + 1; else hi = m; }
  for (let k = lo; k < ps.length && ps[k] < s2; k++) out.push([pts[k].lat, pts[k].lng]);
  out.push(pointAt(r, s2));
}

function ridePath(r, i, j) {
  const s1 = r.stops[i].s, s2 = r.stops[j].s;
  const out = [];
  if (j > i) sliceForward(r, s1, s2, out);
  else {
    sliceForward(r, s1, r.lineLen, out);
    out.push([r.pts[0].lat, r.pts[0].lng]); // closing the loop
    sliceForward(r, 0, s2, out);
  }
  return out;
}

const r1 = (x) => Math.round(x * 10) / 10;

/** Walk between two points: along streets when both snap (null if there is no way), else straight.
 *  -> {meters, minutes, path, parts, estimated?} | null */
export function walkBetween(net, from, fromSnap, to, toSnap, limit = MAX_WALK_ONLY_M) {
  if (net.walk && fromSnap && toSnap) {
    return walkRoute(net.walk, fromSnap, toSnap, limit);
  }
  const m = walkM(from, to);
  return { meters: m, minutes: m / WALK_M_PER_MIN, path: [[from.lat, from.lng], [to.lat, to.lng]], parts: [], estimated: true };
}

function buildOption(net, origin, oSnap, dest, dSnap, segs, now, maxWalk) {
  // segs: [{ri, i, j}]
  const legs = [];
  let walkMeters = 0, walkMin = 0, rideMin = 0, wait = 0;
  const pushWalk = (from, fs, to, ts, limit) => {
    // same limit as the search, so the drawn walk is the one that was measured
    const walk = walkBetween(net, from, fs, to, ts, limit + 1) || walkBetween(net, from, fs, to, ts);
    if (!walk) return false;
    const { meters: m, minutes: min, path: p, parts, estimated } = walk;
    // the street walk ends on the snapped points, which can differ from the leg points by float noise
    const path = [[from.lat, from.lng], ...p.slice(1, -1), [to.lat, to.lng]];
    legs.push({ type: "walk", parts, estimated: !!estimated, from: { lat: from.lat, lng: from.lng }, to: { lat: to.lat, lng: to.lng }, meters: Math.round(m), minutes: r1(min), path });
    walkMeters += m; walkMin += min;
    return true;
  };
  let cur = origin, curSnap = oSnap;
  for (const sg of segs) {
    const r = net.routes[sg.ri];
    const a = r.stops[sg.i], b = r.stops[sg.j];
    if (!pushWalk(cur, curSnap, a, a.ws, sg === segs[0] ? maxWalk : TRANSFER_WALK_M)) return null;
    const m = rideDist(r, sg.i, sg.j);
    const min = m / BUS_M_PER_MIN, w = waitMin(r, now);
    legs.push({
      type: "bus", routeId: r.id,
      from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
      path: ridePath(r, sg.i, sg.j), meters: Math.round(m), minutes: r1(min), waitMinutes: r1(w),
    });
    rideMin += min; wait += w;
    cur = b; curSnap = b.ws;
  }
  if (!pushWalk(cur, curSnap, dest, dSnap, maxWalk)) return null;
  return {
    buses: segs.length,
    totalMin: r1(walkMin + rideMin + wait), walkMin: r1(walkMin), rideMin: r1(rideMin), waitMin: r1(wait),
    walkM: Math.round(walkMeters), legs, tags: [],
  };
}

// ---------------------------------------------------------------- search
function search(net, origin, oSnap, dest, dSnap, now, maxWalk, runs) {
  const O = candidates(net, origin, oSnap, maxWalk, runs);
  const D = candidates(net, dest, dSnap, maxWalk, runs);
  const rs = net.routes;
  const found = new Map(); // key -> {cost, segs}
  const offer = (key, cost, segs) => {
    const c = found.get(key);
    if (!c || cost < c.cost) found.set(key, { cost, segs });
  };
  const rideT = (r, i, j) => rideDist(r, i, j) / BUS_M_PER_MIN;

  // direct
  for (const [ri, bs] of O) {
    const ds = D.get(ri);
    if (!ds) continue;
    const r = rs[ri], w = waitMin(r, now);
    for (const b of bs) for (const a of ds) {
      const t = rideT(r, b.i, a.i);
      if (t === Infinity) continue;
      offer(String(ri), b.w * WALK_PENALTY / WALK_M_PER_MIN + w + t + a.w * WALK_PENALTY / WALK_M_PER_MIN, [{ ri, i: b.i, j: a.i }]);
    }
  }

  // best boarding for (route, alight stop ia): cost incl. origin walk (no wait)
  const inCache = new Map();
  const bestIn = (ri, ia) => {
    const k = ri * 100000 + ia;
    let v = inCache.get(k);
    if (v) return v;
    v = { cost: Infinity, b: -1 };
    const r = rs[ri];
    for (const b of O.get(ri)) {
      const t = rideT(r, b.i, ia);
      if (t === Infinity) continue;
      const c = b.w * WALK_PENALTY / WALK_M_PER_MIN + t;
      if (c < v.cost) v = { cost: c, b: b.i };
    }
    inCache.set(k, v);
    return v;
  };
  const outCache = new Map();
  const bestOut = (ri, ib) => {
    const k = ri * 100000 + ib;
    let v = outCache.get(k);
    if (v) return v;
    v = { cost: Infinity, a: -1 };
    const r = rs[ri];
    for (const a of D.get(ri)) {
      const t = rideT(r, ib, a.i);
      if (t === Infinity) continue;
      const c = t + a.w * WALK_PENALTY / WALK_M_PER_MIN;
      if (c < v.cost) v = { cost: c, a: a.i };
    }
    outCache.set(k, v);
    return v;
  };

  const oneTransfer = () => {
    for (const A of O.keys()) {
      const tA = net.transfers.get(A);
      if (!tA) continue;
      const wA = waitMin(rs[A], now);
      for (const B of D.keys()) {
        const pairs = tA.get(B);
        if (!pairs) continue;
        const wB = waitMin(rs[B], now);
        for (const [ia, ib, wm] of pairs) {
          const inn = bestIn(A, ia);
          if (inn.cost === Infinity) continue;
          const out = bestOut(B, ib);
          if (out.cost === Infinity) continue;
          const cost = inn.cost + wA + wm * WALK_PENALTY / WALK_M_PER_MIN + wB + out.cost;
          offer(A + "," + B, cost, [{ ri: A, i: inn.b, j: ia }, { ri: B, i: ib, j: out.a }]);
        }
      }
    }
  };

  const twoTransfers = () => {
    for (const A of O.keys()) {
      const tA = net.transfers.get(A);
      if (!tA) continue;
      const wA = waitMin(rs[A], now);
      for (const [M, pairs1] of tA) {
        if (M === A || !runs(M)) continue;
        const tM = net.transfers.get(M);
        if (!tM) continue;
        const wM = waitMin(rs[M], now);
        for (const B of D.keys()) {
          if (B === A || B === M) continue;
          const pairs2 = tM.get(B);
          if (!pairs2) continue;
          const wB = waitMin(rs[B], now);
          const key = A + "," + M + "," + B;
          for (const [ia, ib, w1] of pairs1) {
            const inn = bestIn(A, ia);
            if (inn.cost === Infinity) continue;
            const base = inn.cost + wA + w1 * WALK_PENALTY / WALK_M_PER_MIN + wM;
            const cur = found.get(key);
            for (const [jm, jb, w2] of pairs2) {
              const t = rideT(rs[M], ib, jm);
              if (t === Infinity) continue;
              const partial = base + t + w2 * WALK_PENALTY / WALK_M_PER_MIN + wB;
              if (cur && partial >= cur.cost) continue;
              const out = bestOut(B, jb);
              if (out.cost === Infinity) continue;
              offer(key, partial + out.cost, [
                { ri: A, i: inn.b, j: ia }, { ri: M, i: ib, j: jm }, { ri: B, i: jb, j: out.a },
              ]);
            }
          }
        }
      }
    }
  };

  oneTransfer();
  let few = 0;
  for (const v of found.values()) if (v.segs.length <= 2) few++;
  if (few < 2) twoTransfers();
  return [...found.values()];
}

/**
 * planTrips(network, origin{lat,lng}, dest{lat,lng}, opts) ->
 *   { options: Option[], walkOnly: {meters, minutes, path, parts} | null, maxWalkM }
 * opts: { now: Date, maxOptions: 5, maxWalkM: 1200, active(route, now): use this route? (default: all) }
 * Fewest buses wins: the search always uses the full walk radius, so a 1-bus trip with a
 * longer walk is never hidden by a 2-bus trip with a shorter one. Walking is penalised in
 * the internal search cost only (WALK_PENALTY), so among similar trips the shorter walk wins.
 */
export function planTrips(net, origin, dest, opts = {}) {
  const now = opts.now || new Date();
  const maxOptions = opts.maxOptions || 5;
  const used = opts.maxWalkM || MAX_WALK_M;
  const oSnap = net.walk ? snap(net.walk, origin, SNAP_POINT_M) : null;
  const dSnap = net.walk ? snap(net.walk, dest, SNAP_POINT_M) : null;
  const direct = walkBetween(net, origin, oSnap, dest, dSnap);
  const walkOnly = direct && { ...direct, meters: Math.round(direct.meters), minutes: r1(direct.minutes) };

  const on = net.routes.map((r) => !opts.active || opts.active(r.data, now));
  const cands = search(net, origin, oSnap, dest, dSnap, now, used, (ri) => on[ri]);

  let options = cands.map((c) => buildOption(net, origin, oSnap, dest, dSnap, c.segs, now, used)).filter(Boolean);
  options.sort((a, b) => a.buses - b.buses || a.totalMin - b.totalMin);

  // drop options with more buses unless they save >= 10 min vs the best with fewer buses
  const minBy = {};
  const kept = [];
  for (const o of options) {
    let ok = true;
    for (let b = 1; b < o.buses; b++) if (minBy[b] !== undefined && o.totalMin > minBy[b] - 10) ok = false;
    if (ok) kept.push(o);
    minBy[o.buses] = Math.min(minBy[o.buses] ?? Infinity, o.totalMin);
  }
  options = kept.slice(0, maxOptions);
  if (options.length) {
    options[0].tags.push("fewest");
    let f = options[0];
    for (const o of options) if (o.totalMin < f.totalMin) f = o;
    f.tags.push("fastest");
  }
  return { options, walkOnly, maxWalkM: used };
}
