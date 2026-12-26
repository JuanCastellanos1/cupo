import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeWalk, snap, route } from "../js/walk.js";
import { buildNetwork, planTrips, haversine } from "../js/router.js";

const load = (f) => JSON.parse(readFileSync(new URL("../data/" + f, import.meta.url), "utf8"));
const W = load("walk.json");
const g = decodeWalk(W);
const net = buildNetwork(load("routes.json").routes, W);
const NOW = new Date(2026, 0, 12, 10, 30);
const pt = (p) => ({ lat: p[0], lng: p[1] });

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function pathLen(path) {
  let m = 0;
  for (let i = 1; i < path.length; i++) m += haversine(pt(path[i - 1]), pt(path[i]));
  return m;
}

test("walk graph decodes and virtual stops sit on a walkable street, except inside tunnels and viaducts", () => {
  assert.ok(g.n > 20000);
  assert.equal(g.kinds.length, g.elen.length);
  let off = 0, all = 0;
  for (const r of net.routes) for (const s of r.stops) {
    all++;
    if (s.ws) { assert.notEqual(g.kinds[s.ws.edge], "x"); continue; }
    off++;
    const near = snap(g, s, 80, { trace: true });
    assert.equal(g.kinds[near.edge], "x", `route ${r.id}: a stop without a street that is not on a car-only stretch`);
  }
  assert.ok(off / all < 0.03, `${off}/${all} stops without a street`);
});

test("street walks are never shorter than the straight line and the path matches the meters", () => {
  const rand = rng(7);
  let n = 0;
  while (n < 60) {
    const a = { lat: 7.05 + rand() * 0.1, lng: -73.15 + rand() * 0.07 };
    const b = { lat: a.lat + (rand() - 0.5) * 0.02, lng: a.lng + (rand() - 0.5) * 0.02 };
    const sa = snap(g, a, 150), sb = snap(g, b, 150);
    if (!sa || !sb) continue;
    const r = route(g, sa, sb, 10000);
    if (!r) continue;
    n++;
    assert.ok(r.meters >= haversine(a, b) - 1, "not shorter than straight line");
    assert.deepEqual(r.path[0], [a.lat, a.lng]);
    assert.deepEqual(r.path.at(-1), [b.lat, b.lng]);
    const drawn = pathLen(r.path);
    // drawn polyline is simplified (4 m tolerance) so it can be a bit shorter, never much longer
    assert.ok(drawn <= r.meters * 1.02 + 5 && drawn >= r.meters * 0.9 - 5, `drawn ${drawn} vs ${r.meters}`);
  }
});

test("trip walk legs follow streets, start/end at the leg points and respect the walk limit", () => {
  const rand = rng(11);
  let checked = 0;
  for (let k = 0; k < 25; k++) {
    const r = net.routes[Math.floor(rand() * net.routes.length)];
    const o = { lat: r.stops[5].lat + 0.003, lng: r.stops[5].lng + 0.002 };
    const d = { lat: o.lat - 0.03 + rand() * 0.02, lng: o.lng + 0.02 * rand() };
    const res = planTrips(net, o, d, { now: NOW });
    assert.ok(res.walkOnly.path.length >= 2);
    for (const opt of res.options) {
      for (const l of opt.legs) {
        if (l.type !== "walk") continue;
        assert.deepEqual(l.path[0], [l.from.lat, l.from.lng]);
        assert.deepEqual(l.path.at(-1), [l.to.lat, l.to.lng]);
        assert.ok(l.meters + 1 >= haversine(l.from, l.to));
      }
      assert.ok(opt.legs[0].meters <= 1201 && opt.legs.at(-1).meters <= 1201, "access/egress within limit");
      checked++;
    }
  }
  assert.ok(checked > 20);
});

const walk = (a, b, limit = 4000) => {
  const r = route(g, snap(g, pt(a), 80), snap(g, pt(b), 80), limit);
  return r && { ...r, kinds: new Set(r.parts.map((p) => p.kind)) };
};

test("crossing the Autopista uses the nearest footbridge, never the carriageways", () => {
  const cases = [
    [[7.07757, -73.10746], [7.07788, -73.10874], 700, "Molinos, footbridge at Calle 17"],
  ];
  for (const [a, b, max, what] of cases) {
    const w = walk(a, b);
    assert.ok(w, what + ": there is a way");
    assert.ok(w.kinds.has("b"), what + ": by the footbridge");
    assert.ok(w.meters < max, `${what}: ${Math.round(w.meters)} m`);
  }
});

test("walks never use an edge that cannot be walked; the route editor can", () => {
  const rand = rng(3);
  let n = 0;
  for (let k = 0; k < 400 && n < 80; k++) {
    const a = [7.0 + rand() * 0.15, -73.16 + rand() * 0.09], b = [a[0] + (rand() - 0.5) * 0.02, a[1] + (rand() - 0.5) * 0.02];
    const sa = snap(g, pt(a), 100), sb = snap(g, pt(b), 100);
    const r = sa && sb && route(g, sa, sb, 6000);
    if (!r) continue;
    n++;
    assert.ok(!r.parts.some((p) => p.kind === "x"));
    assert.ok(Math.abs(r.parts.reduce((m, p) => m + p.meters, sa.off + sb.off) - r.meters) < 1, "parts add up");
    assert.ok(r.minutes >= r.meters / 75 - 0.01);
    const free = route(g, snap(g, pt(a), 100, { trace: true }), snap(g, pt(b), 100, { trace: true }), 6000, { trace: true });
    assert.ok(free, "the editor reaches it too");
  }
  assert.ok(n >= 50);
});

test("almost every place in the city can reach its surroundings on foot", () => {
  const rand = rng(21);
  let ok = 0, all = 0;
  while (all < 120) {
    const a = { lat: 7.06 + rand() * 0.09, lng: -73.135 + rand() * 0.035 }, b = { lat: a.lat + (rand() - 0.5) * 0.01, lng: a.lng + (rand() - 0.5) * 0.01 };
    const sa = snap(g, a, 100), sb = snap(g, b, 100);
    if (!sa || !sb) continue;
    all++;
    if (route(g, sa, sb, 6000)) ok++;
  }
  assert.ok(ok / all > 0.95, `${ok}/${all}`);
});

test("without a walk network the stops fall back to a flagged straight line", () => {
  const plain = buildNetwork(load("routes.json").routes.slice(0, 3));
  const st = plain.routes[0].stops;
  const res = planTrips(plain, { lat: st[5].lat, lng: st[5].lng }, { lat: st[40].lat, lng: st[40].lng }, { now: NOW });
  assert.ok(res.walkOnly.estimated && res.options[0].legs[0].estimated);
});
