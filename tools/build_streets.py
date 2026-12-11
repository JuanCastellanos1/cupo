#!/usr/bin/env python3
"""Build data/streets.json: street intersections per municipality (stdlib only).

Inputs  (Overpass dumps, no network needed):
  data/raw/osm/streets.json    highway ways named Calle/Carrera/Transversal/Diagonal/Circunvalar
  data/raw/osm/municipios.json 4 admin relations (outer ways with geometry)

Output: { "<Municipio>": { "C45|K27": [lat, lng] | [[lat, lng], ...], ... } }
  - key = two normalized street keys, sorted alphabetically, joined with "|"
  - street key = type letter (C K T D V) + number + optional suffix, e.g. C45A, K27BIS
  - value = one point [lat, lng] or up to 3 points (>150 m apart) as a list of points
  - coordinates rounded to 5 decimals

Only pairs of DIFFERENT street types are kept (Calle x Carrera, Transversal x Calle, ...):
the address lookup never needs Calle x Calle, and near-misses between parallel
streets of the same type are noise.
"""
import json
import math
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "osm"
OUT = ROOT / "data" / "streets.json"

NEAR_M = 12.0          # near-crossing tolerance
CELL_DEG = 0.0004      # grid cell (~44 m)
SEP_M = 150.0          # min separation between kept points of one pair
MAX_PTS = 3
TARGET_BYTES = 1_500_000

TYPE_LETTER = {"calle": "C", "carrera": "K", "transversal": "T", "diagonal": "D", "circunvalar": "V"}
NAME_RE = re.compile(
    r"^(?:avenida\s+)?(calle|carrera|transversal|diagonal|circunvalar)\s+(\d{1,3})\s*([A-Za-z])?(?:\s+(bis))?(?:\s+([A-Za-z]))?"
    r"(?:\s+(norte|sur|este|oeste|occidente|oriente))?$",
    re.I,
)
DIRECTION = {"norte": "N", "sur": "S", "este": "E", "oriente": "E", "oeste": "O", "occidente": "O"}


def street_key(name):
    m = NAME_RE.match((name or "").strip())
    if not m:
        return None
    typ, num, l1, bis, l2, direction = m.groups()
    suffix = (l1 or "").upper()
    if bis:
        suffix += "BIS"
    if l2:
        suffix += l2.upper()
    if direction:
        suffix += DIRECTION[direction.lower()]
    return f"{TYPE_LETTER[typ.lower()]}{int(num)}{suffix}"


# ---------------------------------------------------------------- geometry helpers
LAT0 = 7.1
KX = 111320.0 * math.cos(math.radians(LAT0))
KY = 110574.0


def to_xy(lat, lon):
    return (lon * KX, lat * KY)


def seg_closest(p1, p2, q1, q2):
    """Closest points between segments p1p2 and q1q2 (planar). Returns (dist, point_on_p, point_on_q)."""
    def sub(a, b):
        return (a[0] - b[0], a[1] - b[1])

    def dot(a, b):
        return a[0] * b[0] + a[1] * b[1]

    d1, d2, r = sub(p2, p1), sub(q2, q1), sub(p1, q1)
    a, e, f = dot(d1, d1), dot(d2, d2), dot(d2, r)
    eps = 1e-12
    if a <= eps and e <= eps:
        s = t = 0.0
    elif a <= eps:
        s, t = 0.0, max(0.0, min(1.0, f / e))
    else:
        c = dot(d1, r)
        if e <= eps:
            t, s = 0.0, max(0.0, min(1.0, -c / a))
        else:
            b = dot(d1, d2)
            den = a * e - b * b
            s = max(0.0, min(1.0, (b * f - c * e) / den)) if den > eps else 0.0
            t = (b * s + f) / e
            if t < 0.0:
                t, s = 0.0, max(0.0, min(1.0, -c / a))
            elif t > 1.0:
                t, s = 1.0, max(0.0, min(1.0, (b - c) / a))
    cp = (p1[0] + d1[0] * s, p1[1] + d1[1] * s)
    cq = (q1[0] + d2[0] * t, q1[1] + d2[1] * t)
    return math.hypot(cp[0] - cq[0], cp[1] - cq[1]), cp, cq


def dist_m(a, b):
    """a, b = (lat, lon)."""
    return math.hypot((a[1] - b[1]) * KX, (a[0] - b[0]) * KY)


# ---------------------------------------------------------------- municipalities
def assemble_rings(ways):
    """Join way geometries (lists of (lon,lat)) into closed rings by matching endpoints."""
    segs = [list(w) for w in ways if len(w) >= 2]
    rings = []
    while segs:
        ring = segs.pop()
        progressed = True
        while progressed and ring[0] != ring[-1]:
            progressed = False
            for i, s in enumerate(segs):
                if s[0] == ring[-1]:
                    ring.extend(s[1:])
                elif s[-1] == ring[-1]:
                    ring.extend(reversed(s[:-1]))
                elif s[-1] == ring[0]:
                    ring[:0] = s[:-1]
                elif s[0] == ring[0]:
                    ring[:0] = list(reversed(s))[:-1]
                else:
                    continue
                segs.pop(i)
                progressed = True
                break
        if len(ring) >= 4 and ring[0] == ring[-1]:
            rings.append(ring)
    return rings


