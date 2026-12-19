import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildNetwork, planTrips, haversine } from "../js/router.js";

const data = JSON.parse(readFileSync(new URL("../data/routes.json", import.meta.url), "utf8"));
const net = buildNetwork(data.routes);
const NOW = new Date(2026, 0, 12, 10, 30); // valley hour
const ALL = { now: NOW, maxOptions: 100 };

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
const stopPt = (r, i) => ({ lat: r.stops[i].lat, lng: r.stops[i].lng });
const sIndex = (r, s) => Math.min(r.stops.length - 1, Math.max(0, Math.round(s / (r.lineLen / (r.stops.length - 1)))));
const near = (a, b, m) => haversine({ lat: a[0] ?? a.lat, lng: a[1] ?? a.lng }, { lat: b[0] ?? b.lat, lng: b[1] ?? b.lng }) <= m;

function checkOption(o, origin, dest) {
  assert.equal(o.legs[0].type, "walk");
  assert.equal(o.legs.at(-1).type, "walk");
  assert.deepEqual(o.legs[0].from, origin);
  assert.deepEqual(o.legs.at(-1).to, dest);
  assert.equal(o.legs.filter((l) => l.type === "bus").length, o.buses);
  for (let k = 0; k + 1 < o.legs.length; k++) {
    const a = o.legs[k].to, b = o.legs[k + 1].from;
    if (o.legs[k].type === "bus") assert.deepEqual(a, b); // walk starts where the bus ended
    else assert.deepEqual(a, b);
  }
  for (const l of o.legs) {
    if (l.type !== "bus") continue;
    assert.ok(near(l.path[0], l.from, 5), "path starts at boarding point");
    assert.ok(near(l.path.at(-1), l.to, 5), "path ends at alighting point");
  }
  const sum = o.walkMin + o.rideMin + o.waitMin;
  assert.ok(Math.abs(sum - o.totalMin) < 0.3, "totals add up");
}

test("network has 45 AMB routes plus SITME routes, stops and transfers", () => {
  assert.equal(net.routes.filter((r) => !r.data.system && !(r.data.approx && r.data.sourceName && !r.data.signIda)).length, 45);
  const sitme = net.routes.filter((r) => r.data.system === "SITME");
  assert.ok(sitme.length >= 2);
  assert.ok(!sitme.some((r) => r.id === "PTB"), "PTB was retired on 2026-05-31");
  for (const r of sitme) {
    assert.ok(r.data.approx && (r.data.source || r.data.sourceName === "Paradas") && r.data.sourceDate, `SITME ${r.id} carries its source or is traced from its stops`);
    assert.ok(r.loop, `SITME ${r.id} is a loop`);
  }
  assert.ok(net.routes.every((r) => r.stops.length > 5));
  assert.ok(net.transfers.size > 30);
});

test("direct trip along one route returns a 1-bus option first", () => {
  let checked = 0;
  for (const r of net.routes.slice(0, 20)) {
    const i = Math.round(r.stops.length * 0.2), j = i + Math.round(2500 / 120);
    if (j >= r.stops.length) continue;
    const o = stopPt(r, i), d = stopPt(r, j);
    const res = planTrips(net, o, d, ALL);
    assert.ok(res.options.length > 0, "route " + r.id);
    assert.equal(res.options[0].buses, 1, "route " + r.id);
    assert.ok(res.options[0].tags.includes("fewest"));
    assert.ok(res.options.some((x) => x.tags.includes("fastest")));
    for (const x of res.options) checkOption(x, o, d);
    assert.ok(res.options.some((x) => x.legs.some((l) => l.routeId === r.id)), "includes route itself");
    checked++;
  }
  assert.ok(checked >= 15);
});

test("trip needing a transfer returns 2 buses", () => {
  const rand = rng(7);
  let found = null;
  for (let n = 0; n < 4000 && !found; n++) {
    const A = net.routes[Math.floor(rand() * 45)], B = net.routes[Math.floor(rand() * 45)];
    if (A === B) continue;
    const o = stopPt(A, Math.floor(rand() * A.stops.length));
    const d = stopPt(B, Math.floor(rand() * B.stops.length));
    if (haversine(o, d) < 3000) continue;
    const res = planTrips(net, o, d, ALL);
    if (res.options.length && res.options[0].buses === 2) found = { o, d, res };
  }
  assert.ok(found, "found a transfer-only pair");
  const best = found.res.options[0];
  assert.equal(best.legs.filter((l) => l.type === "bus").length, 2);
  assert.ok(best.legs[2].type === "walk" && best.legs[2].meters <= 300 + 1, "transfer walk <= 300 m");
  assert.ok(found.res.options.every((x) => x.buses >= 2));
  for (const x of found.res.options) checkOption(x, found.o, found.d);
});

