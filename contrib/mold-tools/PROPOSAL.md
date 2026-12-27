# Proposal: Mold Tools in MitCad

Code named here is at MitCad v0.97.0 (88257ad2e).

## Why

Anyone who makes plastic parts asks the same questions early: can this be molded, where is the parting line, does it need slides, and what does
the core look like. MitCad already has most of what is needed: Draft Analysis, wall thickness, Boundary Fill, Split Body, Scale, linked
designs, the plastic features. What is missing is the undercut, the decision which tool piece forms which face, and one command that ties it up.

We built that outside MitCad, first as instructions for an AI agent that called scripts. It turned out that nothing in it needs an agent:
every decision is a rule in code, and the agent only ran the steps in order. So it can be a normal, deterministic command.

## Principles

1. Same part, same answer. No random ids, no order that depends on the mesh, no model in the loop.
2. The user decides, the tool proposes. Every automatic choice states its reason and can be changed or drawn by hand.
3. The user's own sketch wins as long as it fits the part. When it no longer fits, say so and say what replaced it.
4. "Cannot be molded" is a result: where, how much, why. No blocks are built then.
5. Everything stays in the timeline and follows the part.

## The linked chain

This is how we work today, and what we would most like the wizard to set up by itself. Every level is its own file and links the one above.
Until now our mold components were bodies in the mold design; the script that gives each its own design is new and only lightly tested.

```
master design            sizes and outside shape, shared by all parts
  -> part                NAME.mitcad: linked to the master, at its real size, draft included
    -> mold design       NAME_tooling.mitcad: linked part, one derived copy, shrinkage, pull, parting,
                         shut-offs, slides, lifters, and the mold components as bodies
      -> mold components NAME_core, NAME_cavity, NAME_slide_1, NAME_lifter_1 ...: one design each,
                         derived from the mold design, for cooling, rods, screws and the like
```

- **Nothing flows back.** The mold never changes the part. The part does not know about its mold.
- **Shrinkage lives in the mold design only**, on the derived copy (`derive`, then `scale`). The part stays at its real size. Resin, supplier and shrinkage are
  parameters there, typed by the user, as they differ by supplier. The part's own material is kept apart from the molding resin.
- **The user's choices are saved there too**: pull, parting, slides, lifters. Making the mold again starts from them.
- **The mold is made again when the user asks**, not on every part change. The mold design records which version of the part it was made from
  and says when the part has changed since.
- Better to refer to the master's named planes and sketches than to picked faces, which can be numbered anew.

Scripts: `make_master.py` (part to mold design), `linkcheck.py` (resin, and what a part change did), `one_split.py` (the split), `component_files.py`
(one design per mold component).

What we saw when the part changed (the cover, splitting on 0.96.0):

| change | the mold made before, after its links were read again | made again by the script |
| --- | --- | --- |
| none | the same | the same |
| 6 mm taller | right down to the four component designs; the box keeps its old height | right, with a taller box |
| side window moved 8 mm | right | right |
| shrinkage 0.5 % to 2 % | **wrong**: the split warns, the lifter fails, three pieces no longer come free | right |

The last row is why the split should be a feature of its own. Our Boundary Fill picks its regions by saved points, and after the
change two points fell in one region; the box has a fixed size. A native
feature can apply the rules anew on each recompute, and size the box from the part.

## The wizard

One panel, seven steps, working in the linked mold design described above. Each step is already filled in when it opens, so a simple part is Next, Next, OK. Going back changes only what follows.

| step | shows | filled in automatically from | the user can |
| --- | --- | --- | --- |
| 1 Component | the body, resin, shrinkage | nothing: shrinkage is asked for, never guessed | make the linked mold design (default), or work in the part's own design |
| 2 Pull | an arrow, the part colored by cavity, core, undercut | the main axis that leaves least undercut (`guessPull`) | pick a face, axis or edge, flip |
| 3 Parting | the line on the part | the widest line of the outside (`waist`, `silhouette`) | pick a plane, a sketch, edges |
| 4 Shut-offs | each opening and where it is closed | openings between cavity and core, or behind a slide | choose the inner or outer side, pick a surface |
| 5 Slides and lifters | a list: direction, travel, faces | rules below (`suggestSlides`, `suggestLifters`) | add, remove, turn, draw the outline |
| 6 Block | the box | a margin round the part | sizes, a body of their own |
| 7 Check and split | findings, then the bodies and an open/close slider | see "The split" and "The check" | go to a finding, accept |

## Smart splitting: the rules

**Which piece forms a face** (`mold.ts`, `analyse`). For every bit of surface: free along the pull is cavity; free against it is core; else free along
a slide's direction is that slide; else moved by a lifter; else undercut. "Free" means two things: the surface does not lean against the
direction (0.5 degree allowed for the mesh), and nothing of the part stands in its way. The second is what Draft Analysis does not look for yet.