def in_ring(x, y, ring):
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def load_municipios():
    data = json.loads((RAW / "municipios.json").read_text(encoding="utf8"))
    out = {}
    for el in data["elements"]:
        name = el["tags"]["name"]
        ways = []
        for m in el["members"]:
            if m.get("role") == "outer" and m.get("geometry"):
                ways.append([(g["lon"], g["lat"]) for g in m["geometry"]])
        rings = assemble_rings(ways)
        # outer rings only; bbox for fast reject
        out[name] = [(ring, (min(p[0] for p in ring), min(p[1] for p in ring), max(p[0] for p in ring), max(p[1] for p in ring))) for ring in rings]
        print(f"  {name}: {len(rings)} ring(s) from {len(ways)} outer ways")
    return out


def municipality_of(lat, lon, munis):
    for name, rings in munis.items():
        for ring, (x0, y0, x1, y1) in rings:
            if x0 <= lon <= x1 and y0 <= lat <= y1 and in_ring(lon, lat, ring):
                return name
    return None


# ---------------------------------------------------------------- intersections
def pair_key(a, b):
    return "|".join(sorted((a, b)))


def main():
    streets = json.loads((RAW / "streets.json").read_text(encoding="utf8"))["elements"]
    print("loading municipalities")
    munis = load_municipios()

    ways = []  # (key, [(lat, lon), ...])
    skipped = defaultdict(int)
    for el in streets:
        k = street_key(el["tags"].get("name"))
        geom = el.get("geometry") or []
        if not k or len(geom) < 2:
            skipped[re.sub(r"\d+", "N", el["tags"].get("name", "?"))] += 1
            continue
        ways.append((k, [(g["lat"], g["lon"]) for g in geom]))
    print(f"ways parsed: {len(ways)} of {len(streets)}; skipped {sum(skipped.values())}")
    for name, n in sorted(skipped.items(), key=lambda kv: -kv[1])[:8]:
        print(f"    skipped x{n}: {name}")

    # points[pair] = list of (priority, lat, lon); priority 0 = shared node, 1 = near crossing
    points = defaultdict(list)

    # 1. exact shared coordinates
    by_coord = defaultdict(set)
    for k, geom in ways:
        for lat, lon in geom:
            by_coord[(round(lat, 6), round(lon, 6))].add(k)
    exact = 0
    for (lat, lon), keys in by_coord.items():
        if len(keys) < 2:
            continue
        ks = sorted(keys)
        for i in range(len(ks)):
            for j in range(i + 1, len(ks)):
                if ks[i][0] != ks[j][0]:
                    points[pair_key(ks[i], ks[j])].append((0, lat, lon))
                    exact += 1
    print(f"exact shared-node points: {exact}")

    # 2. near crossings through a spatial grid of segments
    grid = defaultdict(list)
    segs = []  # (key, p1_xy, p2_xy, p1_ll, p2_ll)
    margin = NEAR_M / KY
    for k, geom in ways:
        for a, b in zip(geom, geom[1:]):
            idx = len(segs)
            segs.append((k, to_xy(*a), to_xy(*b), a, b))
            la0, la1 = min(a[0], b[0]) - margin, max(a[0], b[0]) + margin
            lo0, lo1 = min(a[1], b[1]) - margin, max(a[1], b[1]) + margin
            for cy in range(int(la0 / CELL_DEG), int(la1 / CELL_DEG) + 1):
                for cx in range(int(lo0 / CELL_DEG), int(lo1 / CELL_DEG) + 1):
                    grid[(cy, cx)].append(idx)
    print(f"segments: {len(segs)}, grid cells: {len(grid)}")
    done = set()
    near = 0
    for cell in grid.values():
        n = len(cell)
        for i in range(n):
            si = segs[cell[i]]
            for j in range(i + 1, n):
                sj = segs[cell[j]]
                if si[0][0] == sj[0][0]:
                    continue  # same street type: ignore
                key = (cell[i], cell[j])
                if key in done:
                    continue
                done.add(key)
                d, cp, cq = seg_closest(si[1], si[2], sj[1], sj[2])
                if d <= NEAR_M:
                    mx, my = (cp[0] + cq[0]) / 2, (cp[1] + cq[1]) / 2
                    points[pair_key(si[0], sj[0])].append((1, round(my / KY, 6), round(mx / KX, 6)))
                    near += 1
    print(f"near-crossing points (<= {NEAR_M:.0f} m): {near}")

    def build(sep_m):
        out = defaultdict(dict)
        total_pts = 0
        outside = 0
        for pk, pts in points.items():
            pts.sort()
            per_muni = defaultdict(list)
            for _, lat, lon in pts:
                m = municipality_of(lat, lon, munis)
                if m is None:
                    outside += 1
                    continue
                kept = per_muni[m]
                if len(kept) < MAX_PTS and all(dist_m((lat, lon), q) > sep_m for q in kept):
                    kept.append((lat, lon))
            for m, kept in per_muni.items():
                vals = [[round(lat, 5), round(lon, 5)] for lat, lon in kept]
                out[m][pk] = vals[0] if len(vals) == 1 else vals
                total_pts += len(vals)
        return out, total_pts, outside

    result, total_pts, outside = build(SEP_M)
    ordered = {m: {k: result[m][k] for k in sorted(result[m])} for m in sorted(result)}
    text = json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode("utf8")) > TARGET_BYTES:
        print(f"WARNING: file larger than target {TARGET_BYTES} bytes")
    OUT.write_text(text, encoding="utf8")
    print(f"points outside the 4 municipalities (dropped): {outside}")
    for m in sorted(ordered):
        print(f"  {m}: {len(ordered[m])} pairs")
    print(f"total pairs: {sum(len(v) for v in ordered.values())}, points: {total_pts}")
    print(f"wrote {OUT} ({len(text.encode('utf8')) / 1e6:.2f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
