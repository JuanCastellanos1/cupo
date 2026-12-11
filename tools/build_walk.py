#!/usr/bin/env python3
"""Build data/walk.json: compact pedestrian graph of the AMB from OpenStreetMap (stdlib only).

  py -3 tools/build_walk.py           # uses data/raw/osm/walk.json (Overpass dump)
  py -3 tools/build_walk.py --fetch   # downloads that dump first from overpass-api.de

Graph: vertices = OSM nodes that end a way or are shared by 2+ ways (intersections);
edges = the way pieces between them (undirected: walking has no one-way streets).
Small disconnected islands are dropped so a point never snaps onto one.

Output (all integers, coordinates in 1e-5 degrees):
  { "v": 1, "source": ..., "generated": ...,
    "nodes": [dlat0, dlng0, dlat1, dlng1, ...],   # delta-coded from the previous node
    "edges": [a, b, len_dm, ...],                   # vertex ids, length in decimeters
    "geom":  [count, dlat, dlng, ...] per edge      # intermediate points, delta-coded from vertex a
  }
"""
import datetime
import json
import math
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "osm" / "walk.json"
OUT = ROOT / "data" / "walk.json"
BBOX = (6.955, -73.195, 7.225, -73.028)  # route bbox + ~1 km
MIN_COMPONENT = 60      # vertices; smaller islands are dropped
SIMPLIFY_M = 4.0
R = 6371008.8

HIGHWAYS = ("footway|path|pedestrian|steps|living_street|residential|unclassified|service|"
            "tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|trunk|trunk_link|"
            "track|corridor|cycleway|road")
QUERY = f"""[out:json][timeout:240];
way["highway"~"^({HIGHWAYS})$"]["foot"!~"^(no|private)$"]["access"!~"^(no|private)$"]["area"!="yes"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
out skel qt;
>;
out skel qt;
"""


def fetch():
    body = urllib.parse.urlencode({"data": QUERY}).encode()
    req = urllib.request.Request("https://overpass-api.de/api/interpreter", data=body,
                                 headers={"User-Agent": "cupo-build/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        RAW.write_bytes(r.read())
    print("downloaded", RAW, RAW.stat().st_size, "bytes")


def hav(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(min(1.0, h)))


def simplify(pts, tol):
    if len(pts) < 3:
        return pts
    k = math.pi / 180 * R
    c = math.cos(math.radians(pts[0][0]))
    xy = [(p[1] * k * c, p[0] * k) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        (x1, y1), (x2, y2) = xy[i], xy[j]
        dx, dy = x2 - x1, y2 - y1
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for m in range(i + 1, j):
            px, py = xy[m]
            t = 0 if L2 == 0 else max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / L2))
            d = math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
            if d > best:
                best, bi = d, m
        if best > tol:
            keep[bi] = True
            stack += [(i, bi), (bi, j)]
    return [p for p, kf in zip(pts, keep) if kf]


def main():
    if "--fetch" in sys.argv or not RAW.exists():
        fetch()
    data = json.loads(RAW.read_text(encoding="utf-8"))
    coord, ways = {}, []
    for el in data["elements"]:
        if el["type"] == "node":
            coord[el["id"]] = (el["lat"], el["lon"])
        elif el["type"] == "way":
            ways.append([n for n in el["nodes"]])
    use = defaultdict(int)
    for w in ways:
        for n in w:
            use[n] += 1
        use[w[0]] += 1
        use[w[-1]] += 1

    # split ways into edges between vertices
    raw_edges = []  # (osm_a, osm_b, [intermediate coords], length_m)
    for w in ways:
        w = [n for n in w if n in coord]
        if len(w) < 2:
            continue
        start = 0
        for i in range(1, len(w)):
            if use[w[i]] >= 2 or i == len(w) - 1:
                seg = [coord[n] for n in w[start:i + 1]]
                length = sum(hav(seg[k], seg[k + 1]) for k in range(len(seg) - 1))
                if w[start] != w[i] and length > 0:
                    raw_edges.append((w[start], w[i], seg, length))
                start = i

    # dedupe parallel edges (keep shortest), connected components
    best = {}
    for e in raw_edges:
        key = (min(e[0], e[1]), max(e[0], e[1]))
        if key not in best or e[3] < best[key][3]:
            best[key] = e
    adj = defaultdict(list)
    for a, b in best:
        adj[a].append(b)
        adj[b].append(a)
    comp, seen = {}, set()
    for s in adj:
        if s in seen:
            continue
        stack, members = [s], []
        seen.add(s)
        while stack:
            u = stack.pop()
            members.append(u)
            for v in adj[u]:
                if v not in seen:
                    seen.add(v)
                    stack.append(v)
        for u in members:
            comp[u] = len(members)
    kept = [e for e in best.values() if comp[e[0]] >= MIN_COMPONENT]

    # vertex ids, sorted spatially so delta coding stays small
    verts = sorted({e[0] for e in kept} | {e[1] for e in kept},
                   key=lambda n: (round(coord[n][0] * 200), coord[n][1]))
    vid = {n: i for i, n in enumerate(verts)}
    q = lambda x: round(x * 1e5)
    nodes, pl, pg = [], 0, 0
    for n in verts:
        la, lo = q(coord[n][0]), q(coord[n][1])
        nodes += [la - pl, lo - pg]
        pl, pg = la, lo
    edges, geom = [], []
    kept.sort(key=lambda e: (vid[e[0]], vid[e[1]]))
    for a, b, seg, length in kept:
        edges += [vid[a], vid[b], max(1, round(length * 10))]
        mid = simplify(seg, SIMPLIFY_M)[1:-1]
        geom.append(len(mid))
        pl, pg = q(seg[0][0]), q(seg[0][1])
        for la, lo in mid:
            la, lo = q(la), q(lo)
            geom += [la - pl, lo - pg]
            pl, pg = la, lo

    out = {
        "v": 1,
        "source": "OpenStreetMap contributors (ODbL), Overpass API",
        "osmTimestamp": data.get("osm3s", {}).get("timestamp_osm_base"),
        "generated": datetime.date.today().isoformat(),
        "nodes": nodes, "edges": edges, "geom": geom,
    }
    OUT.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"ways {len(ways)}  vertices {len(verts)}  edges {len(kept)}  "
          f"dropped edges {len(best) - len(kept)}  -> {OUT} {OUT.stat().st_size} bytes")


if __name__ == "__main__":
    main()
