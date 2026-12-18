#!/usr/bin/env python3
"""Aplica una sugerencia de ruta de la comunidad a data/raw/community.json (solo stdlib).

Uso:
  py -3 tools/apply_suggestion.py <archivo.json | URL con #sug=... | payload>
  py -3 tools/apply_suggestion.py --list
  py -3 tools/apply_suggestion.py --remove <suggestionId>
  Opciones: --force, --dry-run
"""
import argparse, base64, json, math, re, sys, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ROUTES_JSON = ROOT / "data" / "routes.json"
COMMUNITY = ROOT / "data" / "raw" / "community.json"

LAT_MIN, LAT_MAX = 6.85, 7.25
LNG_MIN, LNG_MAX = -73.30, -72.95
MAX_POINTS = 3000
LIMITS = {"name": 120, "code": 12, "company": 80, "comment": 1000}
ID_RE = re.compile(r"^s-[a-z0-9]{4,16}$")
KINDS = {"fix", "new", "gone"}
R = 6371008.8


class SuggestionError(Exception):
    pass


def empty_db():
    return {"v": 1, "fixes": {}, "routes": [], "gone": {}}


def decode_polyline(s, precision=5):
    """Decodifica una polilinea codificada de Google -> [(lat, lng), ...]."""
    factor = 10 ** precision
    idx, lat, lng, out = 0, 0, 0, []
    n = len(s)
    while idx < n:
        for which in (0, 1):
            shift, result = 0, 0
            while True:
                if idx >= n:
                    raise SuggestionError("Polilinea codificada truncada o invalida.")
                b = ord(s[idx]) - 63
                idx += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            d = ~(result >> 1) if result & 1 else result >> 1
            if which == 0:
                lat += d
            else:
                lng += d
        out.append((lat / factor, lng / factor))
    return out


def decode_payload(payload):
    payload = payload.strip()
    try:
        raw = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        return json.loads(raw.decode("utf-8"))
    except Exception as e:
        raise SuggestionError(f"No se pudo decodificar el payload de la sugerencia: {e}")


