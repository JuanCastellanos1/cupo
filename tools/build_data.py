#!/usr/bin/env python3
"""Build data/routes.json from data/raw (stdlib only)."""
import json, math, re, sys, colorsys, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
SOURCE = "https://www.amb.gov.co/rutas-publico-colectivo-complementario/"
TOL_M = 6.0
R = 6371008.8


def hav(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp = p2 - p1
    dl = math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def simplify(pts, tol):
    """Iterative Douglas-Peucker in a local equirectangular projection (meters)."""
    lat0 = math.radians(sum(p[0] for p in pts) / len(pts))
    k = math.pi / 180 * R
    xy = [(p[1] * k * math.cos(lat0), p[0] * k) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        x1, y1 = xy[i]
        x2, y2 = xy[j]
        dx, dy = x2 - x1, y2 - y1
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for m in range(i + 1, j):
            px, py = xy[m]
            if L2 == 0:
                d = math.hypot(px - x1, py - y1)
            else:
                t = max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / L2))
                d = math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
            if d > best:
                best, bi = d, m
        if best > tol:
            keep[bi] = True
            stack.append((i, bi))
            stack.append((bi, j))
    return [p for p, kf in zip(pts, keep) if kf]


def parse_kml(path):
    txt = path.read_text(encoding="utf-8")
    m = re.search(r"<coordinates>(.*?)</coordinates>", txt, re.S)
    pts = []
    for tup in m.group(1).split():
        v = tup.split(",")
        if len(v) >= 2:
            pts.append([float(v[1]), float(v[0])])
    return pts


def to_int(s):
    try:
        return int(round(float(str(s).replace(",", "."))))
    except (TypeError, ValueError):
        return None


def fmt_time(s):
    if not s:
        return None
    m = re.match(r"\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)", s, re.I)
    return f"{int(m.group(1))}:{m.group(2)} {m.group(3).upper()}" if m else s.strip()


SMALL = {"de", "del", "la", "las", "los", "y", "el", "en", "a", "con"}
UPPER = {"uis", "inem", "ii", "iii", "cc", "hus", "k33", "cra"}


def title_case(s):
    words = re.split(r"(\s+|-|–)", s.lower())
    out, first = [], True
    for w in words:
        if w.strip() and w not in "-–":
            if w in UPPER:
                out.append(w.upper())
            elif not first and w in SMALL:
                out.append(w)
            else:
                out.append(w[:1].upper() + w[1:])
            first = False
        else:
            out.append(w)
    return "".join(out)


def clean_name(ruta):
    ruta = re.sub(r"\(\s*INTEGRADA\s*\)", "", ruta, flags=re.I)
    ruta = re.sub(r"\s+", " ", ruta).strip(" -–")
    return title_case(ruta)


def color_for(i):
    h = (i * 137.508) % 360 / 360
    l = 0.36 + 0.12 * ((i * 7) % 5) / 4  # 0.36..0.48
    s = 0.62 + 0.18 * ((i * 3) % 4) / 3
    r, g, b = colorsys.hls_to_rgb(h, l, s)
    return "#%02x%02x%02x" % (round(r * 255), round(g * 255), round(b * 255))


SITME_COLORS = ["#0f7a3d", "#1f8f55", "#2b6e3f", "#3c8a2e", "#11734f"]


def sitme_routes():
    """SITME routes traced by tools/build_sitme.py from their published itinerary (approximate)."""
    spec_p, traces_p = RAW / "sitme.json", RAW / "sitme_traces.json"
    if not spec_p.exists() or not traces_p.exists():
        return []
    spec = json.loads(spec_p.read_text(encoding="utf-8"))
    traces = json.loads(traces_p.read_text(encoding="utf-8"))
    out = []
    for i, r in enumerate(spec["routes"]):
        pts = traces[r["id"]]
        simp = simplify(pts, TOL_M)
        length = sum(hav(pts[k], pts[k + 1]) for k in range(len(pts) - 1)) / 1000
        out.append({
            "id": r["id"], "code": r["code"], "name": r["name"],
            "company": r["company"], "terminal": r.get("terminal"),
            "signIda": None, "signRegreso": None,
            "itinerary": r["itinerary"],
            "lengthKm": round(length),
            "freqPeak": r.get("freqPeak"), "freqValley": r.get("freqValley"), "freqLow": r.get("freqLow"),
            "firstDeparture": r.get("firstDeparture"), "lastDeparture": r.get("lastDeparture"),
            "integrated": True,
            "color": SITME_COLORS[i % len(SITME_COLORS)],
            "loop": hav(pts[0], pts[-1]) < 150,
            "system": "SITME", "approx": True,
            "source": r["source"], "sourceDate": r["sourceDate"],
            "coords": [[round(a, 5), round(b, 5)] for a, b in simp],
        })
    return out


