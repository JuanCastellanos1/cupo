import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAddress, lookupAddress, looksLikeAddress, distMeters } from "../js/address.js";

const streets = JSON.parse(readFileSync(new URL("../data/streets.json", import.meta.url), "utf8"));
const pt = (v) => ({ lat: v[0], lng: v[1] });
const first = (v) => (Array.isArray(v[0]) ? v[0] : v);

test("parser: calle with # and dash", () => {
  for (const q of ["calle 45 # 27-10", "Calle 45 #27-10", "cl 45 27 10", "cll 45 #27-10", "clle 45 No. 27 - 10", "CL 45 N 27-10"]) {
    const p = parseAddress(q);
    assert.ok(p, q);
    assert.equal(p.main, "C45", q);
    assert.deepEqual([p.cross.num, p.house], ["27", 10], q);
  }
});

test("parser: carrera, transversal, diagonal abbreviations", () => {
  const cra = parseAddress("cra 33 # 48-20");
  assert.deepEqual([cra.main, cra.cross.num, cra.house], ["K33", "48", 20]);
  const kr = parseAddress("kr 27 n 45-10");
  assert.deepEqual([kr.main, kr.cross.num, kr.house], ["K27", "45", 10]);
  const c = parseAddress("carrera 27 no. 45 - 10");
  assert.deepEqual([c.main, c.cross.num, c.house], ["K27", "45", 10]);
  const tv = parseAddress("tv 93 # 25-30");
  assert.deepEqual([tv.type, tv.main, tv.cross.num, tv.house], ["T", "T93", "25", 30]);
  const dg = parseAddress("dg 105 # 10-20");
  assert.deepEqual([dg.type, dg.main, dg.cross.num, dg.house], ["D", "D105", "10", 20]);
  assert.equal(parseAddress("ak 15 # 100-20").main, "K15");
  assert.equal(parseAddress("ac 45 # 27-10").main, "C45");
});

test("parser: avenida prefix, suffixes, bis", () => {
  assert.equal(parseAddress("av calle 45 # 27-10").main, "C45");
  assert.equal(parseAddress("avenida carrera 27 # 45-10").main, "K27");
  assert.equal(parseAddress("calle 45A # 27-10").main, "C45A");
  assert.equal(parseAddress("calle 45 a # 27-10").main, "C45A");
  assert.equal(parseAddress("carrera 27 bis # 45-10").main, "K27BIS");
  assert.equal(parseAddress("carrera 27 # 45a-10").cross.suffix, "A");
});

test("parser: crossing and street-only", () => {
  const p = parseAddress("calle 45 con carrera 27");
  assert.deepEqual([p.main, p.cross.num, p.cross.type, p.house], ["C45", "27", "K", null]);
  const y = parseAddress("calle 45 y carrera 27");
  assert.deepEqual([y.main, y.cross.num, y.cross.type], ["C45", "27", "K"]);
  const s = parseAddress("calle 45");
  assert.deepEqual([s.main, s.cross, s.house], ["C45", null, null]);
  assert.equal(parseAddress("cra 27 floridablanca").cross, null);
  assert.equal(parseAddress("calle 45 # 27-10 giron").muni, "Girón");
});

test("parser: garbage returns null", () => {
  for (const q of ["", "   ", "panaderia", "clinica foscal", "calle", "carrera sin numero", "asdf 1234", "45 # 27-10", null, undefined]) {
    assert.equal(parseAddress(q), null, String(q));
    assert.equal(looksLikeAddress(q), false, String(q));
  }
  assert.equal(looksLikeAddress("cl 45"), true);
});

test("lookup: Calle 45 # 27-10 is in Bucaramanga near the C45|K27 corner", () => {
  const corner = pt(first(streets.Bucaramanga["C45|K27"]));
  const res = lookupAddress(streets, parseAddress("Calle 45 # 27-10"));
  assert.ok(res.length >= 1 && res.length <= 4);
  assert.equal(res[0].sub, "Bucaramanga");
  assert.equal(res[0].kind, "address");
  assert.equal(res[0].label, "Calle 45 # 27-10");
  assert.ok(distMeters(res[0], corner) < 200, "distance " + distMeters(res[0], corner));
  assert.ok(distMeters(res[0], corner) > 1, "interpolated away from the corner");
});

test("lookup: crossing without house number returns the corner", () => {
  const corner = pt(first(streets.Bucaramanga["C45|K27"]));
  const res = lookupAddress(streets, parseAddress("calle 45 con carrera 27"));
  assert.equal(res[0].label, "Calle 45 con Carrera 27");
  assert.ok(distMeters(res[0], corner) < 1);
});

test("lookup: carrera 33 # 48-20 is in Bucaramanga", () => {
  const res = lookupAddress(streets, parseAddress("carrera 33 # 48-20"));
  assert.ok(res.length >= 1);
  assert.equal(res[0].sub, "Bucaramanga");
});

