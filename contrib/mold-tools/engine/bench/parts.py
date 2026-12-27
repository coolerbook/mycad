# SPDX-License-Identifier: MIT
"""Made-up parts for the tooling bench, each with the answer a mould maker would give.

Every case: name, a builder returning one build123d solid (mm, Z up), and `expect`:
    pull       "Z", "X" or "Y": the way the part should open
    slides     side slides it needs, e.g. ["+X"] (exactly these; [] = none); a list of lists = any one of them
    lifters    (min, max) number of lifters
    arcs       (min, max) number of arc cores
    note       True if the engine should say the part can't be tooled as exported
    stuck_max  most of the part's area (share, 0..1) that may be left releasing in no direction
Keys left out are not checked. The answers are the moulding answer, not what the engine gives today: a case the engine gets
wrong is a finding, and stays in until the engine is fixed.
"""
from build123d import (Box, Cylinder, Pos, Rot, Torus, Sphere, Compound, Location, Axis, fillet, Plane, Wedge)

W, D, H, T = 60.0, 40.0, 25.0, 2.0        # a typical open box: 60 x 40 x 25, 2 mm walls


def open_box(w=W, d=D, h=H, t=T):
    """box open at the top (+Z), floor at z 0"""
    return Pos(0, 0, h / 2) * Box(w, d, h) - Pos(0, 0, h / 2 + t) * Box(w - 2 * t, d - 2 * t, h)


def plate():
    return Pos(0, 0, 2) * Box(80, 50, 4)


def plate_ribs():
    p = plate()
    for x in (-25, 0, 25):
        p += Pos(x, 0, 4 + 6) * Box(1.6, 40, 12)
    return p


def box_plain():
    return open_box()


def box_bosses():
    b = open_box()
    for x in (-20, 20):
        b += Pos(x, 0, T + 6) * Cylinder(3.5, 12) - Pos(x, 0, T + 8) * Cylinder(1.2, 12)
    return b


def cup():
    return Pos(0, 0, 15) * Cylinder(20, 30) - Pos(0, 0, 17) * Cylinder(18, 30)


def box_hole_px():
    return open_box() - Pos(W / 2, 0, 12) * Rot(0, 90, 0) * Cylinder(4, 10)


def box_holes_px_my():
    return box_hole_px() - Pos(0, -D / 2, 12) * Rot(90, 0, 0) * Cylinder(4, 10)


def box_holes_all_sides():
    b = box_holes_px_my() - Pos(-W / 2, 0, 12) * Rot(0, 90, 0) * Cylinder(4, 10)
    return b - Pos(0, D / 2, 12) * Rot(90, 0, 0) * Cylinder(4, 10)


def box_barb_out():
    """a snap barb on the outside of the +X wall: an outside undercut"""
    return open_box() + Pos(W / 2 + 1, 0, 15) * Box(2, 10, 3)


def box_snap_in():
    """a snap ledge on the inside of the +X wall, under the rim: an inside undercut, a lifter"""
    return open_box() + Pos(W / 2 - T - 1, 0, H - 4) * Box(2, 10, 1.5)


def box_snaps_in_two():
    return box_snap_in() + Pos(-(W / 2 - T - 1), 0, H - 4) * Box(2, 10, 1.5)


def window_top():
    """a lid (open box upside down is not needed): a plate with a through window opens along Z"""
    return plate() - Pos(0, 0, 2) * Box(30, 20, 10)


def l_bracket():
    return Pos(0, 0, 2) * Box(60, 30, 4) + Pos(-28, 0, 20) * Box(4, 30, 40)


def tube_x():
    """a long tube along X, open at both ends: it opens along X (cores from both ends), not Z"""
    return Rot(0, 90, 0) * (Cylinder(8, 80) - Cylinder(6, 82))


def tube_y():
    return Rot(90, 0, 0) * (Cylinder(8, 80) - Cylinder(6, 82))


