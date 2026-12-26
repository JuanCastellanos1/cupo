#!/usr/bin/env python3
"""Build data/walk.json: compact pedestrian graph of the AMB from OpenStreetMap (stdlib only).

  py -3 tools/build_walk.py           # uses data/raw/osm/walk.json (Overpass dump)
  py -3 tools/build_walk.py --fetch   # downloads that dump first from overpass-api.de

Graph: vertices = OSM nodes that end a way or are shared by 2+ ways (intersections);
edges = the way pieces between them (undirected: walking has no one-way streets).

Every edge carries a kind, so walks use footbridges and avoid what cannot be walked:
  r street   p footway/pedestrian   c marked crossing   b footbridge   u pedestrian underpass
  s steps    t unpaved trail        g next to a gate that may be closed
  f shoulder of a one-way fast road (vertex a -> b is the direction of traffic)
  F shoulder of a two-way fast road
  x not walkable: road tunnels, viaducts that have their own footbridge, private gates, foot=no,
    crossing a dual carriageway where there is no crossing, and islands you cannot walk out of.
    These stay in the file because the route editor traces buses over the same graph.

Fast one-way roads (Autopista, Anillo Vial...): what joins them on the right (the outer shoulder)
stays connected; what joins them on the left (the median) hangs from a twin vertex linked by an
"x" edge, unless that node is a mapped crossing or traffic light. So going to the other side needs a
footbridge, an underpass, a street that passes over or under, or a real crossing.

Output (all integers, coordinates in 1e-5 degrees):
  { "v": 2, "source": ..., "generated": ...,
    "nodes": [dlat0, dlng0, dlat1, dlng1, ...],   # delta-coded from the previous node
    "edges": [a, b, len_dm, ...],                   # vertex ids, length in decimeters
    "geom":  [count, dlat, dlng, ...] per edge      # intermediate points, delta-coded from vertex a
    "kinds": "rrpb..."                              # one letter per edge
  }
"""
import datetime
import json
import math
import re
import sys
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "osm" / "walk.json"
OUT = ROOT / "data" / "walk.json"
BBOX = (6.955, -73.195, 7.225, -73.028)  # route bbox + ~1 km
MIN_COMPONENT = 60      # vertices; smaller islands are dropped
SIMPLIFY_M = 4.0
R = 6371008.8

HIGHWAYS = set("footway path pedestrian steps living_street residential unclassified service "
               "tertiary tertiary_link secondary secondary_link primary primary_link trunk trunk_link "
               "track corridor cycleway road".split())
FOOT = {"footway", "path", "pedestrian", "steps", "corridor", "cycleway"}
NO = {"no", "private"}
FAST_NAME = re.compile(r"^(autopista|anillo|v[ií]a |salida|entrada|retorno|rotonda)", re.I)
CITY_NAME = re.compile(r"^(avenida|calle|carrera|diagonal|transversal|boulevard|paralela)", re.I)
GATES = {"gate", "lift_gate", "sliding_gate", "swing_gate", "turnstile", "wicket_gate", "chain"}
WALL_M = 25             # a road viaduct with a footbridge this close is left to cars
GATE_M = 60             # longest edge marked "g"; longer ones keep their own kind

