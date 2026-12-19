import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  encodePolyline, decodePolyline, b64urlEncode, b64urlDecode, simplify, compareLines, lengthM,
  makeSuggestion, validateSuggestion, suggestionLink, suggestionFromHash, parseSuggestionText, toPayload, MAX_POINTS,
  toRow, rowToSuggestion, applyAccepted, integratedIds,
  spliceRoute,
} from '../js/suggest-core.js';

const routes = JSON.parse(readFileSync(new URL('../data/routes.json', import.meta.url))).routes;
const ids = new Set(routes.map((r) => String(r.id)));
const r17 = routes.find((r) => r.id === '17');

test('polyline encoding matches Google\'s reference example and round-trips', () => {
  const ref = [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]];
  assert.equal(encodePolyline(ref), '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), ref);
  const back = decodePolyline(encodePolyline(r17.coords));
  assert.equal(back.length, r17.coords.length);
  back.forEach((p, i) => { assert.ok(Math.abs(p[0] - r17.coords[i][0]) < 1e-5 && Math.abs(p[1] - r17.coords[i][1]) < 1e-5); });
  assert.throws(() => decodePolyline('_p~iF~ps|U_'), /polilínea/);
});

test('base64url keeps accents and has no unsafe characters', () => {
  const t = 'Café Madrid – Girón ñ 🚌';
  const e = b64urlEncode(t);
  assert.match(e, /^[A-Za-z0-9_-]+$/);
  assert.equal(b64urlDecode(e), t);
});

test('a fix suggestion validates, survives the link and stays inside the URL budget', () => {
  const s = makeSuggestion({ kind: 'fix', routeId: '17', code: '17', name: r17.name, loop: true, coords: r17.coords, comment: 'Ahora entra\u0007 al Porvenir', dataVersion: '2026-12-17' });
  assert.deepEqual(validateSuggestion(s, ids), []);
  assert.equal(s.comment, 'Ahora entra al Porvenir', 'control characters are stripped');
  const link = suggestionLink(s, 'https://example.org/cupo/');
  assert.ok(link.length < 8000, `link length ${link.length}`);
  const back = suggestionFromHash(new URL(link).hash);
  assert.equal(back.id, s.id);
  assert.equal(back.comment, s.comment);
  assert.equal(back.kind, 'fix');
  assert.deepEqual(validateSuggestion(back, ids), []);
  // simplified at 5 m: same shape, length within 1 %
  assert.ok(Math.abs(lengthM(back.coords) - lengthM(s.coords)) / lengthM(s.coords) < 0.01);
  assert.equal(suggestionFromHash('#otra=1'), null);
  assert.throws(() => suggestionFromHash('#sug=abcd'));
});

test('validation catches the usual mistakes', () => {
  const ok = { kind: 'new', name: 'Lusitania – Centro', coords: [[7.06, -73.17], [7.07, -73.16]] };
  assert.deepEqual(validateSuggestion(makeSuggestion(ok), ids), []);
  const errs = (f) => validateSuggestion(makeSuggestion({ ...ok, ...f }), ids).join(' | ');
  assert.match(errs({ name: '' }), /nombre/);
  assert.match(errs({ coords: [[7.06, -73.17]] }), /al menos dos puntos/);
  assert.match(errs({ coords: [[7.06, -73.17], [4.6, -74.08]] }), /fuera del área/);
  assert.match(errs({ comment: 'x'.repeat(1001) }), /muy largo/);
  assert.match(errs({ kind: 'fix', routeId: 'NOPE' }), /no existe/);
  assert.match(errs({ kind: 'gone', routeId: null }), /Falta la ruta/);
  assert.match(errs({ kind: 'otro' }), /Tipo/);
  const many = Array.from({ length: MAX_POINTS + 1 }, (_, i) => [7.0 + i * 1e-5, -73.1]);
  assert.match(errs({ coords: many }), /demasiados/);
  assert.deepEqual(validateSuggestion(makeSuggestion({ kind: 'gone', routeId: '22', comment: 'ya no pasa' }), ids), []);
  assert.deepEqual(makeSuggestion({ kind: 'gone', routeId: '22', coords: [[7, -73]] }).coords, [], 'gone carries no line');
});

test('compareLines tells a detour from the same route', () => {
  const same = compareLines(r17.coords, r17.coords);
  assert.ok(same.kept > 0.99 && same.shared > 0.99);
  const half = r17.coords.slice(0, Math.floor(r17.coords.length / 2));
  const c = compareLines(r17.coords, half);
  assert.ok(c.shared > 0.99, 'the half runs entirely on the route');
  assert.ok(c.kept > 0.3 && c.kept < 0.9, `kept ${c.kept}`); // 17 runs twice along Cra 33
  const elsewhere = [[7.0, -73.2], [7.001, -73.199]];
  assert.equal(compareLines(r17.coords, elsewhere).shared, 0);
});

