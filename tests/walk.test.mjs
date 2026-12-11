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

test("walk graph decodes and every virtual stop sits on a street", () => {
  assert.ok(g.n > 20000);
  for (const r of net.routes) for (const s of r.stops) assert.ok(s.ws, `route ${r.id} stop unsnapped`);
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
