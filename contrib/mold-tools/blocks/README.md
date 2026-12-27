# The mold in a linked tooling design

| file | what it does |
| --- | --- |
| `make_master.py` | makes `PART_tooling.mitcad` beside `PART.mitcad`: a linked copy of the part, scaled for shrinkage |
| `sketch_setup.py` | reads the user's sketches ("Parting line", "Slide N +X", "Lifter N +Y", "Pull") into the check's setup |
| `one_split.py` | **the way we suggest**: the whole mold as one Boundary Fill |
| `mold_blocks.py` | the older way: a chain of cuts, splits and joins; has clearances, stepped lifters and skirts the new one lacks |
| `pull_check.py` | moves every block a little along its own way and lists what it runs into |
| `component_files.py` | one design per mold component (core, cavity, each slide and lifter), derived from the tooling design |
| `linkcheck.py` | keeps the tooling design in step with a changed part (`test_linkcheck.py` is its test) |

All drive `mitcad-cli` and need nothing but Python. They write only `*_tooling.mitcad` files and, for `component_files.py`, new `NAME_core.mitcad` and the like. The part's own file is never written.

## A tooling design linked to its part

The part stays as designed. A separate tooling design links it, copies it once, scales the copy for shrinkage and holds the parting line, slides and
blocks. What we met with MitCad 0.93 (not tested again since; some may be better by now):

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
