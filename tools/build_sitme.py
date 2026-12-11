#!/usr/bin/env python3
"""Trace SITME routes (no official geometry published) over the OSM road network (stdlib only).

  py -3 tools/build_sitme.py           # uses data/raw/osm/drive.json
  py -3 tools/build_sitme.py --fetch   # downloads that dump first from overpass-api.de

Input : data/raw/sitme.json (route metadata + ordered waypoints taken from the published itinerary)
Output: data/raw/sitme_traces.json  { id: [[lat, lng], ...] }  (consumed by tools/build_data.py)

Each pair of consecutive waypoints is joined with the cheapest drivable path, respecting one-way
streets (bus exemptions honoured) and preferring main roads. Each waypoint snaps to one of its
nearest graph nodes, chosen to minimise the path cost (avoids snapping onto the wrong carriageway).
The result is an approximation: the app labels these routes "trazado aproximado".
"""
import heapq
import json
import math
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
DRIVE = RAW / "osm" / "drive.json"
SPEC = RAW / "sitme.json"
OUT = RAW / "sitme_traces.json"
BBOX = (6.955, -73.195, 7.225, -73.028)
R = 6371008.8
SNAP_K = 6          # candidate nodes per waypoint
SNAP_MAX_M = 250

HIGHWAYS = ("motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|"
            "tertiary|tertiary_link|unclassified|residential|living_street|busway|bus_guideway|road|service")
QUERY = f"""[out:json][timeout:240];
way["highway"~"^({HIGHWAYS})$"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
out geom tags qt;
"""
CLASS_COST = {
    "motorway": 1.0, "motorway_link": 1.1, "trunk": 1.0, "trunk_link": 1.1, "primary": 1.0, "primary_link": 1.1,
    "secondary": 1.1, "secondary_link": 1.2, "tertiary": 1.25, "tertiary_link": 1.3, "busway": 0.95,
    "bus_guideway": 0.95, "unclassified": 2.5, "road": 2.5, "residential": 3.0, "living_street": 5.0,
    "service": 5.0,
}