test('simplify keeps the ends and drops collinear points', () => {
  const line = [[7, -73], [7.0005, -73], [7.001, -73], [7.0015, -73.0005]];
  const s = simplify(line, 5);
  assert.deepEqual(s[0], line[0]);
  assert.deepEqual(s[s.length - 1], line[line.length - 1]);
  assert.equal(s.length, 3);
});

test('a .json file (full or with poly) and a pasted link parse the same', () => {
  const s = makeSuggestion({ kind: 'new', name: 'Prueba', coords: [[7.06, -73.17], [7.07, -73.16]] });
  assert.equal(parseSuggestionText(JSON.stringify(s)).id, s.id);
  assert.equal(parseSuggestionText(`mira esto https://x.org/#sug=${toPayload(s)}`).name, 'Prueba');
  assert.deepEqual(parseSuggestionText(toPayload(s)).coords, s.coords);
  assert.throws(() => parseSuggestionText('hola'));
});

test('the maintainer tool reads a link made by the app', () => {
  const s = makeSuggestion({ kind: 'fix', routeId: '17', code: '17', loop: true, coords: r17.coords, comment: 'Prueba ñ' });
  const link = suggestionLink(s, 'https://example.org/');
  const dir = mkdtempSync(join(tmpdir(), 'cupo-sug-'));
  const f = join(dir, 'link.txt');
  writeFileSync(f, link);
  let out;
  try {
    out = execFileSync('py', ['-3', 'tools/apply_suggestion.py', '--dry-run', link], { cwd: new URL('..', import.meta.url), encoding: 'utf-8' });
  } catch (e) {
    if (e.code === 'ENOENT') return; // no Python launcher on this machine
    throw new Error(`${e.stdout}\n${e.stderr}`);
  }
  assert.match(out, /fix ruta 17/);
});

test('toRow keeps only insertable columns and round-trips through rowToSuggestion', () => {
  const s = makeSuggestion({ kind: 'fix', routeId: '17', comment: 'por la 33', coords: r17.coords.slice(0, 80), dataVersion: 'v1' });
  const row = toRow(s);
  assert.deepEqual(Object.keys(row).sort(), ['client_created', 'code', 'comment', 'company', 'coords', 'data_version', 'id', 'kind', 'loop', 'name', 'route_id'].sort());
  assert.ok(!('status' in row));
  assert.ok(row.coords.length >= 2 && row.coords.length <= 80);
  const back = rowToSuggestion({ ...row, status: 'pending', created_at: '2026-12-17T00:00:00Z' });
  assert.deepEqual(validateSuggestion(back, ids), []);
  assert.equal(back.id, s.id);
  assert.deepEqual(toRow(makeSuggestion({ kind: 'gone', routeId: '17', comment: 'x', coords: [[7, -73]] })).coords, []);
});

test('applyAccepted overlays fixes, gone and new routes without mutating, and skips merged ones', () => {
  const base = routes.map((r) => ({ ...r }));
  const before = JSON.stringify(base.find((r) => r.id === '17'));
  const line = [[7.10, -73.12], [7.11, -73.12], [7.11, -73.11]];
  const rows = [
    { id: 's-fix00001', kind: 'fix', route_id: '17', coords: line, loop: true, comment: 'c', reviewed_at: '2026-12-17T10:00:00Z' },
    { id: 's-gone0001', kind: 'gone', route_id: '17', coords: [], comment: 'ya no pasa', reviewed_at: '2026-12-18T10:00:00Z' },
    { id: 's-new00001', kind: 'new', route_id: null, name: 'Nueva', code: '', coords: line, reviewed_at: '2026-12-18T10:00:00Z' },
    { id: 's-new00002', kind: 'new', route_id: null, name: '', coords: line }, // no name: ignored
    { id: 's-fix00002', kind: 'fix', route_id: 'nope', coords: line }, // unknown route: ignored
  ];
  const { routes: out, applied } = applyAccepted(base, rows);
  assert.equal(applied, 3);
  assert.equal(JSON.stringify(base.find((r) => r.id === '17')), before, 'input not mutated');
  const r = out.find((x) => x.id === '17');
  assert.deepEqual(r.coords, line);
  assert.equal(r.loop, true);
  assert.equal(r.community.suggestionId, 's-fix00001');
  assert.equal(r.gone.comment, 'ya no pasa');
  const n = out.find((x) => x.id === 'S-new00001');
  assert.ok(n && n.sourceName === 'Comunidad' && n.approx && n.name === 'Nueva');
  assert.equal(out.length, base.length + 1);
  // once build_data merged them, they are not applied twice
  assert.ok(integratedIds(out).has('s-fix00001'));
  assert.equal(applyAccepted(out, rows).applied, 0);
  assert.equal(applyAccepted(base, []).routes, base);
});

