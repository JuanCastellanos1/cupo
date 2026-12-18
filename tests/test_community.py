import base64, json, sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import apply_suggestion as A
import build_data as B
import pull_accepted as P

IDS = {"17", "18"}
SQUARE = [[7.10, -73.12], [7.11, -73.12], [7.11, -73.11]]


def sugg(**kw):
    s = {"type": "cupo-suggestion", "v": 1, "id": "s-abcd1", "created": "2026-12-17T10:00:00Z",
         "kind": "fix", "routeId": "17", "dataVersion": "x", "code": "", "name": "", "company": "",
         "comment": "hola", "loop": False, "coords": SQUARE}
    s.update(kw)
    return s


class Parse(unittest.TestCase):
    def test_polyline(self):
        pts = A.decode_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")
        exp = [(38.5, -120.2), (40.7, -120.95), (43.252, -126.453)]
        for (a, b), (c, d) in zip(pts, exp):
            self.assertAlmostEqual(a, c, 5)
            self.assertAlmostEqual(b, d, 5)
        self.assertEqual(len(pts), 3)

    def test_url_payload(self):
        s = sugg()
        p = base64.urlsafe_b64encode(json.dumps(s).encode()).decode().rstrip("=")
        self.assertEqual(A.parse_input("https://x/#sug=" + p), s)
        self.assertEqual(A.parse_input(p), s)


class Validate(unittest.TestCase):
    def rejects(self, **kw):
        with self.assertRaises(A.SuggestionError):
            A.validate(sugg(**kw), IDS)

    def test_ok(self):
        s = A.validate(sugg(), IDS)
        self.assertEqual(s["date"], "2026-12-17")

    def test_bbox(self):
        self.rejects(coords=[[7.1, -73.1], [40.0, -73.1]])

    def test_kind(self):
        self.rejects(kind="zzz")

    def test_unknown_route(self):
        self.rejects(routeId="999")

    def test_long_comment(self):
        self.rejects(comment="x" * 1001)

    def test_new_needs_name(self):
        self.rejects(kind="new", routeId=None, name="")


class Apply(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = B.COMMUNITY
        B.COMMUNITY = Path(self.tmp.name) / "community.json"

    def tearDown(self):
        B.COMMUNITY = self.old
        self.tmp.cleanup()

    def routes(self):
        return [{"id": "17", "color": "#000", "loop": True, "lengthKm": 1, "coords": [[7.0, -73.0], [7.0, -73.01]]}]

    def test_missing_file(self):
        self.assertEqual(B.community_apply(self.routes()), (0, 0, 0))

    def test_all(self):
        db = A.empty_db()
        A.apply(db, A.validate(sugg(), IDS))
        A.apply(db, A.validate(sugg(id="s-new01", kind="new", routeId=None, name="Nueva", comment="x"), IDS))
        A.apply(db, A.validate(sugg(id="s-gone1", kind="gone", routeId="18", coords=None), IDS))
        A.save_db(db, B.COMMUNITY)
        rs = self.routes() + [{"id": "18", "color": "#111", "coords": [[7, -73], [7, -73.1]]}]
        self.assertEqual(B.community_apply(rs), (1, 1, 1))
        r17 = rs[0]
        self.assertEqual(r17["coords"], SQUARE)
        self.assertEqual(r17["community"], {"date": "2026-12-17", "comment": "hola", "suggestionId": "s-abcd1"})
        self.assertEqual(r17["lengthKm"], round(A.length_km(SQUARE)))
        self.assertFalse(r17["loop"])
        new = rs[-1]
        self.assertEqual((new["id"], new["sourceName"], new["code"]), ("C1", "Comunidad", "C1"))
        self.assertEqual(rs[1]["gone"]["date"], "2026-12-17")


class Pull(unittest.TestCase):
    ROW = {"id": "s-abcd1", "kind": "fix", "route_id": "17", "code": "", "name": "", "company": "",
           "loop": False, "comment": "ok", "coords": SQUARE, "reviewed_at": "2026-12-17T10:00:00+00:00"}

    def test_merge_adds_once_and_reports_bad_rows(self):
        db = A.empty_db()
        bad = dict(self.ROW, id="s-bad01", route_id="99")
        added, skipped = P.merge(db, [self.ROW, bad], IDS)
        self.assertEqual(added, [("s-abcd1", "fix")])
        self.assertEqual([s for s, _ in skipped], ["s-bad01"])
        self.assertEqual(db["fixes"]["17"]["suggestionId"], "s-abcd1")
        self.assertEqual(P.merge(db, [self.ROW], IDS), ([], []))

    def test_gone_and_config(self):
        db = A.empty_db()
        P.merge(db, [dict(self.ROW, id="s-gone2", kind="gone", coords=[])], IDS)
        self.assertIn("17", db["gone"])
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "config.js"
            f.write_text("export const SUPABASE_URL = 'https://x.supabase.co/';\nexport const SUPABASE_KEY = 'sb_publishable_abc';\n", encoding="utf-8")
            self.assertEqual(P.read_config(f), ("https://x.supabase.co", "sb_publishable_abc"))


if __name__ == "__main__":
    unittest.main()