def fetch():
    body = urllib.parse.urlencode({"data": QUERY}).encode()
    req = urllib.request.Request("https://overpass-api.de/api/interpreter", data=body,
                                 headers={"User-Agent": "cupo-build/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        DRIVE.write_bytes(r.read())


def hav(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(min(1.0, h)))


def build_graph():
    data = json.loads(DRIVE.read_text(encoding="utf-8"))
    ids, pts = {}, []
    adj = defaultdict(list)  # u -> [(v, cost, meters)]

    def nid(p):
        k = (round(p["lat"], 7), round(p["lon"], 7))
        if k not in ids:
            ids[k] = len(pts)
            pts.append(k)
        return ids[k]

    for w in data["elements"]:
        t = w.get("tags", {})
        g = w.get("geometry") or []
        if len(g) < 2:
            continue
        if t.get("access") in ("no", "private") and t.get("bus") not in ("yes", "designated") and t.get("psv") not in ("yes", "designated"):
            continue
        ow = t.get("oneway", "no")
        if t.get("junction") in ("roundabout", "circular") and ow == "no":
            ow = "yes"
        if t.get("oneway:bus") == "no" or t.get("oneway:psv") == "no":
            ow = "no"
        f = CLASS_COST.get(t.get("highway"), 2.0)
        seq = [nid(p) for p in g]
        for a, b in zip(seq, seq[1:]):
            m = hav(pts[a], pts[b])
            if ow in ("yes", "1", "true"):
                adj[a].append((b, m * f, m))
            elif ow == "-1":
                adj[b].append((a, m * f, m))
            else:
                adj[a].append((b, m * f, m))
                adj[b].append((a, m * f, m))
    return pts, adj


def largest_scc(n, adj):
    """Nodes of the largest strongly connected component (iterative Kosaraju), so a waypoint
    never snaps onto a dead-end piece of one-way streets the bus could not leave."""
    order, seen = [], [False] * n
    for s0 in range(n):
        if seen[s0]:
            continue
        seen[s0] = True
        stack = [(s0, iter(adj[s0]))]
        while stack:
            u, it = stack[-1]
            nxt = next(it, None)
            if nxt is None:
                stack.pop()
                order.append(u)
            elif not seen[nxt[0]]:
                seen[nxt[0]] = True
                stack.append((nxt[0], iter(adj[nxt[0]])))
    radj = defaultdict(list)
    for u in range(n):
        for v, _, _ in adj[u]:
            radj[v].append(u)
    comp, best, cnt = [-1] * n, None, 0
    for s0 in reversed(order):
        if comp[s0] != -1:
            continue
        members, stack = [s0], [s0]
        comp[s0] = cnt
        while stack:
            u = stack.pop()
            for v in radj[u]:
                if comp[v] == -1:
                    comp[v] = cnt
                    members.append(v)
                    stack.append(v)
        if best is None or len(members) > len(best):
            best = members
        cnt += 1
    return set(best)


def grid_index(pts, keep, cell=0.002):
    grid = defaultdict(list)
    for i, (la, lo) in enumerate(pts):
        if i in keep:
            grid[(int(la / cell), int(lo / cell))].append(i)
    return grid, cell


def nearest(pts, grid, cell, p, k):
    cx, cy = int(p[0] / cell), int(p[1] / cell)
    cand = []
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for i in grid.get((cx + dx, cy + dy), ()):
                cand.append((hav(p, pts[i]), i))
    cand.sort()
    return [(d, i) for d, i in cand[:k] if d <= SNAP_MAX_M]


def dijkstra(adj, sources, targets, limit=60000):
    """Multi-source Dijkstra. sources: {node: (cost, path_so_far)}.
    Returns {target: (cost, path)} for every reachable target."""
    dist, prev, h = {}, {}, []
    for n, (c, *_r) in sources.items():
        dist[n] = c
        prev[n] = None
        heapq.heappush(h, (c, n))
    found, left = {}, set(targets)
    limit += min(v[0] for v in sources.values())  # limit is per leg, not for the whole route
    while h and left:
        d, u = heapq.heappop(h)
        if d > dist.get(u, math.inf):
            continue
        if u in left:
            left.discard(u)
            chain = [u]
            while prev[chain[-1]] is not None:
                chain.append(prev[chain[-1]])
            chain.reverse()
            root = chain[0]
            p0, m0 = sources[root][1], sources[root][2]
            path = p0 + chain[1:]
            found[u] = (d, path, m0 + [len(path) - 1])
        if d > limit:
            break
        for v, c, _ in adj[u]:
            nd = d + c
            if nd < dist.get(v, math.inf):
                dist[v] = nd
                prev[v] = u
                heapq.heappush(h, (nd, v))
    return found


def resolve(wp, streets):
    name, ref = wp
    if isinstance(ref, str):
        muni, key = ref.split(":", 1)
        v = streets[muni][key]
        return tuple(v if isinstance(v[0], (int, float)) else v[0])
    return tuple(ref)


def main():
    if "--fetch" in sys.argv or not DRIVE.exists():
        fetch()
    pts, adj = build_graph()
    keep = largest_scc(len(pts), adj)
    print(f"graph: {len(pts)} nodes, largest strongly connected component {len(keep)}")
    grid, cell = grid_index(pts, keep, 0.002)
    streets = json.loads((ROOT / "data" / "streets.json").read_text(encoding="utf-8"))
    spec = json.loads(SPEC.read_text(encoding="utf-8"))
    out = {}
    for r in spec["routes"]:
        wps = [(w[0], resolve(w, streets)) for w in r["waypoints"]]
        # Viterbi over snap candidates: keep the best path ending at each candidate of the
        # current waypoint, so a bad snap (wrong carriageway) can be corrected by the next leg.
        first = nearest(pts, grid, cell, wps[0][1], SNAP_K)
        if not first:
            raise SystemExit(f"{r['id']}: no road near {wps[0][0]}")
        states = {i: (d * 3, [i], [0]) for d, i in first}
        for k in range(1, len(wps)):
            nb, pb = wps[k]
            cands = nearest(pts, grid, cell, pb, SNAP_K)
            if not cands:
                raise SystemExit(f"{r['id']}: no road near {nb}")
            found = dijkstra(adj, states, {i for _, i in cands})
            pen = {i: d * 3 for d, i in cands}
            states = {t: (c + pen[t], path, marks) for t, (c, path, marks) in found.items()}
            if not states:
                raise SystemExit(f"{r['id']}: no drivable path {wps[k-1][0]} -> {nb}")
        cost, path, marks = min(states.values(), key=lambda v: v[0])
        seg = [pts[i] for i in path]
        coords = [[round(a, 5), round(b, 5)] for a, b in seg]
        total = sum(hav(seg[i], seg[i + 1]) for i in range(len(seg) - 1))
        for k in range(1, len(wps)):
            a, b = marks[k - 1], marks[k]
            leg = sum(hav(seg[i], seg[i + 1]) for i in range(a, b))
            straight = hav(wps[k - 1][1], wps[k][1])
            flag = "  <-- revisar" if straight > 300 and leg > 2.2 * straight else ""
            print(f"  {r['id']}: {wps[k-1][0]} -> {wps[k][0]}: {leg/1000:.2f} km (recta {straight/1000:.2f}){flag}")
        out[r["id"]] = coords
        print(f"{r['id']}: {len(coords)} puntos, {total/1000:.1f} km")
    OUT.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print("->", OUT)


if __name__ == "__main__":
    main()
