# Split lines and tool view

Used by `POST /api/v1/sessions/:id/tooling` in mitcad-webd. The server exports the visible design as STEP
(cached by content) and runs one of these with `cadpy` (build123d + numpy + scipy + trimesh):

- `analyze.py DESIGN.step OUT.json`: split lines where outside parts meet (on a tangent/sharp edge, or across a face)
  and mould tool lines (cavity/core parting, side slides) of the larger outside parts. Viewer: Display menu, "Split and tool lines".
- `blocks.py DESIGN.step BODY OUT.json [x,y,z]`: solid cavity, core, slide and lifter blocks round one part, pulled along Z,
  and the faces that cannot be moulded as drawn. Viewer: right-click a body, "Open tool view".

Both print `PROGRESS fraction stage` lines. A sketch from the geometry: no draft, cooling or ejectors.

Server settings (environment): `MYCAD_TOOLING_CACHE` (result cache), `MYCAD_TOOLING_SCRIPTS` (this folder),
`MYCAD_CADPY` (interpreter), `MYCAD_JOB_WRAPPER` (optional command put in front, e.g. a load guard).
