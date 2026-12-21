#!/usr/bin/env python3
"""linkcheck.py on a made-up part: a plate with a bore. Needs mitcad-cli. Run: python3 test_linkcheck.py"""
import os, shutil, tempfile, unittest
import linkcheck as L

RECT = "r{c5[c8,c6],c6[c5,c7],c7[c6,c8],c8[c7,c5]}"


def circle(uid, plane_uid, at, d, op, dist, start=None):
    return [{"cmd": "add_feature", "uid": plane_uid, "def": {"type": "construction_plane", "definition": {"type": "offset", "plane": "xy", "distance": start}}},
            {"cmd": "add_feature", "uid": f"F{int(uid[1:]) + 50}", "def": {"type": "sketch", "plane": plane_uid, "entities": [
                {"id": "p1", "type": "point", "at": at}, {"id": "c2", "type": "circle", "center": "p1", "radius": d / 2}]}},
            {"cmd": "add_feature", "uid": uid, "def": {"type": "extrude", "profiles": [{"sketch": f"F{int(uid[1:]) + 50}", "region": "r{c2}"}],
             "extent": {"type": "distance", "distance": dist}, "operation": op, **({} if op == "new_body" else {"participants": ["F2.b0"]})}}]


def part(path, bore=(0, 0), extra=False):
    pts = [[-40, -30], [40, -30], [40, 30], [-40, 30]]
    s = [{"cmd": "add_feature", "uid": "F1", "def": {"type": "sketch", "plane": "xy", "entities":
          [{"id": f"p{i + 1}", "type": "point", "at": p} for i, p in enumerate(pts)]
          + [{"id": f"c{i + 5}", "type": "line", "start": f"p{i + 1}", "end": f"p{(i + 1) % 4 + 1}"} for i in range(4)]}},
         {"cmd": "add_feature", "uid": "F2", "def": {"type": "extrude", "profiles": [{"sketch": "F1", "region": RECT}],
          "extent": {"type": "distance", "distance": 10}, "operation": "new_body"}}]
    if extra:
        s += circle("F20", "F21", [25, 15], 6, "cut", 12, -1)
    s += circle("F10", "F11", list(bore), 20, "cut", 12, -1)
    run_new(s, path)


def run_new(script, path):
    empty = os.path.join(os.path.dirname(path), "empty.mitcad")
    if not os.path.exists(empty):
        import json, subprocess
        nil = os.path.join(os.path.dirname(path), "nil.json")
        with open(nil, "w") as f:
            json.dump([], f)
        subprocess.run([L.CLI, "run", nil, "--save", empty], check=True, capture_output=True)
    err = L.cli(empty, script, save=path)[0]
    assert err is None, err


class LinkCheck(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.part, self.tool = os.path.join(self.d, "part.mitcad"), os.path.join(self.d, "tool.mitcad")
        part(self.part)
        one, two = self.tool + ".1.mitcad", self.tool + ".2.mitcad"
        run_new([{"cmd": "insert_component", "path": "part.mitcad", "base": self.d, "name": "Part"}], one)
        s = L.State(one, keep=True).load()
        (uid, body), = s.parts.items()
        err = L.cli(one, [
            {"cmd": "add_feature", "component": "C0", "uid": "F60", "name": "Copy", "def": {"type": "derive", "bodies": [uid], "links": {uid: {"source": "O1"}}}},
            {"cmd": "add_feature", "component": "C0", "uid": "F61", "name": "Shrink", "def": {"type": "scale", "bodies": ["F60.b0"], "point": "origin",
             "scale": {"type": "uniform", "factor": 1.005}}}], keep=True, save=two)[0]
        self.assertIsNone(err)
        num = {i: n for n, i in body.num.items()}
        names = {k: f"F60:inst1({L.base_of(uid)}:import({num[i]}))" for i, f in enumerate(body.faces)
                 for k in ["bore" if f["surface"] == "cylinder" else "top" if f["normal"][2] > 0.9 else ""] if k}
        edge = "E{" + "|".join(sorted(names.values())) + "}"
        err = L.cli(two, [
            {"cmd": "add_feature", "component": "C0", "uid": "F62", "name": "PinSketch", "def": {"type": "sketch", "plane": {"body": "F60.b0", "face": names["top"]}}},
            {"cmd": "sketch.project", "sketch": "F62", "body": "F60.b0", "source": edge, "linked": True},
            {"cmd": "add_feature", "component": "C0", "uid": "F63", "name": "Pin", "def": {"type": "extrude", "profiles": [{"sketch": "F62", "region": "r{c1}"}],
             "extent": {"type": "distance", "distance": 20}, "operation": "new_body"}}], keep=True, save=self.tool)[0]
        self.assertIsNone(err)

    def tearDown(self):
        shutil.rmtree(self.d)

    def test_same_part(self):
        self.assertTrue(L.examine(self.tool, self.tool)["ok"])

    def test_moved_bore_is_followed(self):
        part(self.part, bore=(6, 0))
        r = L.examine(self.tool, self.tool, repair=True)
        self.assertTrue(r["ok"], r)
        self.assertAlmostEqual(next(m for m in r["moved"] if m["name"] == "Pin")["by"][0], 6 * 1.005, places=2)

    def test_new_opening_is_reported(self):
        part(self.part, extra=True)
        r = L.examine(self.tool, self.tool, repair=True)
        self.assertEqual([o["covered"] for o in r["new_openings"]], [False])
        self.assertFalse(r["ok"])

    def test_projected_edge_converted(self):
        out = os.path.join(self.d, "converted.mitcad")
        self.assertEqual(L.convert(self.tool, out)["converted"], ["PinSketch"])
        part(self.part, bore=(6, 0), extra=True)
        r = L.examine(out, out)
        self.assertEqual((r["left_behind"], r["broken"]), ([], []))
        self.assertEqual([m["name"] for m in r["moved"]], ["Pin"])


if __name__ == "__main__":
    unittest.main()
