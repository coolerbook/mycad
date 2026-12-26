# Tooling engine: split lines, mould tool lines, tool blocks, standalone viewer

One copy of the split-line and mould-tooling code. Used by the MCView server (the "Split and tool lines" layer and the tool view)
and by project scripts that publish a standalone viewer page from a STEP. Everything runs on `cadpy` (Python with build123d,
numpy, scipy, trimesh). A sketch from the geometry: every part opens along Z, no draft, cooling, ejectors or gates.

## Finding the engine

Callers find this folder through one setting: the environment variable `TOOLING_ENGINE` (path to this folder).
The MCView server reads `MYCAD_TOOLING_SCRIPTS`, then `TOOLING_ENGINE`, then its own checkout's copy.
Moving the engine = move the folder and change that one setting.

## Command line

```
cadpy engine.py data   DESIGN.step OUT.json [--settings S.json] [--outer BLOCK.step] [--all-parts]
python3 engine.py viewer DATA.json OUT.html [--settings S.json] [--findings F.json]
cadpy engine.py all    DESIGN.step OUTDIR   [--settings S.json] [--findings F.json]   # OUTDIR/data.json, viewer.html, viewer.stats.json
cadpy engine.py lines  DESIGN.step OUT.json                 # = analyze.py (MCView layer)
cadpy engine.py blocks DESIGN.step BODY OUT.json [x,y,z]    # = blocks.py  (MCView tool view)
```

All print `PROGRESS fraction stage` lines on stdout and a timed log on stderr. Run the heavy ones through the machine's job guard.

