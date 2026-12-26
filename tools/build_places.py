#!/usr/bin/env python3
"""Build data/places.json: named places of the AMB from OpenStreetMap, for the search box (stdlib only).

  py -3 tools/build_places.py           # uses data/raw/osm/places.json (Overpass dump)
  py -3 tools/build_places.py --fetch   # downloads that dump first

Output: { "source", "generated", "cats": ["amenity=bank", ...], "areas": ["Cabecera del Llano, Bucaramanga", ...],
          "items": [[name, cat index, lat*1e5, lng*1e5, area index, rank, extra words, street], ...] }
rank: 0 = landmark (hospital, mall, university, town) ... 3 = building or office.
"""
import datetime
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_streets import dist_m, load_municipios, municipality_of  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "osm" / "places.json"
OUT = ROOT / "data" / "places.json"
BBOX = "(6.955,-73.195,7.225,-73.028)"
KEYS = ["amenity", "shop", "healthcare", "leisure", "tourism", "historic", "office", "public_transport", "place",
        "landuse", "building"]  # in order of preference when a place has several
QUERY = "[out:json][timeout:240];(" + "".join(f'nwr["name"]["{k}"]{BBOX};' for k in KEYS) + ");out tags center qt;"
SKIP = {"place=city", "place=plot", "landuse=farmland", "landuse=forest", "landuse=construction", "amenity=bench",
        "amenity=parking_space", "amenity=waste_basket", "leisure=picnic_table", "public_transport=stop_position"}
TOP = {"amenity=hospital", "amenity=university", "shop=mall", "amenity=bus_station", "place=town", "leisure=stadium"}
HIGH = {"amenity=clinic", "amenity=college", "amenity=townhall", "amenity=marketplace", "amenity=courthouse",
        "amenity=library", "amenity=theatre", "leisure=park", "place=suburb", "place=neighbourhood", "place=quarter",
        "place=square", "shop=supermarket", "shop=department_store", "tourism=museum", "tourism=attraction",
        "public_transport=station", "landuse=residential", "leisure=sports_centre"}
LOW = {"building", "office", "landuse"}


def fetch():
    req = urllib.request.Request("https://overpass-api.de/api/interpreter",
                                 data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                 headers={"User-Agent": "cupo-build/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        RAW.write_bytes(r.read())


def main():
    if "--fetch" in sys.argv or not RAW.exists():
        fetch()
    els = json.loads(RAW.read_text(encoding="utf-8"))["elements"]
    munis = load_municipios()
    hoods, rows = [], []
    for e in els:
        c = e.get("center", e)
        if "lat" not in c:
            continue
        t, p = e["tags"], (c["lat"], c["lon"])
        if t.get("place") in ("neighbourhood", "suburb", "quarter"):
            hoods.append((p, t["name"].strip()))
        key = next(k for k in KEYS if k in t)
        rows.append((t["name"].strip(), f"{key}={t[key]}", p, t))

    cats, areas, items, seen = {}, {}, [], {}
    for name, cat, p, t in sorted(rows, key=lambda r: (r[0].lower(), r[2])):
        muni = municipality_of(p[0], p[1], munis)
        if cat in SKIP or not muni or len(name) < 2:
            continue
        if any(dist_m(p, q) < 60 for q in seen.get(name.lower(), [])):
            continue
        seen.setdefault(name.lower(), []).append(p)
        near = min((h for h in hoods if h[1] != name), key=lambda h: dist_m(h[0], p))
        area = f"{near[1]}, {muni}" if dist_m(near[0], p) < 600 else muni
        rank = 0 if cat in TOP else 1 if cat in HIGH else 3 if cat.split("=")[0] in LOW else 2
        words = {t.get(k, "").strip() for k in ("alt_name", "short_name", "old_name", "official_name", "brand", "operator")}
        extra = " ".join(sorted(w for w in words if w and w.lower() != name.lower()))[:90]
        street = " ".join(x for x in (t.get("addr:street"), t.get("addr:housenumber")) if x)
        row = [name, cats.setdefault(cat, len(cats)), round(p[0] * 1e5), round(p[1] * 1e5),
               areas.setdefault(area, len(areas)), rank, extra, street]
        while row[-1] == "":
            row.pop()
        items.append(row)
    OUT.write_text(json.dumps({"source": "OpenStreetMap contributors (ODbL), Overpass API",
                               "generated": datetime.date.today().isoformat(),
                               "cats": list(cats), "areas": list(areas), "items": items},
                              ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(len(items), "places", len(cats), "categories ->", OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