// forward-ride consistency: a bus leg must equal the distance travelled FORWARD along the route
function checkForward(l) {
  const r = net.byId.get(l.routeId);
  const idx = (p) => r.stops.map((s, i) => (haversine(s, p) < 1 ? i : -1)).filter((i) => i >= 0);
  const I = idx(l.from), J = idx(l.to);
  assert.ok(I.length && J.length, "leg endpoints are stops");
  const ok = I.some((i) => J.some((j) => {
    if (i === j) return false;
    const fwd = j > i ? r.stops[j].s - r.stops[i].s : r.loop ? r.total - r.stops[i].s + r.stops[j].s : -1;
    return fwd > 0 && Math.abs(fwd - l.meters) <= 1;
  }));
  assert.ok(ok, "ride on " + l.routeId + " follows travel direction");
  let len = 0;
  for (let k = 1; k < l.path.length; k++) len += haversine({ lat: l.path[k - 1][0], lng: l.path[k - 1][1] }, { lat: l.path[k][0], lng: l.path[k][1] });
  assert.ok(Math.abs(len - l.meters) < 120, `path length ${len.toFixed(0)} ~ meters ${l.meters}`);
}

test("direction is respected (never rides backwards)", () => {
  // 1. non-loop routes: the reverse hop can never be ridden on that route
  const nonLoops = net.routes.filter((x) => !x.loop);
  assert.ok(nonLoops.length >= 1);
  for (const r of nonLoops) {
    const i = Math.round(r.stops.length * 0.3), j = i + Math.round(2000 / 120);
    const a = stopPt(r, i), b = stopPt(r, j);
    assert.ok(planTrips(net, a, b, ALL).options.some((x) => x.buses === 1 && x.legs[1].routeId === r.id));
    const rev = planTrips(net, b, a, ALL);
    // a route that passes the same area twice in opposite directions (return leg, out-and-back spur) can
    // legitimately be ridden "the other way": allow it when the route really passes both points in that order
    const passes = (p, q) => r.stops.some((sp, m) => haversine(sp, p) < 750 && r.stops.slice(m + 1).some((sq) => haversine(sq, q) < 750));
    if (!passes(b, a)) assert.ok(!rev.options.some((x) => x.buses === 1 && x.legs[1].routeId === r.id), "no backwards ride on " + r.id);
  }
  // 2. every bus leg of many random trips equals the forward distance along its route
  const rand = rng(99);
  let legs = 0;
  for (let n = 0; n < 60; n++) {
    const A = net.routes[Math.floor(rand() * 45)], B = net.routes[Math.floor(rand() * 45)];
    const o = stopPt(A, Math.floor(rand() * A.stops.length)), d = stopPt(B, Math.floor(rand() * B.stops.length));
    for (const x of planTrips(net, o, d, { now: NOW }).options)
      for (const l of x.legs) if (l.type === "bus") { checkForward(l); legs++; }
  }
  assert.ok(legs > 100);
  // 3. reverse of a forward hop on a loop: any same-route option is a valid forward ride (never the short backwards hop)
  const r = net.routes.find((x) => x.loop && x.total > 15000);
  const i = Math.round(r.stops.length * 0.3), j = i + Math.round(2000 / 120);
  const rev = planTrips(net, stopPt(r, j), stopPt(r, i), ALL);
  for (const x of rev.options) for (const l of x.legs) if (l.type === "bus") checkForward(l);
});

test("loop wrap-around produces a continuous path", () => {
  const loops = net.routes.filter((r) => r.loop && r.total > 12000);
  let found = 0;
  for (const r of loops) {
    const i = sIndex(r, r.lineLen - 1500), j = sIndex(r, 1500);
    const o = stopPt(r, i), d = stopPt(r, j);
    const res = planTrips(net, o, d, ALL);
    const opt = res.options.find((x) => x.buses === 1 && x.legs[1].routeId === r.id && x.legs[1].path.some((p) => near(p, r.pts[0], 1)));
    if (!opt) continue;
    found++;
    const leg = opt.legs[1];
    assert.ok(leg.meters > 1200 && leg.meters < 4200, `wrap length ${leg.meters} on ${r.id}`);
    for (let k = 1; k < leg.path.length; k++)
      assert.ok(near(leg.path[k - 1], leg.path[k], 1000), "continuous path on " + r.id);
    checkForward(leg);
    checkOption(opt, o, d);
  }
  assert.ok(found >= 1, "wrap-around option found on " + found + " loops");
});