EXTRA_DIR = ROOT / "privado" / "rutas_extra"  # local only, not in git
EXTRA_SPEC, EXTRA_TRACES = EXTRA_DIR / "rutas_extra.json", EXTRA_DIR / "rutas_extra_traces.json"


def load_extra():
    """Extra routes and extensions traced from stop names (privado/rutas_extra, kept out of git)."""
    if not EXTRA_SPEC.exists() or not EXTRA_TRACES.exists():
        sys.exit("Faltan privado/rutas_extra/rutas_extra.json y rutas_extra_traces.json: sin ellos se perderían rutas.")
    return (json.loads(EXTRA_SPEC.read_text(encoding="utf-8")),
            json.loads(EXTRA_TRACES.read_text(encoding="utf-8")))


def splice_extension(pts, ext):
    """Insert an out-and-back spur (ext[0] is the anchor on the route) at the route point nearest to the anchor."""
    i = min(range(len(pts)), key=lambda k: hav(pts[k], ext[0]))
    return pts[: i + 1] + [list(p) for p in ext[1:]] + [list(p) for p in ext[-2::-1]] + pts[i + 1:]


def extra_routes(first_color_index):
    spec, traces = load_extra()
    out = []
    for i, r in enumerate(x for x in spec["routes"] if not x.get("replaces")):
        pts = traces["routes"][r["id"]]
        simp = simplify(pts, TOL_M)
        length = sum(hav(pts[k], pts[k + 1]) for k in range(len(pts) - 1)) / 1000
        if r.get("bidirectional"):
            length /= 2
        system = r.get("system")
        out.append({
            "id": r["id"], "code": r["code"], "name": r["name"],
            "company": r["company"], "terminal": r.get("terminal"),
            "signIda": None, "signRegreso": None,
            "itinerary": r["itinerary"],
            "lengthKm": round(length),
            "freqPeak": r.get("freqPeak"), "freqValley": r.get("freqValley"), "freqLow": r.get("freqValley"),
            "firstDeparture": r.get("firstDeparture"), "lastDeparture": r.get("lastDeparture"),
            "integrated": bool(system),
            "color": color_for(first_color_index + i),
            "loop": hav(pts[0], pts[-1]) < 150,
            **({"system": system} if system else {}),
            "approx": True, "sourceName": "Paradas", "sourceDate": spec["sourceDate"],
            "coords": [[round(a, 5), round(b, 5)] for a, b in simp],
        })
    return out


COMMUNITY = RAW / "community.json"


def community_apply(routes):
    """Apply community suggestions (data/raw/community.json) in place. Returns (fixes, new, gone) counts."""
    if not COMMUNITY.exists():
        return 0, 0, 0
    db = json.loads(COMMUNITY.read_text(encoding="utf-8"))
    by_id = {r["id"]: r for r in routes}
    nf = nn = ng = 0
    for rid, e in (db.get("fixes") or {}).items():
        r = by_id.get(rid)
        if not r:
            print(f"warning: community fix for unknown route {rid!r}, skipped")
            continue
        pts = e["coords"]
        r["coords"] = [[round(a, 5), round(b, 5)] for a, b in simplify(pts, TOL_M)]
        r["loop"] = bool(e.get("loop", r.get("loop")))
        r["lengthKm"] = round(sum(hav(pts[k], pts[k + 1]) for k in range(len(pts) - 1)) / 1000)
        r["community"] = {"date": e.get("date"), "comment": e.get("comment", ""), "suggestionId": e.get("suggestionId")}
        nf += 1
    base = len(routes)
    for i, e in enumerate(db.get("routes") or []):
        pts = e["coords"]
        routes.append({
            "id": e["id"], "code": e.get("code") or e["id"], "name": e["name"],
            "company": e.get("company") or None, "terminal": None,
            "signIda": None, "signRegreso": None,
            "itinerary": e.get("comment") or None,
            "lengthKm": round(sum(hav(pts[k], pts[k + 1]) for k in range(len(pts) - 1)) / 1000),
            "freqPeak": None, "freqValley": None, "freqLow": None,
            "firstDeparture": None, "lastDeparture": None,
            "integrated": False,
            "color": color_for(base + i),
            "loop": bool(e.get("loop", False)),
            "approx": True, "sourceName": "Comunidad", "sourceDate": e.get("date"),
            "suggestionId": e.get("suggestionId"),
            "coords": [[round(a, 5), round(b, 5)] for a, b in simplify(pts, TOL_M)],
        })
        nn += 1
    for rid, e in (db.get("gone") or {}).items():
        r = by_id.get(rid)
        if not r:
            print(f"warning: community gone for unknown route {rid!r}, skipped")
            continue
        r["gone"] = {"date": e.get("date"), "comment": e.get("comment", ""), "suggestionId": e.get("suggestionId")}
        ng += 1
    return nf, nn, ng


