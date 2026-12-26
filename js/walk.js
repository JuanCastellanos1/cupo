// Pedestrian graph (data/walk.json, built by tools/build_walk.py). Pure ES module, no DOM.
// API:
//   decodeWalk(json)                 -> graph
//   snap(g, {lat,lng}, maxM, opts)   -> snap | null   (nearest point on a walkable street)
//   tree(g, snap, limitM)            -> best-walk tree from that snap (Dijkstra, bounded)
//   treeDist(g, tree, snap)          -> meters from the tree's source to snap (Infinity if beyond)
//   route(g, fromSnap, toSnap, lim)  -> { meters, minutes, path: [[lat,lng],...], parts } | null
// Walks are chosen by effort, not only by length: footbridges and streets are preferred over the shoulder
// of a fast road or a trail, and edges that cannot be walked are never used (kinds: tools/build_walk.py).
// opts { trace: true } (the route editor, which follows buses) ignores all that: plain length, every edge.

const WALK_M_PER_MIN = 75; // 4.5 km/h
//        effort per meter, extra effort (m), time per meter vs. level street
const KINDS = {
  r: [1, 0, 1], p: [1, 0, 1], c: [1, 0, 1], b: [1, 0, 1.15], u: [1.15, 0, 1], s: [1.4, 0, 1.8],
  t: [1.6, 0, 1.2], g: [1, 80, 1], f: [2.5, 0, 1], F: [1.8, 0, 1], x: [Infinity, 0, 1],
};

const R_EARTH = 6371008.8;
const rad = Math.PI / 180;
const CELL_M = 120;