test("planTrips < 300 ms for 20 random AMB pairs; legs bracket origin/destination", () => {
  const rand = rng(42);
  const pt = () => ({ lat: 6.95 + rand() * 0.2, lng: -73.18 + rand() * 0.13 });
  planTrips(net, pt(), pt(), { now: NOW }); // warm up
  let max = 0, withOptions = 0;
  for (let n = 0; n < 20; n++) {
    const o = pt(), d = pt();
    const t0 = performance.now();
    const res = planTrips(net, o, d, { now: NOW });
    const dt = performance.now() - t0;
    max = Math.max(max, dt);
    assert.ok(dt < 300, `pair ${n} took ${dt.toFixed(0)} ms`);
    assert.ok(res.options.length <= 5);
    assert.ok(res.walkOnly.meters > 0);
    if (res.options.length) withOptions++;
    for (const x of res.options) checkOption(x, o, d);
    for (let k = 1; k < res.options.length; k++) {
      const a = res.options[k - 1], b = res.options[k];
      assert.ok(a.buses < b.buses || (a.buses === b.buses && a.totalMin <= b.totalMin), "sorted");
    }
  }
  console.log(`# max planTrips ${max.toFixed(0)} ms, ${withOptions}/20 pairs had options`);
  assert.ok(withOptions >= 3);
});

test("trips between points near routes are almost always solvable", () => {
  const rand = rng(5);
  const jit = (r) => {
    const st = r.stops[Math.floor(rand() * r.stops.length)];
    return { lat: st.lat + (rand() - 0.5) * 0.006, lng: st.lng + (rand() - 0.5) * 0.006 };
  };
  let ok = 0, max = 0;
  for (let n = 0; n < 40; n++) {
    const o = jit(net.routes[Math.floor(rand() * 45)]), d = jit(net.routes[Math.floor(rand() * 45)]);
    const t0 = performance.now();
    const res = planTrips(net, o, d, { now: NOW });
    max = Math.max(max, performance.now() - t0);
    if (res.options.length) ok++;
    for (const x of res.options) checkOption(x, o, d);
  }
  console.log(`# near-route trips solved ${ok}/40, max ${max.toFixed(0)} ms`);
  assert.ok(ok >= 36);
  assert.ok(max < 300);
});

test("synthetic circular loop: wrap-around and direction are exact", () => {
  const c = { lat: 7.1, lng: -73.12 }, R = 1200;
  const at = (deg) => [c.lat + (R / 110574) * Math.sin((deg * Math.PI) / 180), c.lng + (R / (111320 * Math.cos(c.lat * Math.PI / 180))) * Math.cos((deg * Math.PI) / 180)];
  const coords = [];
  for (let d = 0; d <= 360; d += 2) coords.push(at(d).map((v) => +v.toFixed(5)));
  const loopNet = buildNetwork([{ id: "L", code: "L", name: "Loop", color: "#000", loop: true, freqPeak: 6, freqValley: 10, coords }]);
  const arc = (deg) => (2 * Math.PI * R * deg) / 360;
  const P = (d) => ({ lat: at(d)[0], lng: at(d)[1] });
  // forward over the seam: 300 deg -> 60 deg (120 deg of travel)
  let res = planTrips(loopNet, P(300), P(60), { now: NOW });
  let leg = res.options[0].legs[1];
  assert.equal(res.options[0].buses, 1);
  assert.ok(Math.abs(leg.meters - arc(120)) < 250, `forward over seam ${leg.meters} ~ ${arc(120).toFixed(0)}`);
  assert.ok(leg.path.some((p) => near(p, coords[0], 1)), "crosses the seam");
  for (let k = 1; k < leg.path.length; k++) assert.ok(near(leg.path[k - 1], leg.path[k], 200));
  // reverse: 60 -> 300 must ride the long way (240 deg), never the 120 deg shortcut backwards
  res = planTrips(loopNet, P(60), P(300), { now: NOW });
  leg = res.options[0].legs[1];
  assert.ok(Math.abs(leg.meters - arc(240)) < 250, `reverse ${leg.meters} ~ ${arc(240).toFixed(0)}`);
  // the walking alternative is reported
  assert.ok(res.walkOnly.meters > 0 && res.walkOnly.minutes > 0);
});

test("SITME P16N serves Portal Piedecuesta -> Estación UIS with one bus", () => {
  const o = { lat: 7.0021, lng: -73.0555 }, d = { lat: 7.1372, lng: -73.1222 };
  const res = planTrips(net, o, d, ALL);
  assert.ok(res.options.some((x) => x.buses === 1 && x.legs.some((l) => l.routeId === "P16N" || l.routeId === "P16S")));
});

