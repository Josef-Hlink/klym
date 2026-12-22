# src/lib/topo/

Drawing half of the 3D segment view. `SegmentMap.svelte` owns the reactive
state (camera, viewport, hover, fetches); everything here is a plain function.
Each file's header comment explains its design. This file holds what spans
modules.

## Conventions

- Pure modules have a `*.test.ts` beside them. DOM-touching code
  (`buildTileImage`, `buildVectorTileImage`, `buildDemGrid`, `bakeHillshade`,
  `createTerrainGl`, `renderScene`) is untested by policy: pull logic you want
  to test into a pure helper.
- Geometry builders take a `Projector`, never `projectLLE` or camera state, and
  return numeric primitives in viewBox units. Their tests use an identity-style
  projector, `(lat, lon, ele) => [lon, -lat, ele]`.
- A new layer: builder → one-line `$derived` in the component → its position in
  `buildScene` → an ordering case in `scene.test.ts`.

## Hard requirements

- **The route never moves; the terrain gives way.** Toggling terrain must not
  shift the route by a pixel, so it is always drawn at GPS elevations.
  `conform.ts` bends and seats the DEM grid under it, and the Float slider sinks
  the whole terrain. Anything downstream of the fetch takes the seated grid, not
  the raw DEM. Tried and rejected: snapping the route onto the mesh (real climbs
  became dips) and lifting it off by a slope-limited offset (it hovered 30 m
  over the road).
- **Occlusion is the geometric mask in `visibility.ts`, never paint order.** The
  route draws on top of the mesh; hidden stretches drop out of the solid runs
  and come back as a ghost above the block walls. `scene.test.ts` locks the
  order (solid → dots → front faces → ghost). Two paint-level attempts
  (ray-dashed polylines, per-cell route runs woven into the painter) were
  artifact factories.
- **The near skip in that mask is small and constant.** Scaling it with pitch or
  relief x-rayed the route through whole foregrounds.
- **Per-frame updates are pixel writes, never DOM mutations.** Ad blockers
  re-match their injected CSS on every mutation, which made the SVG painter
  unusable in production while localhost was fine.

## Traps

- Camera math stays out of the shader: vertices arrive projected. Two copies of
  the projection would drift and the route would come off the mesh.
- `demEleAt` interpolates over the same NE–SW triangles `terrainGl.ts` draws,
  not bilinearly. The visibility test must see the rendered surface.
- DEM rows are uniform in Mercator y, not latitude. That is what maps grid
  vertices linearly onto the ground texture.
- `buildDemGrid` prefills with terrarium 0 m (`rgb(128,0,0)`). A UI grey would
  decode failed tiles to a +30 km spike.
- `computePaddedTileBBox` takes the larger of the 10% pad and the canvas-aspect
  extension. One pad value leaves bare grey margins.
- The thin anchor pass doesn't always reach the segment end, and shouldn't:
  `buildBoundaryAnchors` pins the end and every bin boundary.
- The DEM fetch is keyed on the original route. Feeding terrain elevations back
  into `slicedPoints` makes a fetch loop.
- The hover marker is appended at paint time, not in `buildScene`, so
  pointermove never rebuilds the op list.
- `slicedPoints` interpolates the exact start and end. Without that the route
  and the distance-driven features (anchors, hover) visibly diverge.
- The AWS terrarium tiles are a trial source, also used by the route map.
  `TERRARIUM_URL` is the constant to swap for a self-hosted archive.