function hav(aLat, aLng, bLat, bLng) {
  const p1 = aLat * rad, p2 = bLat * rad;
  const dp = p2 - p1, dl = (bLng - aLng) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------------------------------------------------------------- decode
export function decodeWalk(data) {
  const nn = data.nodes.length / 2;
  const lat = new Float64Array(nn), lng = new Float64Array(nn);
  let a = 0, b = 0;
  for (let i = 0; i < nn; i++) {
    a += data.nodes[2 * i]; b += data.nodes[2 * i + 1];
    lat[i] = a / 1e5; lng[i] = b / 1e5;
  }
  const ne = data.edges.length / 3;
  const ea = new Int32Array(ne), eb = new Int32Array(ne), elen = new Float64Array(ne);
  // edge polylines: gStart[e]..gStart[e+1] index into gLat/gLng (includes both end vertices)
  const gStart = new Int32Array(ne + 1);
  const gLat = [], gLng = [];
  let gi = 0;
  for (let e = 0; e < ne; e++) {
    const u = data.edges[3 * e], v = data.edges[3 * e + 1];
    ea[e] = u; eb[e] = v; elen[e] = data.edges[3 * e + 2] / 10;
    gStart[e] = gLat.length;
    gLat.push(lat[u]); gLng.push(lng[u]);
    const cnt = data.geom[gi++];
    let pa = Math.round(lat[u] * 1e5), pb = Math.round(lng[u] * 1e5);
    for (let k = 0; k < cnt; k++) {
      pa += data.geom[gi++]; pb += data.geom[gi++];
      gLat.push(pa / 1e5); gLng.push(pb / 1e5);
    }
    gLat.push(lat[v]); gLng.push(lng[v]);
  }
  gStart[ne] = gLat.length;

  const kinds = data.kinds || 'r'.repeat(ne); // v1 files have no kinds: every edge is a street
  const ecost = new Float64Array(ne);
  for (let e = 0; e < ne; e++) {
    const [f, extra] = KINDS[kinds[e]] || KINDS.r;
    ecost[e] = elen[e] * f + extra;
  }

  // CSR adjacency (undirected)
  const deg = new Int32Array(nn + 1);
  for (let e = 0; e < ne; e++) { deg[ea[e] + 1]++; deg[eb[e] + 1]++; }
  for (let i = 0; i < nn; i++) deg[i + 1] += deg[i];
  const fill = deg.slice(0, nn);
  const adjTo = new Int32Array(2 * ne), adjE = new Int32Array(2 * ne);
  for (let e = 0; e < ne; e++) {
    adjTo[fill[ea[e]]] = eb[e]; adjE[fill[ea[e]]++] = e;
    adjTo[fill[eb[e]]] = ea[e]; adjE[fill[eb[e]]++] = e;
  }

  const g = {
    n: nn, lat, lng, ea, eb, elen, ecost, kinds, gStart, gLat: Float64Array.from(gLat), gLng: Float64Array.from(gLng),
    adjStart: deg, adjTo, adjE, grid: new Map(), lat0: 0, kx: 0, ky: rad * R_EARTH,
  };
  let s = 0;
  for (let i = 0; i < nn; i++) s += lat[i];
  g.lat0 = nn ? s / nn : 7.1;
  g.kx = rad * R_EARTH * Math.cos(g.lat0 * rad);

  // segment grid: cell -> edge ids
  for (let e = 0; e < ne; e++) {
    const seen = new Set();
    for (let k = gStart[e]; k < gStart[e + 1] - 1; k++) {
      const x1 = g.gLng[k] * g.kx, y1 = g.gLat[k] * g.ky, x2 = g.gLng[k + 1] * g.kx, y2 = g.gLat[k + 1] * g.ky;
      for (let cx = Math.floor(Math.min(x1, x2) / CELL_M); cx <= Math.floor(Math.max(x1, x2) / CELL_M); cx++)
        for (let cy = Math.floor(Math.min(y1, y2) / CELL_M); cy <= Math.floor(Math.max(y1, y2) / CELL_M); cy++) {
          const key = cx + "," + cy;
          if (seen.has(key)) continue;
          seen.add(key);
          let arr = g.grid.get(key);
          if (!arr) g.grid.set(key, (arr = []));
          arr.push(e);
        }
    }
  }
  g.scratch = null;
  return g;
}

// ---------------------------------------------------------------- snapping
/** Nearest point on the walk network within maxM (straight meters). opts.accept(edge, segK) filters candidates. */
export function snap(g, pt, maxM = 250, { trace = false, accept = null } = {}) {
  const px = pt.lng * g.kx, py = pt.lat * g.ky;
  const cx0 = Math.floor(px / CELL_M), cy0 = Math.floor(py / CELL_M);
  let best = null;
  const maxRing = Math.ceil(maxM / CELL_M);
  const checked = new Set();
  for (let ring = 0; ring <= maxRing; ring++) {
    for (let cx = cx0 - ring; cx <= cx0 + ring; cx++)
      for (let cy = cy0 - ring; cy <= cy0 + ring; cy++) {
        if (Math.max(Math.abs(cx - cx0), Math.abs(cy - cy0)) !== ring) continue;
        const arr = g.grid.get(cx + "," + cy);
        if (!arr) continue;
        for (const e of arr) {
          if (checked.has(e)) continue;
          checked.add(e);
          if (!trace && g.kinds[e] === 'x') continue;
          let along = 0;
          for (let k = g.gStart[e]; k < g.gStart[e + 1] - 1; k++) {
            const x1 = g.gLng[k] * g.kx, y1 = g.gLat[k] * g.ky, x2 = g.gLng[k + 1] * g.kx, y2 = g.gLat[k + 1] * g.ky;
            const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy, L = Math.sqrt(L2);
            const t = L2 > 0 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / L2)) : 0;
            const qx = x1 + t * dx, qy = y1 + t * dy;
            const d = Math.hypot(px - qx, py - qy);
            if ((!best || d < best.off) && (!accept || accept(e, k))) best = { edge: e, segK: k, t, alongPlanar: along + t * L, planarLen: 0, off: d, lat: qy / g.ky, lng: qx / g.kx };
            along += L;
          }
          if (best && best.edge === e) best.planarLen = along;
        }
      }
    // a hit found in ring r can still be beaten by one in ring r+1 (cell corner), so look one more ring
    if (best && best.off <= ring * CELL_M) break;
  }
  if (!best || best.off > maxM) return null;
  const e = best.edge;
  // scale planar position to the stored (haversine) edge length
  const frac = best.planarLen > 0 ? best.alongPlanar / best.planarLen : 0;
  return { edge: e, along: frac * g.elen[e], off: best.off, segK: best.segK, lat: best.lat, lng: best.lng, src: { lat: pt.lat, lng: pt.lng } };
}