def parse_input(text):
    """Acepta ruta a .json, URL/cadena con #sug=<payload>, o payload base64url desnudo."""
    text = text.strip()
    if "#sug=" in text or "sug=" in text and "/" in text:
        payload = re.split(r"sug=", text, maxsplit=1)[1]
        payload = re.split(r"[&\s]", payload)[0]
        return decode_payload(payload)
    p = Path(text)
    try:
        is_file = p.is_file()
    except OSError:
        is_file = False
    if is_file or text.lower().endswith(".json"):
        try:
            return json.loads(p.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            raise SuggestionError(f"No existe el archivo: {text}")
        except json.JSONDecodeError as e:
            raise SuggestionError(f"JSON invalido en {text}: {e}")
    return decode_payload(text)


_CTRL = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def clean_str(v, field):
    if v is None:
        v = ""
    if not isinstance(v, str):
        raise SuggestionError(f"El campo '{field}' debe ser texto.")
    v = _CTRL.sub("", v).strip()
    if len(v) > LIMITS[field]:
        raise SuggestionError(f"El campo '{field}' excede {LIMITS[field]} caracteres ({len(v)}).")
    return v


def _num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def get_coords(sugg):
    if sugg.get("coords") is not None:
        pts = sugg["coords"]
    elif sugg.get("poly"):
        if not isinstance(sugg["poly"], str):
            raise SuggestionError("El campo 'poly' debe ser texto.")
        pts = decode_polyline(sugg["poly"])
    else:
        return None
    if not isinstance(pts, (list, tuple)):
        raise SuggestionError("'coords' debe ser una lista de [lat,lng].")
    out = []
    for p in pts:
        if not (isinstance(p, (list, tuple)) and len(p) == 2 and _num(p[0]) and _num(p[1])):
            raise SuggestionError("Cada punto debe ser [lat,lng] con numeros finitos.")
        out.append([float(p[0]), float(p[1])])
    return out


def validate(sugg, route_ids):
    """Valida y devuelve una sugerencia normalizada. Lanza SuggestionError (en espanol)."""
    if not isinstance(sugg, dict):
        raise SuggestionError("La sugerencia debe ser un objeto JSON.")
    if sugg.get("type") != "cupo-suggestion":
        raise SuggestionError("type debe ser 'cupo-suggestion'.")
    if sugg.get("v") != 1:
        raise SuggestionError("Version no soportada (v debe ser 1).")
    sid = sugg.get("id")
    if not isinstance(sid, str) or not ID_RE.match(sid):
        raise SuggestionError("id invalido (debe cumplir ^s-[a-z0-9]{4,16}$).")
    kind = sugg.get("kind")
    if kind not in KINDS:
        raise SuggestionError(f"kind invalido: {kind!r} (use fix, new o gone).")
    created = sugg.get("created")
    if not isinstance(created, str) or not re.match(r"^\d{4}-\d{2}-\d{2}", created):
        raise SuggestionError("created debe ser una fecha ISO (YYYY-MM-DD...).")
    try:
        datetime.date.fromisoformat(created[:10])
    except ValueError:
        raise SuggestionError("created no es una fecha valida.")
    rid = sugg.get("routeId")
    if kind in ("fix", "gone"):
        if not isinstance(rid, str) or rid not in route_ids:
            raise SuggestionError(f"routeId {rid!r} no existe en data/routes.json.")
    elif rid is not None and not isinstance(rid, str):
        raise SuggestionError("routeId debe ser texto o null.")
    dv = sugg.get("dataVersion", "")
    if dv is not None and not isinstance(dv, str):
        raise SuggestionError("dataVersion debe ser texto.")
    s = {
        "id": sid, "kind": kind, "date": created[:10], "routeId": rid,
        "code": clean_str(sugg.get("code"), "code"),
        "name": clean_str(sugg.get("name"), "name"),
        "company": clean_str(sugg.get("company"), "company"),
        "comment": clean_str(sugg.get("comment"), "comment"),
        "loop": bool(sugg.get("loop", False)),
        "coords": None,
    }
    if kind == "new" and not s["name"]:
        raise SuggestionError("Una ruta nueva requiere un nombre.")
    if kind in ("fix", "new"):
        pts = get_coords(sugg)
        if pts is None:
            raise SuggestionError("Falta la geometria (coords o poly).")
        if len(pts) < 2:
            raise SuggestionError("La ruta necesita al menos 2 puntos.")
        if len(pts) > MAX_POINTS:
            raise SuggestionError(f"Demasiados puntos ({len(pts)} > {MAX_POINTS}).")
        for i, (la, ln) in enumerate(pts):
            if not (LAT_MIN <= la <= LAT_MAX and LNG_MIN <= ln <= LNG_MAX):
                raise SuggestionError(
                    f"El punto {i + 1} ({la}, {ln}) cae fuera del area de Bucaramanga "
                    f"(lat {LAT_MIN}..{LAT_MAX}, lng {LNG_MIN}..{LNG_MAX}).")
        s["coords"] = [[round(a, 5), round(b, 5)] for a, b in pts]
    return s


def hav(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def length_km(pts):
    return sum(hav(pts[i], pts[i + 1]) for i in range(len(pts) - 1)) / 1000


def load_db(path=None):
    path = path or COMMUNITY
    if not path.exists():
        return empty_db()
    db = json.loads(path.read_text(encoding="utf-8"))
    for k, v in empty_db().items():
        db.setdefault(k, v)
    return db


def save_db(db, path=None):
    path = path or COMMUNITY
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(db, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def load_route_ids():
    data = json.loads(ROUTES_JSON.read_text(encoding="utf-8"))
    return {r["id"] for r in data["routes"]}


def _sids(db):
    ids = {e["suggestionId"] for e in db["fixes"].values()}
    ids |= {e["suggestionId"] for e in db["routes"]}
    ids |= {e["suggestionId"] for e in db["gone"].values()}
    return ids


def apply(db, s, force=False):
    """Aplica la sugerencia validada `s` a `db` (modifica en sitio). Devuelve resumen."""
    sid, kind, rid = s["id"], s["kind"], s["routeId"]
    # misma sugerencia ya guardada
    if sid in _sids(db):
        if not force:
            raise SuggestionError(f"La sugerencia {sid} ya esta guardada (use --force para sobrescribir).")
        remove(db, sid)
    if kind == "fix":
        if rid in db["fixes"] and not force:
            raise SuggestionError(f"Ya existe una correccion para la ruta {rid} (use --force).")
        db["fixes"][rid] = {"suggestionId": sid, "date": s["date"], "comment": s["comment"],
                            "loop": s["loop"], "coords": s["coords"]}
        return f"fix ruta {rid}: {len(s['coords'])} puntos, {length_km(s['coords']):.1f} km"
    if kind == "gone":
        if rid in db["gone"] and not force:
            raise SuggestionError(f"Ya existe un aviso 'gone' para la ruta {rid} (use --force).")
        db["gone"][rid] = {"suggestionId": sid, "date": s["date"], "comment": s["comment"]}
        return f"gone ruta {rid}"
    n = 0
    for r in db["routes"]:
        m = re.match(r"^C(\d+)$", r.get("id", ""))
        if m:
            n = max(n, int(m.group(1)))
    nid = f"C{n + 1}"
    db["routes"].append({"suggestionId": sid, "id": nid, "code": s["code"] or nid, "name": s["name"],
                         "company": s["company"], "comment": s["comment"], "loop": s["loop"],
                         "date": s["date"], "coords": s["coords"]})
    return f"new ruta {nid} '{s['name']}': {len(s['coords'])} puntos, {length_km(s['coords']):.1f} km"


def remove(db, sid):
    found = False
    for k in [k for k, e in db["fixes"].items() if e["suggestionId"] == sid]:
        del db["fixes"][k]; found = True
    for k in [k for k, e in db["gone"].items() if e["suggestionId"] == sid]:
        del db["gone"][k]; found = True
    n = len(db["routes"])
    db["routes"] = [e for e in db["routes"] if e["suggestionId"] != sid]
    return found or len(db["routes"]) != n


def print_list(db):
    print(f"community.json: fixes={len(db['fixes'])} new={len(db['routes'])} gone={len(db['gone'])}")
    for rid, e in db["fixes"].items():
        print(f"  fix  {rid:<6} {e['suggestionId']}  {e['date']}  {len(e['coords'])} pts  {e['comment'][:50]}")
    for e in db["routes"]:
        print(f"  new  {e['id']:<6} {e['suggestionId']}  {e['date']}  {len(e['coords'])} pts  {e['name']}")
    for rid, e in db["gone"].items():
        print(f"  gone {rid:<6} {e['suggestionId']}  {e['date']}  {e['comment'][:50]}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Aplica sugerencias de la comunidad a data/raw/community.json")
    ap.add_argument("input", nargs="?", help="archivo .json, URL con #sug=... o payload base64url")
    ap.add_argument("--force", action="store_true", help="sobrescribe una entrada existente")
    ap.add_argument("--list", action="store_true", help="lista las entradas actuales")
    ap.add_argument("--remove", metavar="ID", help="elimina la entrada con ese suggestionId")
    ap.add_argument("--dry-run", action="store_true", help="valida y muestra, sin escribir")
    a = ap.parse_args(argv)
    try:
        db = load_db()
        if a.list:
            print_list(db)
            return 0
        if a.remove:
            if not remove(db, a.remove):
                raise SuggestionError(f"No hay ninguna entrada con suggestionId {a.remove}.")
            if a.dry_run:
                print(f"[dry-run] se eliminaria {a.remove}")
            else:
                save_db(db)
                print(f"Eliminada {a.remove}.")
            return 0
        if not a.input:
            ap.error("falta la entrada (archivo, URL o payload), o use --list / --remove")
        s = validate(parse_input(a.input), load_route_ids())
        summary = apply(db, s, force=a.force)
        if a.dry_run:
            print(f"[dry-run] {summary}")
            print(json.dumps({k: db[k] for k in ("fixes", "routes", "gone")}, ensure_ascii=False)[:600])
        else:
            save_db(db)
            print(f"Guardado en {COMMUNITY.relative_to(ROOT)}: {summary}")
            print("Ahora ejecute: py -3 tools/build_data.py")
        return 0
    except SuggestionError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