- `data`: part meshes (name, STEP path, group, colour, role), the four line kinds, tool pieces of every moulded shell, solid
  blocks for the larger shells, and stats. Arrays are base64 (float32 xyz, uint32 triangles, int16 part index, int8 side).
  - `lines.{split_ok, split_off, tool_parting, tool_slide}`: `segs` (6 floats per segment), `a` (part it belongs to),
    `b` (the other part of a split, -1 for tool lines), `side` (slide: 1 +X, 2 -X, 3 +Y, 4 -Y).
  - `tooling[]`: `part`, `pieces[]` (kind cavity/core/slider/lifter/none, name, pull dir, face count, area, `tris`), `blocks[]`
    (kind, name, dir, `vol_cm3`, `V`, `T`), `partingZ`, `steel_cm3` (box minus part) and `unaccounted_pct` (how far the blocks' sum is off it).
  - `stats`: split length per part pair and the share on an edge of the outside, slide line length per part and side, block volumes.
- `viewer`: one self-contained HTML page (`viewer/viewer.js` + three.js bundled by esbuild, data gzip-packed inline; keep it under
  about 20 MB: raise `mesh_tol` or list fewer parts). Writes `OUT.stats.json` beside it with the numbers as the page shows them.
  The first build runs `npm ci` in `viewer/` (esbuild 0.24, three 0.171).

## Lines

- Split line: an outside edge of one part that touches another part (within 0.6 mm). Judged by the outside faces on both sides:
  a corner or a tangent edge is fine (`split_ok`), the same surface carried across is "across a face" (`split_off`).
  The outside is found by a voxel flood fill of the air round the design (gaps under about 2.5 mm closed).
- Tool lines, per moulded shell: `tool_parting` where the cavity meets the core on the outside, `tool_slide` where the edges of the
  slide blocks (next section) cross the outside: halfway round the corners, and at the top of the wall. The line between two slides
  that meet is drawn once, under one of them. Outlines of the holes a slide forms are not slide lines.
- Moulded shell = a part with more than 1500 mm² of outside skin, or role `shell` in the settings.
- With an outer form (`--outer BLOCK.step` or setting `outer_form`: a solid of the design's outside, e.g. the ID block) the engine
  judges by the form instead: a face is skin when it lies on the block (within 0.35 mm), a split point is on an edge when it is within
  0.8 mm of a tangent or sharp edge of the block, and split points more than 0.6 mm off the block are dropped (`outer.py`).
  The page then also offers the block's tangent and sharp edges (set ids `tangent`, `sharp`). Without it, the outside comes from the parts.

## Tool blocks

- Everything is cut from one box round the part (margin 12 % of the largest side, at least 6 mm), minus the part.
- Core: below the parting plane, and below every ceiling of the part. An opening in a flat ceiling is closed off by the core at the
  ceiling, so neither the cavity nor a slide reaches down through it.
- Slide: the quarter of the box facing its side (45-degree lines through the corners of the four main walls), over the height of the wall it forms, from the outside in to that wall and through
  its holes. It counts only faces on its own half of the part, so it never crosses to the far wall. Holes through opposite walls
  belong to the slide on their own side. A side feature deeper than the wall gets a pin of its own.
- A slide that would form less than 25 mm² (`MIN_SLIDE_MM2`) gets no block and no line, unless the user listed it (setting `slides`):
  a listed slide is always made, over the wall facing it; one the geometry does not call for is marked `optional` in the blocks.
- Pull test: every part is meshed with an ABSOLUTE tolerance (`mesh_tol`) before anything else (build123d's own tessellation is
  relative to edge length and left a bowed 75 mm wall over 1 mm off). A wall along the pull never blocks itself (its own mesh chords),
  and where the mesh of a curved face leans against the pull the CAD face's own normals decide.
- Lifter: a face looking up the cavity's pull but trapped under the part (a screw boss top, a ledge inside the walls) that no slide
  frees is a lifter if a straight sideways move of up to `LIFTER_STROKE_MM` (10 mm, our guide value) frees it: a lifter rises with
  the part and moves sideways under it. Lifter blocks are the core steel round the face.
- Cuts: the CAD kernel sometimes fails a cut, returns an invalid solid or one with more steel, on walls and ledges flush with each
  other. The ceiling cuts run without build123d's face merging (that merge left the region invalid on a cap); a ceiling whose prism
  will not cut is swept from its flat outline instead, else skipped with a log line. Every other cut is tried again with the merge
  switched and then with a small fuzzy tolerance; a cut by a tool block that comes out wrong every way is not taken, and the add-up
  check shows the overlap. If the cavity, cut by the slides, does not add up, it is cut by the slides' plain wedges and pin boxes.
- Check: the pieces must add up to the box minus the part; more than 2 % off logs a warning.
- Each part is tooled the way it opens best: Z, unless X or Y leaves clearly fewer faces in the way (under three quarters of Z's
  score: faces that release in no direction count fully, lifters half, slides a quarter). The part is turned so that it opens
  along Z, tooled, and its lines, pieces and blocks are turned back; the entry says `pull`. Setting `pull: {part: "X"}` fixes it.
- A part that can't be tooled as exported says so (`note`): faces over 10 % of its area that release in no direction, or one
  part made of separate solids (two side ears in one body: export and tool each on its own; its blocks are left out).
- Arc cores (since 2026-12-25): on such a part (over 10 % of its area stuck) the faces that release in no direction are tried with
  arc cores, two per pivot swinging opposite ways. A stuck torus face (a bent bore, an elbow) names its own pivot: its bend axis
  and centre, whichever way they lie and however far off, tried first (a 90 degree elbow's bore: one curved pin swinging 90
  degrees round the bend centre, in the parting plane). Otherwise the pivot is searched about an axis across the pull, near the
  faces (a coarse 2 mm grid, then 0.5 mm); swing up to 100 degrees. Faces they free get kind `arc`; each core's block is the steel in front of its faces inside its ring
  sector, carries `axis`, `pivot`, `sense`, `angle` and `clash_pct` (share of its steel that meets the part as it swings), and the
  tool view swings it out about its pivot. Over 10 % clash adds to the note: the part needs a change there (round the trapped face
  about the pivot). The search takes about a minute a face group, which is why it runs only on parts that can't be tooled otherwise.
- Blocks are made by one split, as mould software does: the box is split by the cavity region, the slides' wedges and pin boxes
  and the lifters' boxes, then by the part, and each fragment goes to one block by where it lies. The blocks share their faces and
  add up exactly; the V21 base cap with its grille takes about 3 minutes (cutting piece by piece took 23).
- Slide wedges are 0.1 mm wider each side (the overlap goes to the first slide), so neighbouring slides leave no sheet of cavity between them.
  Steel in a blind hole that opens to the inside of a wall becomes a small lifter moving inwards, with the core bit beside it.
- A part whose blocks crash is reported as failed, with the error (`blocks_note` "left out: failed (...)"); only a run that takes
  longer than `blocks_timeout_s` is reported as too slow.

- Which way up is judged from the outside faces looking up or down, each weighted by how near it lies to the part's top or
  bottom (since 2026-12-25: on a bare open box its inside counts as outside too, and unweighted its inside floor cancelled its
  bottom, so it could come out upside down and its snap ledges got no lifters).
- Round faces that come out in no direction whole are cut and judged again (since 2026-12-25): first where they turn over
  along the pull (a torus or sphere about an upright axis, a cylinder lying across the pull: the outside of a bent tube goes to
  cavity and core), then, if still stuck and round an upright axis, in quarters at 45 degrees to X and Y (a groove all round a
  pulley: four side slides). The cut body replaces the part for its tooling, so pieces and lines use its faces.
- Known limit: the pull is Z, X or Y (no tilted pulls). Other faces are judged whole: a flat wall only partly behind a barb
  counts as free, so an outside barb on a lone open box gets no slide (bench case box_barb_out).

## Project files (both optional, data only, never code)

Settings JSON, all keys optional:

| key | meaning |
| --- | --- |
| `title`, `subtitle` | page heading |
| `skip` | parts whose STEP path contains one of these are left out of everything (fixtures, cases) |
| `parts` | list of `{match, short, group, role, explode, color, hidden}`; `match` = start of the part name (case, spaces and punctuation ignored); role `shell`, `trim` or `hardware` |
| `only_listed` | true: only parts in `parts` go into the page |
| `all_parts` | true: also parts with no outside skin |
| `outer_form` | path of the outer-form STEP (same as `--outer`) |
| `mesh_tol` | mesh tolerance in mm, absolute (default 0.08) |
| `shell_skin_mm2` | skin area that makes a part a moulded shell when no role is given (default 1500) |
| `blocks` | parts that get solid tool blocks (default: the 6 largest shells; `max_blocks` changes 6); `blocks_timeout_s` (default 600) leaves out a part whose blocks take longer |
| `slides` | `{part: [sides]}`: exactly the slides that part gets: blocks, lines and faces (`[]` = none), also where the geometry needs none (block marked `optional`); parts not listed get what the geometry calls for |
| `split_within_group`, `joined_groups` | only count splits between parts of one group (or of joined groups, e.g. `[["Base","Clips"]]`) |
| `line_sets` | extra sets taken out of the others: `{id, label, color, width, on, dashed, from: [set ids], parts: [names], box: [[lo],[hi]]}` |
| `set_style` | `{set id: {label, color, width, on, dashed}}` to relabel the standard sets |
| `clear` | regular expression of part names drawn see-through (windows, lenses) |
| `start_view`, `cover` | camera direction at start; the `#cover` view `{dir, dist}` for a cover picture |

Set ids: `split_ok`, `split_off`, `trim` (splits where one part is not a shell), `tool_parting`, `tool_slide`, `slide_faces`, plus the `line_sets` ids.

Findings JSON: list of `{title, text, tone (good|warn|bad|info), at [x,y,z], dir [x,y,z], dist, show [set ids], hide [part names], mold (part short name), open (0..1)}`.
Clicking one in the page moves the camera there, switches those sets on, hides those parts, or opens that part's tool view.

## Files

- `tooling_lib.py`: reading the STEP, meshes, the outside, face classification by tool piece.
- `lines.py`: split and tool lines. `outer.py`: the optional outer-form judge. `blocks.py`: solid blocks of one part (also its own command). `analyze.py`: the MCView layer command.
- `engine.py`: the command line above. `build_viewer.py` + `viewer/`: the standalone page.

- `linkcheck.py`: tooling designs (`.mitcad`) kept in step with the part they link (below); needs only Python and `mitcad-cli`. `test_linkcheck.py`: its test.

## A tooling design linked to its part

The part stays as designed. A separate tooling design links it, copies it once, scales the copy for shrinkage and holds the parting line, slides and
blocks. MitCad 0.93 follows most part changes by itself, but not all, and says little about some:

- an edge projected into a sketch stays at its old place when the part's faces are numbered anew (a warning on the sketch only);
- faces of a part that came from STEP are found by position only, also after the STEP was saved as `.mitcad`, so a moved face is lost;
- an extrusion from picked edges can turn round;
- a new opening is not shut off, and the core and cavity become one body.

```
linkcheck.py check   TOOLING.mitcad              what moved, broke, stayed behind, turned round or is newly open; writes no design
linkcheck.py update  TOOLING.mitcad NEW.mitcad   the same, references put right where the face is found again; NEW is in the same folder
linkcheck.py convert TOOLING.mitcad NEW.mitcad   edges projected into sketches go through a linked curve, which MitCad follows
linkcheck.py resin   TOOLING.mitcad NEW.mitcad --name "RESIN" --supplier "WHO" --shrinkage 0.5   the molding resin, in percent
linkcheck.py accept  TOOLING.mitcad              the state the next check compares with; do it before the design is opened in the application
```

Two materials are kept: the part's own MitCad material (in the part, for mass and the like) and the molding resin (in the tooling design). The resin is the
parameters `Resin_Name`, `Resin_Supplier` and `Shrinkage_pct` (group Resin; change them in MitCad's Parameters as well); the copy's scale is
`1 / (1 - Shrinkage_pct / 100)`, as shrinkage is given on the mold's size. `Part_Material` records what the part was made of when the resin was chosen, so a
later change of the part's material is reported. One shrinkage for all directions. The value always comes from the user, never from a built-in table.

Faces are matched by the part's own names, by their numbers within one imported body, or by shape, place and neighbours. What was edited in the tooling
since the accepted copy is left alone. A cut parting line and a new opening are reported, never guessed. Exit code 0 all followed, 1 needs a look, 2 failed.

## MCView server

`POST /api/v1/sessions/:id/tooling {kind: lines|blocks}` exports the visible design as STEP (cached by STEP content and engine code) and runs
`analyze.py` or `blocks.py`. Server settings (environment): `MYCAD_TOOLING_CACHE` (result cache), `MYCAD_TOOLING_SCRIPTS` or
`TOOLING_ENGINE` (this folder), `MYCAD_CADPY` (interpreter), `MYCAD_JOB_WRAPPER` (optional command put in front, e.g. a load guard).

## Moving it

Nothing in the engine depends on MCView (it is meant to become a stand-alone toolchain tool). Moving it = copy this folder,
`npm ci` in `viewer/`, point `TOOLING_ENGINE` (and MCView's server) at the new place.

## Mold blocks in a tooling master (MitCad features)

```
node web/client/tools/moldcheck.ts SERVER DESIGN BODY SETUP.json OUT.json   # the molding check (src/mold.ts) without the viewer
python3 mold_blocks.py NAME_tooling.mitcad OUT.json [--body F8.b0] [--plane F11] [--margin 100]
```

`moldcheck.ts` asks a running MCView server to open the design (read only), runs the same engine as the viewer's molding steps and
writes the pull, the tool pieces with their MitCad face names, how deep each slide or lifter reaches and its height, and the findings.
`mold_blocks.py` drives `mitcad-cli mcp` and writes the blocks into the tooling master as live features (group "Mold blocks"): box
round the shrunk part (parameter Mold_Margin), the part cut out, each slide as the box quarter on its side from its deepest face out,
the rest split at the parting plane, steel standing alone on the cavity side joined to the core, and each lifter as the core steel inside its outline (seen along the pull) through the whole core from its bottom (the ejector side) up to the part (straight, no angle yet). A lifter over a boss is stepped: below the undercut only its stem goes down. It writes only `*_tooling.mitcad`
and replaces its own group on a new run. First version: pull along Z, flat parting plane, slides along axes, straight lifters.

## From the user's own sketches (the skill's normal way)

```
python3 make_master.py PART.mitcad                      # PART_tooling.mitcad: linked copy of the part, scaled by Shrink
python3 linkcheck.py resin PART_tooling.mitcad OUT.mitcad --name RESIN --shrinkage PERCENT
# the user draws sketches in PART_tooling.mitcad: "Parting line", "Slide N [+X]", "Lifter N [+Y]", optional "Pull"
python3 sketch_setup.py PART_tooling.mitcad SETUP.json  # their sketches -> the check's setup (--part-changed after a linkcheck update)
node ../../../client/tools/moldcheck.ts SERVER DESIGN BODY SETUP.json CHECK.json   # sketches that fit, else the geometry; says when it cannot be molded
python3 mold_blocks.py PART_tooling.mitcad CHECK.json --body BODY   # a flat Parting line becomes "Parting plane from sketch"
```

## Bench

`cadpy bench.py OUTDIR [--only a,b] [--no-blocks] [--local DIR] [--strict]` runs the engine on made-up parts whose moulding
answer is known (bench/parts.py: plates, ribs, bosses, open boxes with side holes, barbs and snap ledges, tubes along X and Y, a
pulley, a bent tube, two solids in one body, a closed ball) and checks the pull, the side slides, the number of lifters and arc
cores, the note, the stuck share and that the blocks add up. It writes OUTDIR/report.md and report.json. The answers are the
mould maker's, not today's engine output: a wrong case is a finding to fix. Real parts can be added from a local folder that is
never committed (`--local DIR` or `MYCAD_BENCH_LOCAL`, with a cases.json). One run of the made-up set takes about 12 minutes
(most of it the pulley, bent tube and ball, which search for arc cores); run it through the machine's job router. A case whose
engine crashes is run once more and both logs are kept (NAME.crash1.log), to tell a flaky crash from one that always happens;
`--exit-zero` keeps a job runner from dropping the results. `--folder DIR [--sample N] --only-folder` runs every STEP in a
folder (a public set kept outside the fork, e.g. the MIT-licensed MFCAD machining parts) with no expected answer: only that the
engine does not crash and the blocks add up.