def main():
    raw =json.loads((RAW / "amb_routes.json").read_text(encoding="utf-8"))
    mspec, mtraces = load_extra()
    exts = {e["id"]: e for e in mspec["extensions"]}
    routes, before, after = [], 0, 0
    for i, r in enumerate(raw):
        f = r.get("fields", {})
        code = f.get("CÓDIGO", "").strip()
        rid = re.sub(r"\s+", "", code)
        pts = parse_kml(RAW / "kml" / f"r_{rid}.kml")
        ext = exts.get(rid)
        if ext:
            pts = splice_extension(pts, mtraces["extensions"][rid])
        before += len(pts)
        simp = simplify(pts, TOL_M)
        after += len(simp)
        coords = [[round(p[0], 5), round(p[1], 5)] for p in simp]
        ruta = f.get("RUTA") or r["title"]
        routes.append({
            "id": rid, "code": code, "name": clean_name(ruta),
            "company": f.get("EMPRESA"), "terminal": f.get("TERMINAL"),
            "signIda": f.get("CARTEL DE RUTA IDA"),
            "signRegreso": f.get("CARTEL DE RUTA REGRESO"),
            "itinerary": f.get("RECORRIDO"),
            "lengthKm": to_int(f.get("LONGITUD (Kms.)")),
            "freqPeak": to_int(f.get("FRECUENCIA PICO")),
            "freqValley": to_int(f.get("FRECUENCIA VALLE")),
            "freqLow": to_int(f.get("FRECUENCIA VALLE|BAJA DEMANDA")),
            "firstDeparture": fmt_time(f.get("PRIMER DESPACHO")),
            "lastDeparture": fmt_time(f.get("ULTIMO DESPACHO")),
            "integrated": "INTEGRADA" in (r["title"] + ruta).upper(),
            "color": color_for(i),
            "loop": hav(pts[0], pts[-1]) < 150,
            "coords": coords,
        })
        if ext:  # extension beyond the AMB route
            routes[-1].update({
                "name": ext["name"],
                "itinerary": (routes[-1]["itinerary"] or "").rstrip() + "\nEXTENSIÓN: " + ext["itineraryAppend"],
                "extNote": ext["note"], "sourceDate": mspec["sourceDate"],
            })
    assert len(routes) == 45
    for r in mspec["routes"]:  # AMB routes redrawn (whole, or only some stretches) from their stops
        if not r.get("replaces"):
            continue
        amb = next(x for x in routes if x["id"] == r["id"])
        pts = mtraces["routes"][r["id"]]
        simp = simplify(pts, TOL_M)
        km = sum(hav(pts[k], pts[k + 1]) for k in range(len(pts) - 1)) / 1000
        if r.get("splice"):  # official drawing kept: official length plus what the new stretches add
            old = amb["coords"]
            km_old = sum(hav(old[k], old[k + 1]) for k in range(len(old) - 1)) / 1000
            length = round(amb["lengthKm"] + km - km_old) if amb["lengthKm"] else round(km)
        else:
            length = round(km)
        amb.update({
            "name": r["name"], "itinerary": r["itinerary"],
            "lengthKm": length,
            "loop": hav(pts[0], pts[-1]) < 150, "approx": True,
            "sourceName": "Ajuste" if r.get("splice") else "Paradas", "sourceDate": mspec["sourceDate"],
            "coords": [[round(a, 5), round(b, 5)] for a, b in simp],
        })
    routes += sitme_routes()
    routes += extra_routes(len(routes))
    cf, cn, cg = community_apply(routes)
    assert len({x["id"] for x in routes}) == len(routes)
    assert all(len(x["coords"]) > 1 for x in routes)
    out = {"generated": datetime.date.today().isoformat(), "source": SOURCE, "routes": routes}
    p = ROOT / "data" / "routes.json"
    p.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"routes={len(routes)} points {before} -> {after} size={p.stat().st_size/1024:.0f} KB "
          f"loops={sum(x['loop'] for x in routes)} colors={len({x['color'] for x in routes})}")
    print(f"community: fixes={cf} new={cn} gone={cg}")


if __name__ == "__main__":
    main()