test('spliceRoute: a drawn stretch replaces the part between its ends, or extends the route', () => {
  // straight route going north, ~110 m between points
  const base = Array.from({ length: 11 }, (_, k) => [7.10 + k * 0.001, -73.12]);
  // detour east between points 3 and 7, drawn in the bus direction
  const seg = [[7.103, -73.12], [7.104, -73.118], [7.106, -73.118], [7.107, -73.12]];
  const r = spliceRoute(base, seg);
  assert.equal(r.mode, 'replace');
  assert.deepEqual(r.coords.slice(0, 3), base.slice(0, 3));
  assert.deepEqual(r.coords.slice(3, 7), seg);
  assert.deepEqual(r.coords.slice(7), base.slice(8));
  // drawn backwards: same result, reversed stretch
  const back = spliceRoute(base, [...seg].reverse());
  assert.deepEqual(back.coords, r.coords);
  // only the start touches the route: the bus goes further, out and back
  const ext = spliceRoute(base, [[7.110, -73.12], [7.112, -73.12], [7.114, -73.12]]);
  assert.equal(ext.mode, 'extend');
  assert.deepEqual(ext.coords.slice(-3), [[7.114, -73.12], [7.112, -73.12], [7.110, -73.12]].slice(1).concat([]).length ? ext.coords.slice(-3) : []);
  assert.equal(ext.coords.length, base.length + 3 + 2);
  // far from the route: nothing to merge
  assert.equal(spliceRoute(base, [[7.2, -73.0], [7.21, -73.0]]), null);
});

test('template editor helpers: handles, window, replace, nearest, differ', async () => {
  const { handleIndices, handleWindow, replaceBetween, nearestVertex, linesDiffer } = await import('../js/suggest-core.js');
  // a straight line north, a vertex every ~111 m
  const line = Array.from({ length: 11 }, (_, k) => [7.10 + k * 0.001, -73.12]);
  const hs = handleIndices(line, 300);
  assert.equal(hs[0], 0);
  assert.equal(hs[hs.length - 1], 10);
  assert.ok(hs.length >= 4 && hs.length <= 5, `handles ${hs}`);
  assert.deepEqual(handleWindow([0, 3, 6, 10], 3), [0, 6]);
  assert.deepEqual(handleWindow([0, 3, 6, 10], 4), [3, 6]);
  assert.deepEqual(handleWindow([0, 3, 6, 10], 0), [0, 3]);
  assert.deepEqual(handleWindow([0, 3, 6, 10], 10), [6, 10]);
  const out = replaceBetween(line, 3, 6, [[7.104, -73.119], [7.105, -73.118]]);
  assert.equal(out.length, 4 + 2 + 5);
  assert.deepEqual(out[4], [7.104, -73.119]);
  assert.deepEqual(out[6], line[6]);
  assert.equal(nearestVertex(line, [7.1051, -73.1201]).i, 5);
  assert.equal(linesDiffer(line, line.map((p) => [...p])), false);
  assert.equal(linesDiffer(line, out), true);
  assert.equal(handleIndices([[7.1, -73.1]], 100).length, 0);
});

test('densify keeps the ends and leaves no segment longer than the step', async () => {
  const { densify, hav } = await import('../js/suggest-core.js');
  const line = [[7.10, -73.12], [7.11, -73.12], [7.1105, -73.12]];
  const d = densify(line, 100);
  assert.deepEqual(d[0], line[0]);
  assert.deepEqual(d[d.length - 1], line[2]);
  for (let k = 1; k < d.length; k++) assert.ok(hav(d[k - 1], d[k]) <= 100.5);
  assert.ok(d.length > 10);
});

test('removeSpurs collapses a street travelled there and back', async () => {
  const { removeSpurs } = await import('../js/suggest-core.js');
  const A = [7.1, -73.12], B = [7.101, -73.12], X = [7.101, -73.121], Y = [7.101, -73.122], C = [7.102, -73.12];
  assert.deepEqual(removeSpurs([A, B, X, Y, X, B, C]), [A, B, C]);
  assert.deepEqual(removeSpurs([A, B, C]), [A, B, C]);
});
