import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { busFare, tripCost, fmtCop, clockMin, serviceAt, offHours } from "../js/fares.js";
import { walkNotes, tripHash, tripFromHash } from "../js/trip.js";

const load = (f) => JSON.parse(readFileSync(new URL("../data/" + f, import.meta.url), "utf8"));
const fares = load("fares.json");
const byId = new Map(load("routes.json").routes.map((r) => [r.id, r]));
const routeOf = (id) => byId.get(id);
const bus = (routeId, waitMinutes = 5, minutes = 20) => ({ type: "bus", routeId, waitMinutes, minutes });
const walk = (minutes = 5) => ({ type: "walk", minutes });
const at = (h, m = 0) => new Date(2026, 0, 12, h, m);

test("fare table: real routes only, no route in both lists", () => {
  for (const id of [...fares.longRoutes, ...fares.shortRoutes, ...fares.longSitme]) assert.ok(byId.has(id), id);
  assert.equal(new Set([...fares.longRoutes, ...fares.shortRoutes]).size, fares.longRoutes.length + fares.shortRoutes.length);
  assert.ok(fares.short < fares.long);
});

test("fares: short, long and unconfirmed routes", () => {
  assert.deepEqual(busFare(fares, routeOf("7")), { value: 3000, sure: true });
  assert.deepEqual(busFare(fares, routeOf("51")), { value: 3600, sure: true });
  assert.deepEqual(busFare(fares, routeOf("P16N")), { value: 3600, sure: false });
  assert.deepEqual(busFare(fares, routeOf("55")), { value: 3000, sure: false });
  assert.equal(busFare(null, routeOf("7")), null);
});

test("every bus of the trip is paid; walking is free; SITME transfers are flagged", () => {
  const c = tripCost(fares, { legs: [walk(), bus("7"), walk(), bus("51"), walk()] }, routeOf);
  assert.equal(c.total, 6600);
  assert.ok(c.sure && !c.sitmeTransfer);
  assert.ok(tripCost(fares, { legs: [bus("P1"), walk(), bus("P3")] }, routeOf).sitmeTransfer);
  assert.equal(tripCost(fares, { legs: [walk()] }, routeOf).total, 0);
  assert.equal(fmtCop(3000), "$3.000");
  assert.equal(fmtCop(600), "$600");
  assert.equal(fmtCop(1234567), "$1.234.567");
});

test("service hours", () => {
  assert.equal(clockMin("5:00 AM"), 300);
  assert.equal(clockMin("12:15 AM"), 15);
  assert.equal(clockMin("12:15 PM"), 735);
  assert.equal(clockMin(null), null);
  const r7 = routeOf("7"); // 4:50 AM - 8:30 PM
  assert.equal(serviceAt(r7, at(10)), "ok");
  assert.equal(serviceAt(r7, at(3)), "early");
  assert.equal(serviceAt(r7, at(20, 50)), "ok");
  assert.equal(serviceAt(r7, at(22)), "late");
  assert.equal(serviceAt(routeOf("21A"), at(3)), "ok", "no schedule published: no warning");
  // the second bus stops running while you ride the first
  const trip = { legs: [walk(), bus("30", 5, 60), walk(), bus("7"), walk()] };
  assert.equal(offHours(trip, routeOf, at(12)), null);
  assert.deepEqual(offHours(trip, routeOf, at(20, 15)), { routeId: "7", state: "late" });
});

test("walk notes say what matters", () => {
  const icons = walkNotes({ parts: [{ kind: "r", meters: 200 }, { kind: "b", meters: 60 }, { kind: "f", meters: 90 }] }).map((n) => n.icon);
  assert.deepEqual(icons, ["bridge", "alert"]);
  assert.deepEqual(walkNotes({ parts: [{ kind: "r", meters: 200 }] }), []);
  assert.equal(walkNotes({ estimated: true }).length, 1);
});

test("a shared trip survives the round trip, and junk is ignored", () => {
  const o = { lat: 7.1409, lng: -73.1199, label: "UIS; sede, principal" }, d = { lat: 7.0626, lng: -73.0859, label: "Parque" };
  assert.deepEqual(tripFromHash(tripHash(o, d)), { origin: o, dest: d });
  for (const bad of ["", "#sug=abc", "#viaje=", "#viaje=a,b,c;1,2,x", "#viaje=95,0,x;1,2,y"]) assert.equal(tripFromHash(bad), null);
});
