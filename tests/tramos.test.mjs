import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildNet, checkNet, netToRoute, setDirection, attachPoint, addTramo, cloneNet, netSignature, lengthOf,
} from '../js/tramos.js';

// meters east/north of a point in Bucaramanga -> [lat, lng]
const KX = 111320 * Math.cos((7.1 * Math.PI) / 180);
const m = (x, y) => [7.1 + y / 110574, -73.1 + x / KX];
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('a one-way block loop: every piece runs one way and joins back to the same length', () => {
  const sq = [m(0, 0), m(400, 0), m(400, 400), m(0, 400), m(0, 0)];
  const net = buildNet(sq, { loop: true });
  assert.ok(net.tramos.length >= 8);
  assert.ok(net.tramos.every((t) => t.fwd === 1 && t.bwd === 0));
  assert.ok(checkNet(net).ok);
  const r = netToRoute(net, sq[0]);
  assert.equal(r.loop, true);
  near(lengthOf(r.coords), 1600, 25);
});

test('a street run out and back becomes pieces with both directions', () => {
  // stem 0..600 east, a block loop at the end, back along the stem
  const lol = [m(0, 0), m(600, 0), m(600, 300), m(900, 300), m(900, 0), m(600, 0), m(0, 0)];
  const net = buildNet(lol, { loop: true });
  const both = net.tramos.filter((t) => t.fwd === 1 && t.bwd === 1);
  near(both.reduce((s, t) => s + lengthOf(t.coords), 0), 600, 60);
  assert.ok(checkNet(net).ok);
  near(lengthOf(netToRoute(net, lol[0]).coords), 2400, 40);
});

test('deleting one direction leaves the line cut; giving it back fixes it', () => {
  const lol = [m(0, 0), m(600, 0), m(600, 300), m(900, 300), m(900, 0), m(600, 0), m(0, 0)];
  const net = buildNet(lol, { loop: true });
  const before = netSignature(net);
  const t = net.tramos.find((x) => x.fwd === 1 && x.bwd === 1);
  const ed = cloneNet(net);
  setDirection(ed, t.id, 1, 0);
  const ck = checkNet(ed);
  assert.equal(ck.ok, false);
  assert.equal(ck.problems.length, 2);
  assert.equal(netToRoute(ed, lol[0]), null);
  assert.notEqual(netSignature(ed), before);
  setDirection(ed, t.id, 1, 1);
  assert.ok(checkNet(ed).ok);
  // the original was not touched
  assert.equal(netSignature(net), before);
});

test('deleting a piece both ways removes it', () => {
  const sq = [m(0, 0), m(400, 0), m(400, 400), m(0, 400), m(0, 0)];
  const net = buildNet(sq, { loop: true });
  const n = net.tramos.length;
  setDirection(net, net.tramos[0].id, 0, 0);
  assert.equal(net.tramos.length, n - 1);
  assert.equal(checkNet(net).ok, false);
});

test('a detour drawn from points on the route replaces a deleted piece', () => {
  const sq = [m(0, 0), m(400, 0), m(400, 400), m(0, 400), m(0, 0)];
  const net = buildNet(sq, { loop: true });
  const start = attachPoint(net, m(100, 2), 15);     // cuts the bottom side at x=100
  const end = attachPoint(net, m(300, -3), 15);      // and at x=300
  assert.ok(checkNet(net).ok, 'cutting pieces keeps the line whole');
  // the bottom side between 100 and 300 is wrong: delete it
  const onBottom = (q) => Math.abs((q[0] - 7.1) * 110574) < 2 && (q[1] + 73.1) * KX > 99 && (q[1] + 73.1) * KX < 301;
  for (const t of [...net.tramos]) if (t.coords.every(onBottom)) setDirection(net, t.id, 0, 0);
  assert.equal(checkNet(net).ok, false);
  // the bus goes 100 m south instead
  addTramo(net, start, end, [m(100, 0), m(100, -100), m(300, -100), m(300, 0)], 1, 0);
  const ck = checkNet(net);
  assert.ok(ck.ok, JSON.stringify(ck.problems));
  near(lengthOf(netToRoute(net, sq[0]).coords), 1800, 40);
});

test('a new piece drawn from nowhere stays loose until it is connected', () => {
  const sq = [m(0, 0), m(400, 0), m(400, 400), m(0, 400), m(0, 0)];
  const net = buildNet(sq, { loop: true });
  const a = attachPoint(net, m(1000, 1000), 15);
  const b = attachPoint(net, m(1100, 1000), 15);
  addTramo(net, a, b, [m(1000, 1000), m(1100, 1000)], 1, 1);
  const ck = checkNet(net);
  assert.equal(ck.ok, false);
  assert.equal(ck.parts, 2);
});

test('an out-and-back line (not a loop) stays a path', () => {
  const line = [m(0, 0), m(500, 0), m(500, 500)];
  const net = buildNet(line, { loop: false });
  assert.ok(net.tramos.every((t) => t.fwd === 1 && t.bwd === 1));
  const r = netToRoute(net, line[0]);
  assert.equal(r.loop, false);
  near(lengthOf(r.coords), 1000, 5);
  assert.ok(Math.abs(r.coords[0][0] - line[0][0]) < 1e-5);
});

test('every real route can be cut into pieces and joined back unchanged', () => {
  const data = JSON.parse(readFileSync(new URL('../data/routes.json', import.meta.url), 'utf8'));
  const bad = [];
  for (const r of data.routes) {
    const net = buildNet(r.coords, { loop: !!r.loop });
    const ck = checkNet(net);
    const out = ck.ok ? netToRoute(net, r.coords[0]) : null;
    const closed = r.loop ? [...r.coords, r.coords[0]] : r.coords;
    const ratio = out ? lengthOf(out.coords) / lengthOf(closed) : 0;
    // untouched, the pieces come back in the route's own order (one wrap at most, where the loop closes)
    const backs = out && out.order ? out.order.filter((o, i) => i && o < out.order[i - 1]).length : 0;
    if (backs > 1) bad.push(`${r.code}: order changed ${backs} times`);
    if (!ck.ok || ratio < 0.97 || ratio > 1.03) bad.push(`${r.code}: ok=${ck.ok} parts=${ck.parts} problems=${ck.problems.length} ratio=${ratio.toFixed(3)}`);
  }
  assert.deepEqual(bad, []);
});

test('street corners cut the line into named blocks, also on a street run both ways', () => {
  const lol = [m(0, 0), m(600, 0), m(600, 300), m(900, 300), m(900, 0), m(600, 0), m(0, 0)];
  // corners every 100 m along the stem (a little off the line, like real data), named "C1|K10" ...
  const corners = [1, 2, 3, 4, 5].map((k) => { const q = m(k * 100, 4); return [q[0], q[1], `C${k}|K10`]; });
  const net = buildNet(lol, { loop: true, corners });
  const both = net.tramos.filter((t) => t.fwd === 1 && t.bwd === 1);
  assert.equal(both.length, 6);                       // 0-100, 100-200, ..., 500-600: one block each
  for (const t of both) near(lengthOf(t.coords), 100, 15);
  const named = Object.values(net.labels);
  for (let k = 1; k <= 5; k++) assert.ok(named.includes(`C${k}|K10`));
  assert.ok(checkNet(net).ok);
  near(lengthOf(netToRoute(net, lol[0]).coords), 2400, 40);
  assert.deepEqual(cloneNet(net).labels, net.labels);
});