test("Metrolínea RD27 serves Portal del Valle -> Estación UIS with one bus", () => {
  const o = { lat: 6.9725, lng: -73.0521 }, d = { lat: 7.1372, lng: -73.1222 };
  const res = planTrips(net, o, d, ALL);
  assert.ok(res.options.some((x) => x.buses === 1 && x.legs.some((l) => l.routeId === "RD27")));
});

test("extra routes traced from stops: new lines exist, are marked approximate and 17 / 36 reach the new stops", () => {
  const byId = new Map(data.routes.map((r) => [r.id, r]));
  for (const id of ["F1", "F2", "P1", "P2", "P3", "P8", "P10", "P14", "P18", "P19", "21A", "RD27"]) {
    const r = byId.get(id);
    assert.ok(r, "route " + id + " present");
    assert.ok(r.approx && r.sourceName === "Paradas" && !r.source && r.sourceDate, id + " is marked as traced from its stops");
    assert.ok(r.loop && r.coords.length > 20, id + " is a traced closed loop");
  }
  const closeTo = (r, lat, lng, m) => r.coords.some(([a, b]) => haversine({ lat: a, lng: b }, { lat, lng }) <= m);
  assert.ok(closeTo(byId.get("17"), 7.08089, -73.13477, 60), "17 reaches El Porvenir (Cl 104H x Kr 5)");
  assert.ok(byId.get("17").extNote && !byId.get("17").source);
  assert.ok(closeTo(byId.get("36"), 7.05945, -73.1043, 80) && closeTo(byId.get("36"), 7.0938, -73.10685, 120), "36 reaches Terrarium (Kr 14) and passes Diamante (Kr 32 - Cl 102)");
  assert.ok(byId.get("36").approx && byId.get("36").sourceName === "Paradas", "36 is redrawn from its stops");
  // AMB drawings kept, with stretches adjusted to the stops
  for (const id of ["11", "17", "27", "28", "28A", "41", "50", "51", "52", "54"]) {
    const r = byId.get(id);
    assert.ok(r.approx && r.sourceName === "Ajuste" && r.lengthKm > 0 && /AJUSTE SEGÚN PARADAS/.test(r.itinerary), id + " is marked as adjusted");
  }
  const kx = 111320 * Math.cos((7.1 * Math.PI) / 180), ky = 110574;
  const onRoute = (r, lat, lng, m) => r.coords.some(([a1, b1], i) => {
    const next = r.coords[i + 1];
    if (!next) return false;
    const [ax, ay, bx, by, px, py] = [b1 * kx, a1 * ky, next[1] * kx, next[0] * ky, lng * kx, lat * ky];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    return Math.hypot(ax + t * dx - px, ay + t * dy - py) <= m;
  });
  const stops = [
    ["51", 7.11535, -73.13084, "Kr 9 - Cl 41"], ["51", 7.11363, -73.12709, "Cementerio Central (Cl 45 - Kr 13)"],
    ["50", 7.1367, -73.12259, "Parque Estación UIS"], ["28A", 7.13716, -73.12881, "Universidad Santo Tomás"],
    ["28", 7.11273, -73.13599, "La Joya (Cl 39 - Kr 2)"], ["27", 7.11826, -73.13502, "23 de Junio (Cl 32 - Kr 4)"],
    ["41", 7.12119, -73.13754, "La Feria (Cl 27 - Kr 2)"], ["P14", 7.11885, -73.1115, "Kr 33 - Cl 45"],
    ["P3", 7.13716, -73.12881, "Universidad Santo Tomás"], ["P8", 7.13716, -73.12881, "Universidad Santo Tomás"],
    ["P10", 7.13716, -73.12881, "Universidad Santo Tomás"], ["P16N", 7.11885, -73.1115, "Kr 33 - Cl 45"],
    ["P19", 7.15808, -73.1372, "Hamacas (Kr 11 - Cl 29 N)"], ["54", 6.97468, -73.05019, "Paseo del Puente (Cl 21 - Kr 2)"], ["52", 6.98865, -73.04673, "Plazoleta San Rafael (Cl 8 - Kr 12)"],
  ];
  for (const [id, lat, lng, what] of stops) assert.ok(onRoute(byId.get(id), lat, lng, 30), `${id} passes ${what}`);
  // F1 links Floridablanca and Girón in one bus
  const res = planTrips(net, { lat: 7.0655, lng: -73.0778 }, { lat: 7.0636, lng: -73.1677 }, ALL);
  assert.ok(res.options.some((x) => x.buses === 1 && x.legs.some((l) => l.routeId === "F1" || l.routeId === "F2")), "Floridablanca -> Metro Girón in 1 bus on Flotax");
});
