// Cupo routing engine. Pure ES module (no DOM). Works in browsers and Node >= 18.
// API: buildNetwork(routes) -> network ; planTrips(network, origin, dest, opts) -> {options, walkOnly, maxWalkM}

const R_EARTH = 6371008.8;
const STOP_SPACING = 120;       // m between virtual stops
const CELL_M = 250;             // grid cell size
const WALK_FACTOR = 1.25;
const WALK_KMH = 4.5;
const BUS_KMH = 17;
const WALK_M_PER_MIN = (WALK_KMH * 1000) / 60;
const BUS_M_PER_MIN = (BUS_KMH * 1000) / 60;
const TRANSFER_WALK_M = 300;
const WALK_PENALTY = 1.5;       // search-only weight: prefer less walking among similar options
const MAX_WALK_M = 1200;        // access/egress walk limit (effective meters)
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

export function buildNetwork(routes) {
  const rs = routes.map(buildRoute);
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
  const net = { routes: rs, byId: new Map(rs.map((r) => [r.id, r])), grid, lat0, transfers: null };
  net.transfers = buildTransfers(net);
  return net;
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
  const lim = TRANSFER_WALK_M / WALK_FACTOR;
  const best = new Map(); // key "A|B|bucketA|bucketB" -> [iA,iB,w]
  for (const A of rs) {
    for (let iA = 0; iA < A.stops.length; iA++) {
      const sa = A.stops[iA];
      const bA = Math.floor(sa.s / 200);
      queryGrid(net, sa, lim, (bi, iB) => {
        if (bi === A.idx) return;
        const sb = rs[bi].stops[iB];
        const d = haversine(sa, sb);
        if (d > lim) return;
        const key = A.idx + "|" + bi + "|" + bA + "|" + Math.floor(sb.s / 400);
        const cur = best.get(key);
        if (!cur || d * WALK_FACTOR < cur[2]) best.set(key, [iA, iB, d * WALK_FACTOR, A.idx, bi]);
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

function candidates(net, pt, maxWalk) {
  const per = new Map();
  const lim = maxWalk / WALK_FACTOR;
  queryGrid(net, pt, lim, (ri, i) => {
    const d = haversine(pt, net.routes[ri].stops[i]);
    if (d > lim) return;
    let a = per.get(ri);
    if (!a) per.set(ri, (a = []));
    a.push({ i, w: d * WALK_FACTOR });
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

function buildOption(net, origin, dest, segs, now) {
  // segs: [{ri, i, j}]
  const legs = [];
  let walkMeters = 0, walkMin = 0, rideMin = 0, wait = 0;
  const pushWalk = (from, to) => {
    const m = walkM(from, to), min = m / WALK_M_PER_MIN;
    legs.push({ type: "walk", from: { lat: from.lat, lng: from.lng }, to: { lat: to.lat, lng: to.lng }, meters: Math.round(m), minutes: r1(min) });
    walkMeters += m; walkMin += min;
  };
  let cur = origin;
  for (const sg of segs) {
    const r = net.routes[sg.ri];
    const a = r.stops[sg.i], b = r.stops[sg.j];
    pushWalk(cur, a);
    const m = rideDist(r, sg.i, sg.j);
    const min = m / BUS_M_PER_MIN, w = waitMin(r, now);
    legs.push({
      type: "bus", routeId: r.id,
      from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
      path: ridePath(r, sg.i, sg.j), meters: Math.round(m), minutes: r1(min), waitMinutes: r1(w),
    });
    rideMin += min; wait += w;
    cur = b;
  }
  pushWalk(cur, dest);
  return {
    buses: segs.length,
    totalMin: r1(walkMin + rideMin + wait), walkMin: r1(walkMin), rideMin: r1(rideMin), waitMin: r1(wait),
    walkM: Math.round(walkMeters), legs, tags: [],
  };
}

// ---------------------------------------------------------------- search
function search(net, origin, dest, now, maxWalk) {
  const O = candidates(net, origin, maxWalk);
  const D = candidates(net, dest, maxWalk);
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
        if (M === A) continue;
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
 *   { options: Option[], walkOnly: {meters, minutes}, maxWalkM }
 * opts: { now: Date, maxOptions: 5, maxWalkM: 1200 }
 * Fewest buses wins: the search always uses the full walk radius, so a 1-bus trip with a
 * longer walk is never hidden by a 2-bus trip with a shorter one. Walking is penalised in
 * the internal search cost only (WALK_PENALTY), so among similar trips the shorter walk wins.
 */
export function planTrips(net, origin, dest, opts = {}) {
  const now = opts.now || new Date();
  const maxOptions = opts.maxOptions || 5;
  const used = opts.maxWalkM || MAX_WALK_M;
  const direct = walkM(origin, dest);
  const walkOnly = { meters: Math.round(direct), minutes: r1(direct / WALK_M_PER_MIN) };

  const cands = search(net, origin, dest, now, used);

  let options = cands.map((c) => buildOption(net, origin, dest, c.segs, now));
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
