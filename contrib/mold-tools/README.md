# Mold tools for MitCad: working code and a proposal

From a plastic part to its injection mold in MitCad: the pull direction, the parting plane, which faces are undercut and what frees them
(side slides, lifters), whether the part can be molded at all, and the cavity, core, slides and lifters as real bodies in the timeline.
All in linked designs: master, part, mold design with the shrinkage, mold components.

It works today from outside, by driving `mitcad-cli`. It is offered as a reference for building it into MitCad: read
**[PROPOSAL.md](PROPOSAL.md)** first. MIT licensed; take any piece, or only the ideas and the test answers.

![A made-up cover with a side window and a snap ledge: cavity (green), core (blue), slide (purple), lifter (grey)](pictures/cover-open.png)

## Try it

Needs `mitcad-cli` 0.97.0 or newer (the check reads `triangle_faces` of `draft_analysis`), node 22.18 or newer, Python 3.

```
cd example && python3 run.py OUT            # seven made-up parts, each checked twice and split both ways, compared with the known answer
cd check && npm install && npm test         # 43 tests of the check
```

Then open `OUT/cover/cover_split_tooling.mitcad` in MitCad. One part by hand:

```
python3 blocks/make_master.py PART.mitcad                      # PART_tooling.mitcad: linked copy, scaled for shrinkage
echo '[]' > none.json; echo '{}' > setup.json                   # setup.json: what the user already decided, or nothing
echo '{"query":"draft_analysis","bodies":["F2.b0"],"refinement":"high"}' > q1.json
echo '{"query":"faces","body":"F2.b0"}' > q2.json
mitcad-cli run none.json --open PART_tooling.mitcad --query q1.json draft.json --query q2.json faces.json
node check/check.ts draft.json faces.json setup.json check.json
python3 blocks/one_split.py PART_tooling.mitcad check.json PART_split_tooling.mitcad --body F2.b0
python3 blocks/pull_check.py PART_split_tooling.mitcad check.json --body F2.b0
python3 blocks/component_files.py PART_split_tooling.mitcad     # PART_split_core.mitcad, PART_split_cavity.mitcad, ...: one linked design each
```

## What is here

| folder | what |
| --- | --- |
| `check/` | the molding check: `mold.ts` (pull, undercuts, draft, walls, slide and lifter suggestions), `infer.ts` (the user's sketches first, then the geometry, then "cannot be molded"), `check.ts` (runs both on MitCad's own query answers), `test/` |
| `blocks/` | the mold: `one_split.py` (one Boundary Fill, the way we suggest) and `mold_blocks.py` (the older chain of booleans), the linked tooling design, the pull check. See `blocks/README.md` |
| `example/` | `run.py`: the seven made-up parts with their answers |
| `engine/` | the first version, from STEP files, with 20 made-up test parts (`engine/bench/parts.py`) whose answers are a mold maker's |

## What was tested, and what was not

- `check/test`: 43 of 43 pass.
- `example/run.py`: 7 of 7, 24 s in all. The same part gave the same answer twice; no steel missing or doubled; every piece moves free along its
  own way. The check ran on a 0.97.0 kernel and the splitting on `mitcad-cli` 0.96.0 (three of the results were opened and recomputed on 0.97.0:
  same volumes). A run with one 0.97.0 `mitcad-cli` for everything is still open.
- STEP engine bench: 19 of 20 made-up parts right. The wrong one is an outside barb on a bare open box: that engine judges a flat wall as a whole and misses that part of it is hidden.
- Tried on macOS on Apple silicon only (the STEP engine also on Windows). Not tried: the desktop application's own commands, Linux.

The limits are listed in PROPOSAL.md.