def pulley():
    """a pulley: an outside groove all round a disc on Z: it opens along Z with the groove made by four side slides (the
    groove's faces are cut where they turn over and in quarters)"""
    return Pos(0, 0, 6) * (Cylinder(20, 12) - Torus(20, 3)) - Pos(0, 0, 6) * Cylinder(4, 14)


def cylinder_radial_hole():
    return Pos(0, 0, 15) * Cylinder(12, 30) - Pos(0, 0, 15) * Rot(0, 90, 0) * Cylinder(3, 30)


def bent_tube():
    """a quarter-circle bent tube (an elbow): its bore comes out by one curved pin swinging round the bend centre; the outside,
    cut where it turns over, by cavity and core"""
    ring = Torus(30, 6) - Torus(30, 4)
    quarter = Pos(20, 20, 0) * Box(40, 40, 20)       # a clean quarter: both ends are whole rings
    return ring & quarter


def two_solids():
    """two parts exported as one body: the engine must say so and leave its blocks out"""
    return Compound([Pos(-30, 0, 0) * open_box(30, 20, 10), Pos(30, 0, 0) * open_box(30, 20, 10)])


def ball_cage():
    """a hollow sphere with a small hole: nothing can come out of it"""
    return Sphere(15) - Sphere(13) - Pos(0, 0, 14) * Cylinder(3, 6)


CASES = [
    ("plate", plate, {"pull": "Z", "slides": [], "lifters": (0, 0), "arcs": (0, 0), "note": False, "stuck_max": 0.0}),
    ("plate_ribs", plate_ribs, {"pull": "Z", "slides": [], "lifters": (0, 0), "arcs": (0, 0), "note": False, "stuck_max": 0.0}),
    ("box_plain", box_plain, {"pull": "Z", "slides": [], "lifters": (0, 0), "arcs": (0, 0), "note": False, "stuck_max": 0.0}),
    ("box_bosses", box_bosses, {"pull": "Z", "slides": [], "lifters": (0, 0), "arcs": (0, 0), "note": False, "stuck_max": 0.0}),
    ("cup", cup, {"pull": "Z", "slides": [], "lifters": (0, 0), "arcs": (0, 0), "note": False, "stuck_max": 0.0}),
    ("window_top", window_top, {"pull": "Z", "slides": [], "lifters": (0, 0), "note": False, "stuck_max": 0.0}),
    ("l_bracket", l_bracket, {"pull": "Z", "slides": [], "lifters": (0, 0), "note": False, "stuck_max": 0.0}),
    ("box_hole_px", box_hole_px, {"pull": "Z", "slides": ["+X"], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("box_holes_px_my", box_holes_px_my, {"pull": "Z", "slides": ["+X", "-Y"], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("box_holes_all_sides", box_holes_all_sides, {"pull": "Z", "slides": ["+X", "-X", "+Y", "-Y"], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("box_barb_out", box_barb_out, {"pull": "Z", "slides": ["+X"], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("box_snap_in", box_snap_in, {"pull": "Z", "slides": [], "lifters": (1, 1), "note": False, "stuck_max": 0.01}),
    ("box_snaps_in_two", box_snaps_in_two, {"pull": "Z", "slides": [], "lifters": (2, 2), "note": False, "stuck_max": 0.01}),
    ("cylinder_radial_hole", cylinder_radial_hole, {"pull": "Z", "slides": [["+X"], ["-X"], ["+X", "-X"]], "note": False, "stuck_max": 0.01}),
    ("pulley", pulley, {"pull": "Z", "slides": ["+X", "-X", "+Y", "-Y"], "arcs": (0, 0), "note": False, "stuck_max": 0.01}),
    ("tube_x", tube_x, {"pull": "X", "slides": [], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("tube_y", tube_y, {"pull": "Y", "slides": [], "lifters": (0, 0), "note": False, "stuck_max": 0.01}),
    ("bent_tube", bent_tube, {"pull": "Z", "slides": [], "arcs": (1, 2), "note": False, "stuck_max": 0.01}),
    ("two_solids", two_solids, {"note": True}),
    ("ball_cage", ball_cage, {"note": True}),
]