// ---------------------------------------------------------------- dijkstra
class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const topV = v[0], topK = k[0];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    this.lastKey = topK;
    return topV;
  }
}

/** Bounded Dijkstra from a snap: least effort, never beyond `limit` meters.
 *  Returns { src, cost: Map<vertex, effort>, dist: Map<vertex, m>, prev: Map<vertex, [fromVertex, edge]> }.
 *  With target (a snap), stops as soon as the way to target is settled. */
export function tree(g, s, limit, target, { trace = false } = {}) {
  const W = trace ? g.elen : g.ecost;
  const cost = new Map(), dist = new Map(), prev = new Map();
  const h = new Heap();
  const a = g.ea[s.edge], b = g.eb[s.edge], L = g.elen[s.edge], w = W[s.edge] / L;
  const relax = (v, c, d, from, e) => {
    if (d > limit || c === Infinity) return;
    const cur = cost.get(v);
    if (cur !== undefined && cur <= c) return;
    cost.set(v, c); dist.set(v, d); prev.set(v, [from, e]); h.push(c, v);
  };
  relax(a, s.off + s.along * w, s.off + s.along, -1, s.edge);
  relax(b, s.off + (L - s.along) * w, s.off + (L - s.along), -1, s.edge);
  const done = new Set();
  const out = { src: s, cost, dist, prev, W };
  while (h.size) {
    const u = h.pop(), cu = h.lastKey;
    if (done.has(u) || cu > cost.get(u)) continue;
    done.add(u);
    if (target && cu >= arrive(g, out, target).cost) break;
    const du = dist.get(u);
    for (let k = g.adjStart[u]; k < g.adjStart[u + 1]; k++) {
      const e = g.adjE[k];
      relax(g.adjTo[k], cu + W[e], du + g.elen[e], u, e);
    }
  }
  return out;
}

/** Best way to finish at snap t: { cost, meters, via: 'a' | 'b' | 'same' | null } */
function arrive(g, tr, t) {
  const e = t.edge, L = g.elen[e], w = tr.W[e] / L;
  const best = { cost: Infinity, meters: Infinity, via: null };
  const offer = (cost, meters, via) => { if (cost < best.cost) { best.cost = cost; best.meters = meters; best.via = via; } };
  if (tr.src.edge === e) {
    const d = Math.abs(tr.src.along - t.along);
    offer(tr.src.off + d * w + t.off, tr.src.off + d + t.off, 'same');
  }
  const ca = tr.cost.get(g.ea[e]), cb = tr.cost.get(g.eb[e]);
  if (ca !== undefined) offer(ca + t.along * w + t.off, tr.dist.get(g.ea[e]) + t.along + t.off, 'a');
  if (cb !== undefined) offer(cb + (L - t.along) * w + t.off, tr.dist.get(g.eb[e]) + (L - t.along) + t.off, 'b');
  return best;
}

/** Walking meters from the tree's source to snap t (Infinity if out of range). */
export function treeDist(g, tr, t) {
  return arrive(g, tr, t).meters;
}