test("lookup: Floridablanca pair from data", () => {
  // C200|K20 only exists in Floridablanca (verified in data/streets.json)
  assert.ok(streets.Floridablanca["C200|K20"]);
  assert.ok(!streets.Bucaramanga["C200|K20"]);
  const res = lookupAddress(streets, parseAddress("calle 200 # 20-15"));
  assert.ok(res.length >= 1);
  assert.equal(res[0].sub, "Floridablanca");
  assert.ok(res[0].lat > 7.0 && res[0].lat < 7.1);
});

test("lookup: transversal tries calle and carrera; unknown streets return []", () => {
  const res = lookupAddress(streets, parseAddress("tv 93 # 25-30"));
  assert.ok(Array.isArray(res) && res.length <= 4);
  assert.deepEqual(lookupAddress(streets, parseAddress("calle 999 # 999-10")), []);
  assert.deepEqual(lookupAddress(streets, parseAddress("calle 45")), []);
  assert.deepEqual(lookupAddress(streets, null), []);
});

test("directional: parser (words, abbreviations, cross direction)", () => {
  const a = parseAddress("calle 10 norte # 22-10");
  assert.deepEqual([a.main, a.dir, a.cross.num, a.cross.dir, a.house], ["C10N", "N", "22", "", 10]);
  assert.equal(parseAddress("cl 10n # 22-10").main, "C10N");
  assert.equal(parseAddress("cl 10 nte # 22-10").main, "C10N");
  assert.equal(parseAddress("calle 5 sur # 20-15").main, "C5S");
  assert.equal(parseAddress("carrera 27 oeste # 59-10").main, "K27O");
  assert.equal(parseAddress("cra 27 occ # 59-10").main, "K27O");
  assert.equal(parseAddress("kr 27 oe # 59-10").main, "K27O");
  assert.equal(parseAddress("carrera 8 este # 20-15").main, "K8E");
  assert.equal(parseAddress("cra 8 oriente # 20-15").main, "K8E");
  assert.equal(parseAddress("cra 8 or # 20-15").main, "K8E");
  assert.equal(parseAddress("calle 45a norte # 27-10").main, "C45AN");
  const c = parseAddress("calle 10 norte # 20 norte - 10");
  assert.deepEqual([c.main, c.cross.num, c.cross.dir, c.house], ["C10N", "20", "N", 10]);
  const x = parseAddress("calle 10 norte con carrera 22");
  assert.deepEqual([x.main, x.cross.type, x.cross.num], ["C10N", "K", "22"]);
  assert.equal(parseAddress("calle 45 # 27-10").dir, "");
});

test("directional: Calle 10 Norte resolves to real pair C10N|K22", () => {
  assert.ok(streets.Bucaramanga["C10N|K22"]);
  const corner = pt(first(streets.Bucaramanga["C10N|K22"]));
  for (const q of ["calle 10 norte # 22-10", "cl 10n # 22-10"]) {
    const res = lookupAddress(streets, parseAddress(q));
    assert.ok(res.length >= 1, q);
    assert.equal(res[0].label, "Calle 10 Norte # 22-10");
    assert.equal(res[0].sub, "Bucaramanga");
    assert.ok(distMeters(res[0], corner) < 200);
  }
  const x = lookupAddress(streets, parseAddress("calle 10 norte con carrera 22"));
  assert.equal(x[0].label, "Calle 10 Norte con Carrera 22");
});

test("directional: no direction typed falls back to directional variants", () => {
  assert.ok(streets.Bucaramanga["C12N|K13"] && !streets.Bucaramanga["C12|K13"]);
  const res = lookupAddress(streets, parseAddress("calle 12 # 13-10"));
  assert.ok(res.length >= 1);
  assert.equal(res[0].label, "Calle 12 Norte # 13-10");
  // plain key matches: no directional variants are added
  const plain = lookupAddress(streets, parseAddress("calle 10 # 22-10"));
  assert.equal(plain[0].label, "Calle 10 # 22-10");
});

test("directional: carrera 27 oeste and cross direction", () => {
  assert.ok(streets.Bucaramanga["C59|K27O"]);
  const res = lookupAddress(streets, parseAddress("carrera 27 oeste # 59-10"));
  assert.equal(res[0].label, "Carrera 27 Oeste # 59-10");
  assert.ok(streets.Bucaramanga["C10N|K20N"]);
  const c = lookupAddress(streets, parseAddress("calle 10 norte # 20 norte-10"));
  assert.equal(c[0].label, "Calle 10 Norte # 20 Norte-10");
  const corner = pt(first(streets.Bucaramanga["C10N|K20N"]));
  assert.ok(distMeters(c[0], corner) < 200);
});
