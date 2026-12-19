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