// ---------------------------------------------------------------- geometry
// points of edge e between positions along1 -> along2 (meters from vertex a), either direction
function edgePart(g, e, along1, along2, out) {
  const s0 = g.gStart[e], s1 = g.gStart[e + 1];
  const L = g.elen[e];
  // cumulative planar-ish distances scaled to L
  const cum = [0];
  for (let k = s0; k < s1 - 1; k++) cum.push(cum[cum.length - 1] + hav(g.gLat[k], g.gLng[k], g.gLat[k + 1], g.gLng[k + 1]));
  const tot = cum[cum.length - 1] || 1;
  const at = (al) => {
    const d = (al / L) * tot;
    let k = 0;
    while (k < cum.length - 2 && cum[k + 1] < d) k++;
    const seg = cum[k + 1] - cum[k];
    const t = seg > 0 ? Math.max(0, Math.min(1, (d - cum[k]) / seg)) : 0;
    return [g.gLat[s0 + k] + (g.gLat[s0 + k + 1] - g.gLat[s0 + k]) * t, g.gLng[s0 + k] + (g.gLng[s0 + k + 1] - g.gLng[s0 + k]) * t];
  };
  out.push(at(along1));
  const d1 = (along1 / L) * tot, d2 = (along2 / L) * tot;
  if (d2 >= d1) { for (let k = 1; k < cum.length - 1; k++) if (cum[k] > d1 && cum[k] < d2) out.push([g.gLat[s0 + k], g.gLng[s0 + k]]); }
  else { for (let k = cum.length - 2; k >= 1; k--) if (cum[k] < d1 && cum[k] > d2) out.push([g.gLat[s0 + k], g.gLng[s0 + k]]); }
  out.push(at(along2));
}

/**
 * Best walk between two snaps, or null when there is no walkable way within limit meters.
 * -> { meters, minutes, path, parts: [{ kind, meters, at: [lat,lng] }] }  parts = consecutive stretches of one kind.
 */
export function route(g, from, to, limit = 8000, opts = {}) {
  const tr = tree(g, from, limit, to, opts);
  const end = arrive(g, tr, to);
  if (!Number.isFinite(end.meters)) return null;
  const path = [[from.src.lat, from.src.lng]];
  const parts = [];
  let minutes = (from.off + to.off) / WALK_M_PER_MIN;
  const go = (e, along1, along2) => {
    const m = Math.abs(along2 - along1), kind = g.kinds[e], i0 = path.length;
    edgePart(g, e, along1, along2, path);
    minutes += (m * (KINDS[kind] || KINDS.r)[2]) / WALK_M_PER_MIN;
    const last = parts[parts.length - 1];
    if (last && last.kind === kind) { last.meters += m; last.to = path.length; }
    else parts.push({ kind, meters: m, from: i0, to: path.length });
  };
  const e = to.edge, L = g.elen[e];
  if (end.via === 'same') go(e, from.along, to.along);
  else {
    let v = end.via === 'a' ? g.ea[e] : g.eb[e];
    // walk back to the source
    const chain = [];
    for (;;) {
      const [u, pe] = tr.prev.get(v);
      chain.push([u, pe, v]);
      if (u === -1) break;
      v = u;
    }
    chain.reverse();
    for (const [u, pe, w] of chain) {
      const wAt = w === g.ea[pe] ? 0 : g.elen[pe]; // edges never start and end at the same vertex
      go(pe, u === -1 ? from.along : g.elen[pe] - wAt, wAt);
    }
    go(e, end.via === 'a' ? 0 : L, to.along);
  }
  for (const p of parts) {
    p.at = path[(p.from + p.to - 1) >> 1];
    delete p.from; delete p.to;
  }
  path.push([to.src.lat, to.src.lng]);
  // drop consecutive duplicates
  const clean = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const p = clean[clean.length - 1];
    if (Math.abs(p[0] - path[i][0]) > 1e-7 || Math.abs(p[1] - path[i][1]) > 1e-7) clean.push(path[i]);
  }
  return { meters: end.meters, minutes, path: clean, parts };
}
