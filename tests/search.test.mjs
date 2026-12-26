import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { routeMatches, routeRank } from "../js/places.js";

const data = JSON.parse(readFileSync(new URL("../data/routes.json", import.meta.url), "utf8"));
const find = (q) => data.routes.filter((r) => routeMatches(r, q)).map((r) => r.id);

test("route search ignores spaces in the code", () => {
  assert.ok(find("28A").includes("28A"), "28A finds the route coded '28 A'");
  assert.ok(find("28 a").includes("28A"));
  assert.ok(find("21 a").includes("21A"), "'21 a' finds the route coded '21A'");
  assert.ok(find("p16").includes("P16N") && find("p16").includes("P16S"));
  assert.ok(!find("28A").includes("28"), "28A does not list route 28");
});

test("route search still matches names and empty query lists all", () => {
  assert.equal(find("").length, data.routes.length);
  assert.ok(find("cumbre").includes("28A"));
  assert.equal(find("zzzz").length, 0);
});

test("routeRank puts the exact code first, then codes that start with the query", () => {
  const r = (code) => ({ code });
  assert.equal(routeRank(r("33"), "33"), 0);
  assert.equal(routeRank(r("33A"), "33"), 1);
  assert.equal(routeRank(r("1"), "33"), 2);
  assert.equal(routeRank(r("RD27"), "rd 27"), 0);
  assert.equal(routeRank(r("28A"), ""), 2);
});

test("a route number shows that route alone; routes that only mention it come apart", async () => {
  const { routeResults } = await import("../js/places.js");
  const r33 = routeResults(data.routes, "33");
  assert.deepEqual(r33.byCode.map((r) => r.code), ["33"]);
  assert.ok(r33.byText.length > 0 && r33.byText.every((r) => r.code !== "33"));
  assert.deepEqual(routeResults(data.routes, "28 a").byCode.map((r) => r.id), ["28A"]);
  assert.ok(routeResults(data.routes, "p16").byCode.length >= 2);
  // words are not route numbers: everything that matches, in one group
  const cumbre = routeResults(data.routes, "cumbre");
  assert.equal(cumbre.byCode.length, 0);
  assert.ok(cumbre.byText.some((r) => r.id === "28A"));
  // a number that is no route code: the text matches
  const k500 = routeResults(data.routes, "999");
  assert.equal(k500.byCode.length, 0);
});

// ---------------------------------------------------------------- places index
const { decodePlaces, searchLocal, mergeResults, editDistance } = await import("../js/localsearch.js");
const places = decodePlaces(JSON.parse(readFileSync(new URL("../data/places.json", import.meta.url), "utf8")));
const names = (q, opts) => searchLocal(places, q, opts).map((p) => p.name);
const CABECERA = { lat: 7.118, lng: -73.11 };

test("places: names, kinds of place, barrios and typos", () => {
  assert.ok(places.length > 3500);
  assert.ok(names("exito").filter((n) => /xito/.test(n)).length >= 5);
  assert.ok(names("drogueria", { bias: CABECERA }).length >= 20);
  assert.ok(names("clnica chicamocha").some((n) => /Chicamocha/.test(n)), "typo");
  assert.ok(names("colejio santander").includes("Colegio Santander"), "typo");
  assert.equal(names("provenza")[0], "Provenza");
  for (const q of ["quinta etapa", "5 etapa"]) assert.ok(names(q).some((n) => /V etapa/i.test(n)), q);
  assert.deepEqual(names("zzzzqqq"), []);
  assert.deepEqual(names("a"), []);
});

test("places: near ones first when you ask for a kind of place", () => {
  const near = searchLocal(places, "cajero", { bias: CABECERA, limit: 5 });
  assert.equal(near.length, 5);
  for (const p of near) assert.ok(Math.hypot(p.lat - CABECERA.lat, p.lng - CABECERA.lng) < 0.03, p.sub);
});

test("merged results drop the same place seen twice, not another branch", () => {
  const a = { name: "Éxito", lat: 7.1, lng: -73.1 };
  assert.equal(mergeResults([a], [{ ...a, name: "exito", lat: 7.1005 }, { ...a, lat: 7.12 }]).length, 2);
  assert.equal(editDistance("clinica", "clnica", 1), 1);
  assert.equal(editDistance("colegio", "coelgio", 1), 1);
  assert.equal(editDistance("casa", "perro", 1), 2);
});
