#!/usr/bin/env python3
"""Trae de Supabase las sugerencias ACEPTADAS y las guarda en data/raw/community.json (solo stdlib).

Uso:
  py -3 tools/pull_accepted.py            # guarda las nuevas
  py -3 tools/pull_accepted.py --dry-run  # solo muestra qué haría
Luego: py -3 tools/build_data.py

Usa la URL y la clave PÚBLICA de js/config.js (la misma que usa la app): solo puede leer las aceptadas.
"""
import argparse, json, re, sys, urllib.request, urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import apply_suggestion as A  # noqa: E402

CONFIG = A.ROOT / "js" / "config.js"


def read_config(path=CONFIG):
    text = path.read_text(encoding="utf-8")
    def get(name):
        m = re.search(rf"export const {name}\s*=\s*'([^']*)'", text)
        return m.group(1).strip() if m else ""
    return get("SUPABASE_URL").rstrip("/"), get("SUPABASE_KEY")


def fetch_accepted(url, key):
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/accepted_suggestions", data=b"{}", method="POST",
        headers={"apikey": key, "Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read().decode("utf-8"))


def row_to_suggestion(row):
    return {
        "type": "cupo-suggestion", "v": 1, "id": row.get("id"),
        "created": (row.get("reviewed_at") or "")[:10] or "1970-01-01",
        "kind": row.get("kind"), "routeId": row.get("route_id"), "dataVersion": "",
        "code": row.get("code") or "", "name": row.get("name") or "", "company": row.get("company") or "",
        "comment": row.get("comment") or "", "loop": bool(row.get("loop")),
        "coords": row.get("coords") if row.get("kind") != "gone" else None,
    }


def merge(db, rows, route_ids):
    """Adds accepted rows not yet in db. Returns (added, skipped) lists of (id, reason)."""
    have = A._sids(db)
    added, skipped = [], []
    for row in rows:
        sid = row.get("id")
        if sid in have:
            continue
        try:
            A.apply(db, A.validate(row_to_suggestion(row), route_ids))
            added.append((sid, row.get("kind")))
        except A.SuggestionError as e:
            skipped.append((sid, str(e)))
    return added, skipped


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    url, key = read_config()
    if not url or not key:
        print("Falta SUPABASE_URL o SUPABASE_KEY en js/config.js.", file=sys.stderr)
        return 2
    try:
        rows = fetch_accepted(url, key)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
        print(f"No se pudo leer Supabase: {e}", file=sys.stderr)
        return 2
    db = A.load_db()
    added, skipped = merge(db, rows, A.load_route_ids())
    for sid, kind in added:
        print(f"  + {kind:<4} {sid}")
    for sid, why in skipped:
        print(f"  ! {sid}: {why}")
    print(f"aceptadas={len(rows)} nuevas={len(added)} omitidas={len(skipped)}")
    if added and not args.dry_run:
        A.save_db(db)
        print("Guardado en data/raw/community.json. Ahora corre: py -3 tools/build_data.py")
    return 0


if __name__ == "__main__":
    sys.exit(main())