QUERY = f"""[out:json][timeout:240];
way["highway"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
out body qt;
>;
out body qt;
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


def yes(t, k):
    return t.get(k, "no") != "no"


def is_fast(t):
    """Roads that cannot be crossed just anywhere."""
    hw, name = t["highway"], t.get("name", "")
    if hw in ("trunk", "trunk_link", "primary", "primary_link") and FAST_NAME.match(name):
        return True
    return hw in ("trunk", "trunk_link") and not CITY_NAME.match(name)


def bearing(a, b):
    return math.atan2((b[1] - a[1]) * math.cos(math.radians(a[0])), b[0] - a[0]) % (2 * math.pi)


def on_right(out, back, d):
    """Is bearing d on the right of someone who arrives from `back` and leaves to `out`?"""
    turn = 2 * math.pi
    return 0 < (d - out) % turn < (back - out) % turn


def meters(a, b):
    k = math.pi / 180 * R
    return math.hypot((a[0] - b[0]) * k, (a[1] - b[1]) * k * math.cos(math.radians(a[0])))


def components(edges):
    adj = defaultdict(list)
    for a, b in edges:
        adj[a].append(b)
        adj[b].append(a)
    size, seen = {}, set()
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
            size[u] = len(members)
    return size


def load():
    data = json.loads(RAW.read_text(encoding="utf-8"))
    coord, ntags, ways = {}, {}, []
    for el in data["elements"]:
        if el["type"] == "node":
            coord[el["id"]] = (el["lat"], el["lon"])
            if el.get("tags"):
                ntags[el["id"]] = el["tags"]
    for el in data["elements"]:
        if el["type"] != "way":
            continue
        t = el.get("tags", {})
        if t.get("highway") not in HIGHWAYS or t.get("area") == "yes" or t.get("foot") == "private":
            continue
        if t.get("access") in NO and t.get("foot") in (None, "no"):
            continue
        nodes = [n for n in el["nodes"] if n in coord]
        if len(nodes) > 1:
            ways.append((nodes[::-1] if t.get("oneway") == "-1" else nodes, t))
    return data, coord, ntags, ways


def way_kinds(ways, coord):
    """One letter per way (gates are handled per edge)."""
    decks = [coord[n] for nodes, t in ways if t["highway"] in FOOT and yes(t, "bridge") for n in nodes]
    decks += [((coord[a][0] + coord[b][0]) / 2, (coord[a][1] + coord[b][1]) / 2)
              for nodes, t in ways if t["highway"] in FOOT and yes(t, "bridge") for a, b in zip(nodes, nodes[1:])]
    kinds = []
    for nodes, t in ways:
        hw, foot = t["highway"], t["highway"] in FOOT
        if t.get("foot") == "no":
            k = "x"
        elif yes(t, "tunnel") and t["tunnel"] != "building_passage":
            k = "u" if foot else ("x" if re.match("trunk|primary|secondary|tertiary", hw) else "r")
        elif foot and yes(t, "bridge"):
            k = "b"
        elif yes(t, "bridge") and re.match("trunk|primary|secondary", hw):
            mid = coord[nodes[len(nodes) // 2]] if len(nodes) > 2 else tuple(
                (coord[nodes[0]][i] + coord[nodes[1]][i]) / 2 for i in (0, 1))
            k = "x" if any(meters(mid, d) < WALL_M for d in decks) else ("f" if is_fast(t) else "r")
        elif hw == "steps":
            k = "s"
        elif t.get("footway") == "crossing" or t.get("path") == "crossing":
            k = "c"
        elif hw in ("path", "track"):
            k = "t"
        elif foot:
            k = "p"
        elif is_fast(t):
            k = "f" if t.get("oneway") in ("yes", "-1") or t.get("junction") == "roundabout" else "F"
        else:
            k = "r"
        kinds.append(k)
    return kinds


def main():
    if "--fetch" in sys.argv or not RAW.exists():
        fetch()
    data, coord, ntags, ways = load()
    kinds = way_kinds(ways, coord)
    use = defaultdict(int)
    for w, _ in ways:
        for n in w:
            use[n] += 1
        use[w[0]] += 1
        use[w[-1]] += 1

    def private_gate(n):
        t = ntags.get(n, {})
        return t.get("access") in NO and t.get("foot") not in ("yes", "designated", "permissive")

    def can_cross(n):
        t = ntags.get(n, {})
        return t.get("highway") in ("crossing", "traffic_signals") or "crossing" in t

    # neighbours along one-way fast roads, to know which side everything else joins from
    lanes = defaultdict(list)  # node -> [(bearing out, bearing back, is link)]
    for (w, t), k in zip(ways, kinds):
        if k == "f" or (k == "x" and is_fast(t) and t.get("oneway") == "yes"):
            for i, n in enumerate(w):
                prev, nxt = coord[w[i - 1]] if i else None, coord[w[i + 1]] if i + 1 < len(w) else None
                out = bearing(coord[n], nxt) if nxt else (bearing(prev, coord[n]))
                back = bearing(coord[n], prev) if prev else (out + math.pi) % (2 * math.pi)
                lanes[n].append((out, back, t["highway"].endswith("_link")))

    twin_links = {}

    def vertex(n, other, k, t):
        """Vertex a way piece uses at node n: n itself, or a twin the walker cannot step from."""
        if private_gate(n):
            v = (n, "gate", other)
        elif n in lanes and not can_cross(n) and k not in "cbu":
            if t["highway"] in ("trunk", "primary"):  # the carriageway itself, also where its name changes
                return n
            main = [x for x in lanes[n] if not x[2]]  # a ramp alone is one lane: it cuts nothing
            d = bearing(coord[n], coord[other])
            if not main or all(on_right(o, b, d) for o, b, _ in main):
                return n
            v = (n, "left")
        else:
            return n
        coord[v] = coord[n]
        twin_links[v] = n
        return v

    # split ways into edges between vertices
    raw_edges = []  # (vertex_a, vertex_b, [coords], length_m, kind)
    for (w, t), kind in zip(ways, kinds):
        start = 0
        for i in range(1, len(w)):
            if use[w[i]] >= 2 or i == len(w) - 1 or private_gate(w[i]):
                seg = [coord[n] for n in w[start:i + 1]]
                length = sum(hav(seg[k], seg[k + 1]) for k in range(len(seg) - 1))
                if w[start] != w[i] and length > 0:
                    k = kind
                    gated = any(ntags.get(n, {}).get("barrier") in GATES for n in w[start:i + 1])
                    if gated and k in "rpt" and length <= GATE_M:
                        k = "g"
                    raw_edges.append((vertex(w[start], w[start + 1], kind, t),
                                      vertex(w[i], w[i - 1], kind, t), seg, length, k))
                start = i
    for v, n in twin_links.items():
        raw_edges.append((v, n, [coord[n], coord[n]], 0.1, "x"))

    # footbridges drawn without touching the street: join each loose end to the nearest vertex
    degree = defaultdict(int)
    for e in raw_edges:
        degree[e[0]] += 1
        degree[e[1]] += 1
    joined = 0
    for a, b, *_, k in [e for e in raw_edges if e[4] == "b"]:
        for end, far in ((a, b), (b, a)):
            if degree[end] == 1:
                near = min((v for v in degree if v not in (end, far)), key=lambda v: meters(coord[v], coord[end]))
                d = meters(coord[near], coord[end])
                if d <= 15:
                    raw_edges.append((end, near, [coord[end], coord[near]], max(d, 0.1), "p"))
                    joined += 1

    # dedupe parallel edges (keep the best one to walk, then the shortest)
    best = {}
    rank = lambda e: ({"x": 2, "f": 1, "F": 1}.get(e[4], 0), e[3])
    for e in raw_edges:
        key = frozenset(e[:2])
        if key not in best or rank(e) < rank(best[key]):
            best[key] = e
    everything = components(e[:2] for e in best.values())
    walkable = components(e[:2] for e in best.values() if e[4] != "x")
    kept = [e if e[4] == "x" or walkable[e[0]] >= MIN_COMPONENT else (*e[:4], "x")
            for e in best.values() if everything[e[0]] >= MIN_COMPONENT]
    print("walkable areas (vertices):", sorted({(walkable[e[0]], ) for e in kept if e[4] != "x"}, reverse=True)[:12],
          " twins", len(twin_links), " loose footbridge ends joined", joined)

    # vertex ids, sorted spatially so delta coding stays small
    verts = sorted({e[0] for e in kept} | {e[1] for e in kept},
                   key=lambda n: (round(coord[n][0] * 200), coord[n][1], str(n)))
    vid = {n: i for i, n in enumerate(verts)}
    q = lambda x: round(x * 1e5)
    nodes, pl, pg = [], 0, 0
    for n in verts:
        la, lo = q(coord[n][0]), q(coord[n][1])
        nodes += [la - pl, lo - pg]
        pl, pg = la, lo
    edges, geom = [], []
    kept.sort(key=lambda e: (vid[e[0]], vid[e[1]]))
    for a, b, seg, length, _ in kept:
        edges += [vid[a], vid[b], max(1, round(length * 10))]
        mid = simplify(seg, SIMPLIFY_M)[1:-1]
        geom.append(len(mid))
        pl, pg = q(seg[0][0]), q(seg[0][1])
        for la, lo in mid:
            la, lo = q(la), q(lo)
            geom += [la - pl, lo - pg]
            pl, pg = la, lo

    out = {
        "v": 2,
        "source": "OpenStreetMap contributors (ODbL), Overpass API",
        "osmTimestamp": data.get("osm3s", {}).get("timestamp_osm_base"),
        "generated": datetime.date.today().isoformat(),
        "nodes": nodes, "edges": edges, "geom": geom,
        "kinds": "".join(e[4] for e in kept),
    }
    OUT.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print("edges by kind", dict(Counter(e[4] for e in kept)))
    print(f"ways {len(ways)}  vertices {len(verts)}  edges {len(kept)}  "
          f"dropped edges {len(best) - len(kept)}  -> {OUT} {OUT.stat().st_size} bytes")


if __name__ == "__main__":
    main()