**Slides** (`suggestSlides`): undercut that opens straight sideways to the outside gets one slide per side, shared by all places on that side.

**Lifters** (`suggestLifters`): undercut on the core side that a short sideways move frees. Travel is the depth of the undercut plus 2 mm. If there is no
room to move, it is reported, not built. Neighbours that move the same way share one.

**The user's sketches** (`infer.ts`): each is tried on the part as it is now. It fits: used as drawn. It does not (parting line off the part or not at the
widest line, a slide that forms nothing): replaced by the geometry's answer, with the reason. What the drawn pieces leave locked is added
beside them.

**Cannot be molded** (`blockers`): undercut that no piece frees, with place, area and reason.

## The split: one Boundary Fill

Our first version is a chain of cuts, splits and joins (`mold_blocks.py`). It works, but every boolean is a chance to fail and needs its own repair.
`one_split.py` does it in one `boundary_fill`. The tools are the box, the part, the parting plane, and the envelopes and shut-off planes of slides
and lifters. `Kernel::boundary_regions` gives each closed region with a point inside it, and the point decides, first match wins:

| the region is | it becomes |
| --- | --- |
| inside the part | nothing |
| inside a slide's envelope, outside its shut-off | that slide |
| inside a lifter's envelope | that lifter |
| below the parting plane | core |
| above it, reaching the sides of the box | cavity |
| above it, closed in by the part | core |

The pieces share their faces and add up to the box minus the part by construction. The cover in the picture has 9 regions; finding them took
about 30 ms and the whole script 0.4 s. As Boundary Fill also takes surfaces, a stepped or curved parting surface or shut-off is another tool in the
same call, and the rules stay as they are ("below the plane" becomes "on the core side of the parting surface"). We have not built that part.

## The check

- The pieces' volume is the box minus the part.
- Each piece moves free of the part along its own way (`pull_check.py`). Volumes that add up do not prove this: we had a lifter with
  trapped steel whose volumes added up exactly.
- Draft of every face against the piece that forms it, not only against the main pull. Wall thickness.

## Where it fits in MitCad

| piece | where it could go | built on |
| --- | --- | --- |
| A. Undercut in Draft Analysis | `core/model-leaves/src/print_analysis.rs`: a fourth `DraftClass`, beside `drafts` | the `Bvh` and ray code the thickness analysis in that file already has |
| B. Which piece forms which face | the same crate, a query beside `draft_analysis` (`core/model-api/src/print.rs`) | A, for several directions |
| C. Suggested pull, parting, slides, lifters | a query with reasons; plain Rust, no kernel needed | B; `mold.ts` and `infer.ts` translate directly |
| D. The split as one feature | `core/model/src/features/`, like `split_for_bed.rs` (one feature, many named bodies) | `Kernel::boundary_regions`, `Kernel::boundary_cells` |
| E. Parting line as a curve, parting and shut-off surfaces | the silhouette curve of issue #1955 | `Kernel::face_silhouettes`, `ruled_surface`, `patch`, `extend_surface` |
| F. The linked mold design | made by the wizard from the part; "part changed since" mark and an Update Mold command; components to their own designs | `insert_component`, `derive`, `scale`, `links`, `update_link` |
| G. The wizard | a command panel that edits D and F | A to D, F |

**A is useful alone**, to everyone who opens Draft Analysis, and is the smallest. A to D make a first version for parts with a flat parting plane. A
suggestion for D: store the user's choices and the chosen pieces in the feature, not the suggestions, so that a later change of the rules never changes an old design.

## Test answers you can use

- `example/run.py`: seven parts made by MitCad commands, with the number of slides and lifters and whether they can be molded.
- `check/test/mold.test.ts`: 43 tests with fixtures, among them user sketches that no longer fit.
- `engine/bench/parts.py`: 20 parts (plates, ribs, bosses, side holes, barbs, snap ledges, tubes, a pulley, a bent tube, a closed ball) with the
  pull, slides and lifters a mold maker would choose.

## Limits, so that nothing here is taken for more than it is

- The parting is a flat plane. No stepped or curved parting surface.
- The splitting scripts pull along Z only. The check itself takes any direction.
- A shut-off behind a slide works for flat walls only (`one_split.py`).
- Lifters are straight blocks, without their angle or rod. No draft on the blocks' own sides, no cooling, gates, ejector pins or mold base.
- One shrinkage for all directions.
- `one_split.py` does not have the clearances, stepped lifters and skirts that `mold_blocks.py` has.
- On complicated real covers the check has reported undercuts and lifters that were not needed, and a boolean of the older chain has failed. The
  check works on triangles; exact faces inside MitCad should do better.
- The rules come from mechanical design practice and made-up parts. No mold was cut from this output, and a toolmaker has not reviewed it.
