# CLAUDE.md

Context for future Claude sessions working on klym.

## What klym is

A local-only, single-user web app that turns GPX files into
climbfinder.com-style colored-bar climb profile images. Users select
climbs with two markers on a synced map + elevation chart; an
autodetector (`src/lib/climbs.ts`) suggests candidate climbs and
descents which the user can preview on hover, open directly (ephemeral
explore view — no saving), or load into the markers to adjust.

Remote: `Josef-Hlink/klym` (private, MIT).

## Stack

- SvelteKit 2.57, Svelte 5.55, Vite 8, TypeScript 6
- Tailwind CSS v4 via `@tailwindcss/vite` (no config file; import in `src/app.css`)
- MapLibre GL 5 (OSM raster tiles, no token required)
- uPlot 1.6 (interactive elevation chart in the route viewer)
- `fast-xml-parser` (GPX parsing server-side)
- PostgreSQL via `postgres` (postgres.js), owner-scoped (see Storage below)
- `@sveltejs/adapter-node` — emits `build/` (`node build/index.js`) for
  self-hosting; deployed via a Nix flake + NixOS module (see `HOSTING.md`)
- Vitest 4 for the pure helpers under `src/lib/`, plus a postgres-gated
  integration suite for `src/lib/server/storage.ts`

Package manager is **pnpm**. Use `pnpm <script>`, not `pnpm exec <tool>`.

## Commands

- `pnpm dev` — dev server (user keeps one running in a separate tmux
  window during sessions; don't start another). Pinned to **port 1047**
  with `strictPort` (1047m = Strava-verified Alpe d'Huez elevation gain).
  On maria klym lives in **zones** (served at
  `https://klym.<zone>.dev.hlink.dev`): `zone env <zone> klym` writes
  `DATABASE_URL` (TCP, `postgresql://jdham@localhost:5432/klym`) plus
  `KLYM_WEB_HOST` / `KLYM_WEB_ALLOWED_HOSTS` / `KLYM_HMR_CLIENT_PORT` into
  `.env`, which `vite.config.ts` reads via `loadEnv`; unset, the dev server
  stays on 127.0.0.1. The devShell (`.envrc`: `use flake`) supplies node
  24 + pnpm.
- `pnpm check` — `svelte-kit sync && svelte-check`. Run this after every
  change; user has allowlisted it.
- `pnpm test` / `pnpm test:watch` — vitest. Run after changes to anything
  under `src/lib/` (helpers + topo modules); the suite is fast (< 1s).
- `pnpm build` / `pnpm preview`

## Routes

- `/` — upload + "Your routes" list + one collapsible list per builtin
  race, current race first ("Vuelta 🇪🇸 stages" open, "Tour 🇫🇷 stages"
  collapsed below it) (SSR on)
- `/routes/[id]` — route viewer: map + chart + marker UI + segments
  list (SSR **off** — MapLibre and uPlot both need the DOM)
- `/routes/[id]/segments/[segId]` — segment profile + export (SSR **off**
  for the same reason; rasterization also needs the DOM)
- `/routes/[id]/explore?from=&to=&name=` — the same profile view fed by
  query-param bounds instead of a saved segment (SSR off). Detected
  climbs/descents open here on click. Both pages are thin wrappers
  around `SegmentView.svelte`, which owns stats, section controls, the
  CF chart, the 3D topo map and the export menu.
- `/api/garmin/current?token=` + `/garmin/setup?token=` — the Garmin
  device feed and its one-time browser pairing page (see the Garmin
  integration note below). Both 401/404 unless `KLYM_GARMIN_TOKEN` is set.

Server loads (`+page.server.ts`) still run server-side even with
`ssr = false`; only HTML rendering is skipped.

## Storage (postgres, per-visitor)

`src/lib/server/storage.ts` is a thin mapping onto three tables, scoped
by `owner` (the anonymous `klym_sid` session id assigned in
`src/hooks.server.ts` → `locals.owner`). The connection handle, the
migration runner and the idle sweep live in `src/lib/server/db.ts`;
schema lives in `src/lib/server/migrations/*.sql`.

```
owners   (id = klym_sid, user_id, last_seen)
routes   (owner_id, id, name, points, bounds, …, builtin, created_at)
segments (owner_id, route_id, id, name, bounds…, created_at)
```

The exported API is unchanged from the in-memory era — same twelve
functions, same signatures, `owner` first, all `async` — so no call site
under `src/routes/` knows the difference.

**Points are split off the metadata on purpose.** `RouteData.points` can
be ~50k objects; `listRoutes` returns `RouteSummary` (everything *except*
`points`/`bounds`, plus `pointCount`). Keeping the arrays in their own
column with `point_count` denormalized means rendering the homepage never
reads a points blob. They're stored as JSON `text`, not `jsonb` —
nothing queries inside them, and jsonb would pay a parse/reserialize cost
both ways for structure we never use.

Migrations are inlined into the bundle by `import.meta.glob(…'?raw')`,
the same trick `builtin.ts` uses for the GPX stages — `adapter-node` only
emits what Vite bundles, so loose `.sql` files under `src/` would never
reach `build/`. The runner applies un-applied files in filename order,
one transaction each (postgres has transactional DDL, so a failure rolls
back whole), tracked in `_migrations`. It runs from `db()` on first use:
once per process, before the first query, awaited by every caller. A
database that is down leaves klym down — deliberately, rather than
silently serving an empty store.

`DATABASE_URL` is a libpq-style socket DSN
(`postgresql:///klym?host=/run/postgresql`). **postgres.js does not
understand that form** — it reads only the URL's host component and
forwards `?host=` as a startup parameter, which the server rejects — so
`db.ts` lifts the socket path into an explicit option. Keeping the libpq
spelling means the same value works with `psql`/`pg_dump`.

In production the connection has no password and needs none: the unit
runs `DynamicUser = true`, which creates a transient user named `klym`,
and peer auth over the socket maps that onto the `klym` role. See
`HOSTING.md`.

Caps (`MAX_ROUTES_PER_OWNER`/`MAX_SEGMENTS_PER_ROUTE`) are abuse bounds
now rather than memory bounds; overflow evicts the owner's oldest.
Owners idle for 90 days are swept, cascading to their routes and
segments. Ids are slugified names, unique per scope (routes per owner,
segments per route); conflicts return 409 inline.

`storage.test.ts` covers all twelve functions plus the builtin overlay
against a real database, gated on `DATABASE_URL` so `pnpm test` stays
fast and pure without one:
`createdb -h /tmp klym && DATABASE_URL=postgresql:///klym?host=/tmp pnpm test`.

> Was filesystem-backed (`data/<route-id>/…`) through M9, then an
> in-memory `Map` through M12. The old `data/` dir is still orphaned and
> gitignored. See `HOSTING.md`.

### Builtin example routes (`src/lib/server/builtin.ts`)

The 2026 Vuelta a España and Tour de France, 21 stages each, bundled as
GPX under `src/lib/server/{vuelta,tdf}-2026/` (committed; whitespace and
trailing zeros slimmed, data untouched; source
`cdn.cyclingstage.com/images/{vuelta-spain,tour-de-france}/2026/stage-{n}-route.gpx`
— re-download to refresh; slimming is: collapse whitespace between tags,
strip trailing zeros from `trkpt` lat/lon and `<ele>` only — `<bounds>`
keeps its padding — one trailing newline). Their traces are
approximations and a few drift from the official route book: Vuelta stage 20 is ~19 km short (it
predates the El Duque reroute that replaced Hazallanas), Vuelta stage 8
~10 km short and TdF stage 6 ~57 km short. Loaded via
`import.meta.glob('./*/stage-*.gpx', '?raw')`, parsed once per process on
first access, shared **read-only by reference** across all sessions —
zero per-visitor memory.

Everything race-specific lives in the `RACES` table (id prefix, label,
flag, GPX dir, time zone, homepage `defaultOpen`, stage list) and the
homepage renders them in `RACES` order, so adding
a race is data-only: drop slimmed `stage-NN.gpx` files in a new sibling
dir and add an entry. Ids are `{race.id}-stage-{n}`;
`listBuiltinRaces()` feeds the homepage one group per race and
`todayStageId()` scans all races in their own time zones;
`builtin.test.ts` guards the tables, the route-book distances and that
every bundled file parses.

Storage integration: `readRoute`/`routeExists` fall back to the registry
(session first, so nothing shadows a user's own data), which makes the
viewer, explore and segment pages work unchanged. Rename/delete miss it
and 404. Saving a segment on a stage materializes a *hidden* per-session
`RouteRecord` (`builtin: true`, route shared by reference, skipped by
`listRoutes`) so segments stay per-visitor without the stage appearing
under "Your routes". The homepage marks today's stage (`todayStageId()`,
each race in its own time zone) with a yellow badge.

## Key design decisions

- **Manual crop first; autodetect assists.** The two-marker UX stays
  primary. `src/lib/climbs.ts` detects candidate climbs and descents;
  the route viewer lists them with hover preview, whole-card click to
  the explore view, and a pencil "Adjust" that loads the bounds into
  the markers — it never places markers or saves segments on its own.
  Detections are never saved: exploring is ephemeral by design — a
  detection is cheap to recompute and re-open from its URL, so only
  manual crops become segments.
- **Durable, per-visitor storage in postgres.** Hosted multi-user without
  login: each visitor gets an isolated sandbox keyed by the `klym_sid`
  cookie, which is now persistent (one year) so a returning visitor gets
  their routes back — the cookie has to outlive the browser session or
  durable rows are pointed at by an id nobody keeps. Anonymous owners
  carry a nullable `user_id` so real accounts can land without breaking
  them. See `HOSTING.md` and the Storage section above.
- **500m default bucket.** The CF bar resolution. Bin size is configurable
  per segment view but not per route.
- **50m elevation smoothing for cumulative ascent.** Raw GPS elevation
  summed naively over-reports by ~2×. We smooth, then sum positive
  deltas. Lives in `src/lib/elevation.ts::computeTotalAscent`.
- **Gradient color scale** (`gradeColor(grade, theme)` in `elevation.ts`):
  any downhill (grade < 0%) is always slate gray; the climbing range is a
  per-theme list of `{ below, color }` bands (first band whose `below`
  exceeds the grade wins). `COLOR_THEMES` lists the presets: `klym` (seven
  warm stops at half-integer cutoffs, yellow → dark red), `giro` (seven
  maglia-rosa pinks on the same cutoffs), and `tdf` — the official ASO
  Tour scheme, a coarse four-band road line **green < 3% ≤ blue < 6% ≤
  red < 9% ≤ black** at integer cutoffs (the yellow in ASO profiles is
  just the silhouette fill, not a band). Themes may differ in band count
  and cutoffs. The theme is a `SegmentView`-level control (Colors),
  threaded into `SegmentProfile`, `SegmentMap`, and the topo `geometry.ts`
  builders; the route viewer and its chart stay on the `klym` default.
  Shared across the hover tooltip, stat pills, and the CF image bars.

## Invariants

- `markerA` ≤ `markerB` always. Directional placement (click left of A
  sets A, click right of B sets B, clicks inside are ignored) and drag
  clamping (A can't cross B, B can't cross A) both enforce this.
- Crop min length 10m — shorter selections don't produce cropStats and
  the Selection panel stays hidden.

## Non-obvious technical notes

### Climb autodetection (`src/lib/climbs.ts`)

Pure module, vitest-covered. Pipeline: resample at 25m → moving-average
smooth → collect runs of steps whose grade clears `climbGrade` →
**tier-1 bridge** short, near-lossless breathers (`maxGapM`/
`maxGapLossM`, merged stretch must still average `minAvgGrade`) —
seamless, never yields parts → drop candidates under the length / gain
/ grade / score floors → **tier-2 join** adjacent *qualified* climbs
across a real interruption (flat shelf or descent): gap ≤
`joinGapFrac` × combined children length, capped at `maxJoinGapM`, loss
≤ `joinLossFrac` × combined gain, and the merged span must itself clear
the floors. Joined parents keep the children as `climb.parts` (leaves
only, one level; parts tile the parent) so the UI offers A, B, *and*
A+B; rows with parts get a "N parts" expander and part saves are
suffixed ("Climb 5a"). The two tiers carve gaps into three regimes:
breather → one seamless climb; real interruption → one climb with
parts; bigger → separate climbs. Gap budgets are relative on purpose —
a flat 15 m loss cap can never join two real climbs over a real
descent, and per-gap absolute budgets let chains of tiny runs bridge
unlimited mush while one honest shelf splits (the pre-redesign bugs).
Three presets (`DETECTION_PRESETS`):
strict / balanced / sensitive — strict tier-1-bridges *bigger* gaps
(long alpine climbs survive their false flats in one piece), sensitive
uses small gaps so neighboring kickers stay separate. Scoring is
Strava-style (`lengthM × avgGrade%`, cat 4 at 8 000 up to HC at 80 000,
categories require ≥ 3% avg) plus a FIETS index; sanity-checked against
the old `data/` GPX files (Alpe d'Huez comes out 13.9 km @ 8.0%, HC,
FIETS 9.7, one piece, no parts).

Descents: `detectDescents` mirrors the elevation (negate), runs the
same pipeline, and flips the stats back — `gainM`/`avgGrade`/`maxGrade`
come out negative (gainM is the net drop), `startEleM` is the high
start and `topEleM` lands on the *bottom* of the descent. Category
still grades severity on the same score scale but descent badges and
bands render uniformly gray in the UI for now.

In the route viewer, detection runs client-side in `$derived`s. The
"Detected climbs" panel and the collapsed-by-default "Detected
descents" panel share the segment-row hover-preview plumbing (all feed
one `previewRange`) and one row snippet (`detectionRow`); row keys are
namespaced (`c3`, `c3:1`, `d0`). Both shade bands on the elevation
chart via the chart's `regions` prop, with separate eye toggles
(climb bands default on and category-tinted, descent bands default
off and gray). The whole row is a stretched link (absolute-inset span
inside the anchor; buttons float above with `relative z-10`) to the
explore view — detections are never saved.

### uPlot cursor/value offsets

`u.valToPos(val, 'x')` returns CSS pixels **relative to the plotting
area** (inside the axes), not the outer `.u-wrap`. My overlays in
`ElevationChart.svelte` sit in a `position: relative` wrapper that
starts at the uPlot root, so I add `u.bbox.left / uPlot.pxRatio` to
every valToPos call used for marker / tooltip positioning. Same for
`u.cursor.left` — it's plot-area-relative too.

`uPlot.pxRatio` is a **static** class property, not an instance one.
Typing it as `u.pxRatio` will fail svelte-check.

### Chart click handling

uPlot absorbs `click` on `.u-over` in some circumstances. The route-
viewer chart uses `onpointerdown` on the wrapper instead, which fires
reliably. Chip drag uses `setPointerCapture` so drags stay smooth even
when the cursor leaves the chip's bounding box.

### Map ↔ chart hover and map pin drops

`hoverDistM` is one shared two-way binding: `ElevationChart` writes it
from uPlot's cursor, `RouteMap` writes it from a plain map `mousemove`.
The map side snaps: nearest track point by cos(lat)-scaled degree
distance, accepted only if it projects within `SNAP_PX` (30) screen
pixels of the pointer — deliberately not a track-layer event, so users
don't have to hit the 7px line pixel-perfectly. Map clicks place
markers through the same `snapToTrack`. On the chart side, when
`hoverDistM` is set but uPlot's cursor is idle (`cursorLeft == null`,
i.e. the hover came from the map), the chart draws its own indicator
line and reuses the regular tooltip at `valToPos` of that distance.

### Marker chips (A/B)

Pill-shaped buttons below the x-axis. The vertical line into each chip
overlaps the chip's top half (chip is `z-20`, line `pointer-events-none`
with no z), so the line visually "pins" into the chip head.

Click (no drag) = delete. Drag (> 4px movement) = move. Threshold lives
in `DRAG_THRESHOLD_PX` in `ElevationChart.svelte`.

### Segment-row hover preview

On `/routes/[id]`, hovering a row in the segments list previews its A/B
markers on the map + chart via derived `displayMarkerA` / `displayMarkerB`.
While previewing, interaction callbacks (place/remove/move) are passed
as `undefined` so the user's own markers stay put.

### PNG export

`svgToPngBlob` in the segment page serializes the SVG to a base64 data
URL, loads it into an `<img>`, draws to a 2× canvas with a white
background, then `canvas.toBlob`. Copy-to-clipboard uses the same blob
via `navigator.clipboard.write([new ClipboardItem(...)])`, and "Share
image…" (only where `navigator.canShare({ files })`) hands it to the
share sheet. SVG download is just `Blob([xml])` with `image/svg+xml`.

The PNG starts rendering when the Export menu **opens**, and Copy passes
the blob to `ClipboardItem` as a promise: iOS rejects clipboard writes and
`navigator.share` that come after an `await` in the tap. Exports are
always the full 1600×800 layout — when the on-screen profile is the
compact phone layout, `SegmentView` mounts an offscreen `layout="full"
static` copy just for the export (`exportSvg`).

The chart's branding block is **inlined as polygons/paths** in
`SegmentProfile.svelte` (the mark from `static/logo.svg`, the wordmark
glyphs via `KlymWordmarkGlyphs.svelte`) so it survives serialization
without a separate `<image href>` round-trip. CSS classes are not
preserved when an SVG is rendered from a data URL — only inline
attributes and direct presentation styles. Anything you want to be
visible in the export must be encoded that way.

### Branding

Brand assets live in `branding/` (mark variants + the "klym." wordmark,
one Archivo-Black glyph per logo colour; gradient wordmark kept as an
alternate). `/branding` is a throwaway unlinked gallery page. In-app:
`KlymWordmark.svelte` (homepage header), `KlymBrand.svelte` (mark +
"klym" link, top-right of route/segment pages), and
`KlymWordmarkGlyphs.svelte` (bare `<path>`s, `namespace="svg"`, shared
by the wordmark component and the profile export; optional `fill` prop
renders all glyphs monochrome). The profile's branding block keeps the
mark as the only coloured element: mark above black wordmark at equal
width, big black section name beside the mark (matching its height),
small gray route name beside the wordmark (`routeName`/`sectionName`
props).

### SegmentMap (3D segment view)

Lives at the bottom of the segment page. No MapLibre — every pixel is
hand-computed. The component owns reactive state (camera, viewport,
hover, tile fetch); all the math lives under `src/lib/topo/`
(projection, tiles, geometry, scene, viewport — each with co-located
tests). **See `src/lib/topo/CLAUDE.md` for the module map and in-dir
conventions.**

The painter is canvas, not DOM: `scene.ts` reifies the paint order as
a tested op list from the derived geometry (numeric `pts`/`verts`/
`quads`, viewBox units) and `paint.ts` executes it onto three stacked
canvases — a 2D canvas for what paints before the terrain mesh (the
block's back walls), a WebGL canvas for the mesh (`terrainGl.ts`), and
the main 2D canvas for everything else, with the view transform baked
into the CTM (stroke widths/dashes stay in viewBox units). The mesh is
one indexed draw call of already-projected vertices (no camera math in
the shader), redrawn only when mesh, texture or view change, and its
canvas's CSS opacity is the terrain opacity (group-opacity semantics).
It was once ~1100 clipped `drawImage` calls per frame on the 2D canvas
— 90% of frame time while rotating or panning. Per-frame updates are
pixel writes — no DOM mutations, so browser-extension cosmetic
filtering (AdBlock's injected CSS made the original SVG painter
unusable in prod) has nothing to re-match. Ground textures are passed
as canvases (`TileImage.source`), never data URLs. The hover marker is
appended at paint time rather than into the scene, so pointermove never
rebuilds the op list. No WebGL → no terrain (flat ground instead).

The non-obvious bits worth knowing at the app level:

- **Projection is orthographic** and `depth` (rotated z) drives
  painter's-algorithm ordering for polyline runs and earth-block faces.
- **OSM ground via an affine transform.** Orthographic projection
  preserves parallelism, so the planar tile-image rectangle stays a
  parallelogram under any rotation — one affine matrix places it,
  rather than per-pixel resampling.
- **Two anchor passes.** A thin uniform-density layer steps every 250m
  for visual depth cues independent of GPX point density. A thicker
  coloured layer fires at every bin boundary, which is also what pins
  the segment end (the thin pass stops on overshoot, so its last
  anchor isn't always at `endDistM`).
- **Slice clamping.** `slicedPoints` interpolates exact start/end
  points via `findPointAtDistance` so the route polyline ends in the
  same spot as distance-driven features (anchor lines, hover);
  otherwise the two visibly diverge.
- **Terrain ground (default on).** The flat ground image becomes a DEM
  heightfield: `dem.ts` fetches AWS terrarium tiles (trial source, same
  as the route map's MapLibre terrain — swap the URL const once the
  self-hosted DEM archive lands) into a Mercator-uniform vertex grid
  (96 cells long axis) whose UVs map 1:1 onto the ground texture;
  `terrain.ts` projects the vertices and builds block side faces that
  follow the DEM edge profile (front/back split around the mesh).
  `hillshade.ts` bakes a lambert shade into the texture once per
  texture/grid. All four ground sources work as the mesh texture; the
  DEM doesn't refetch on source switch or resize. DEM failure falls
  back silently to the flat ground. `tileFadeOpacity` applies only to
  the flat ground; terrain stays opaque edge-on (that's the payoff). No
  route shadow in terrain mode (the hillshade carries the depth cue). A
  **Terrain opacity** slider ghosts the mesh.
- **The route never moves; the terrain gives way.** Hard requirement:
  toggling terrain must not shift the route by a pixel, so the route is
  always drawn at its GPS elevations (there are no "render points").
  The DEM never agrees with GPS (≈ 7 m rms, up to ~25 m on the stage-9
  climbs, more on a coarser mesh), so `conform.ts` bends the mesh
  instead: `conformGridToRoute` solves a smooth correction field (hit
  the route, stay smooth, fade to a uniform datum shift ~400 m away;
  conjugate gradient, a few ms, once per grid/route) and
  `seatGridUnderRoute` then lowers whatever still pokes above the line.
  Result: the route rides ~1–2 m above the surface. The **Float**
  slider (0–50 m, default 5 = visibility's clearance, the least that
  keeps a route on level ground solid at any pitch) sinks the whole
  terrain as one sheet. Snapping the route onto the mesh (the original
  design) drew real climbs as dips; lifting the route off it by a
  slope-limited offset fixed the shape but left it hovering 30 m over
  the road — both tried, both rejected.
- **Ridge occlusion is a GEOMETRIC MASK, never paint order.** The route
  always draws ON TOP of the mesh as full continuous polylines;
  `visibility.ts` marches the view ray per route point over the
  triangulated DEM and stretches that are clearly behind terrain are
  dropped from the solid runs. A clearance margin, a small CONSTANT
  near skip (~one DEM cell — only absorbing sub-cell roughness; it must
  NOT scale with pitch or relief, that x-rayed whole foregrounds), and
  island smoothing keep the mask stable. A route on its camera-facing
  slope never self-occludes in a ray test (terrain falls away along the
  ray), so no painter-era protections are needed. The front block faces
  draw AFTER the solid route and dots — the earth block is solid, so
  anything overlapping a side wall is swallowed. On top of the faces, a
  0.22-opacity ghost redraws everything the viewer can't see solid:
  mask-hidden stretches plus wall-covered ones (`pointInPolygon`
  against the front faces' `verts` — the walls aren't terrain, so the
  mask can't know them), dilated by one point so ghost runs share their
  boundary point with solid runs. Anchors and endpoint dots follow the
  mask; only the hover marker sits above the ghost. The whole
  interleave (solid → dots → front faces → ghost) is locked as data by
  `scene.ts` + scene.test.ts, so it's painter-independent. Two
  paint-level approaches (per-pixel ray-dashed polylines, then
  painter-interleaved per-cell route runs) were tried and abandoned in
  the SVG era as the record of why not: stroke width, translucent
  shadows and supporting-slope burial make paint-level occlusion an
  artifact factory.

### SegmentMap controls and 2D/3D toggle

- **Bottom-left**: Map toggle (OSM tile + earth block).
- **Bottom-right**: Drapes toggle, Anchor-lines toggle, Terrain toggle
  (mountain icon; hover popover with the Float and Opacity sliders),
  Vertical exaggeration popover (Windows-volume-control style — square
  button shows current `n×`, hover opens a vertical slider via
  `writing-mode: vertical-lr; direction: rtl;`), 2D/3D toggle pinned
  rightmost. All but the 2D/3D toggle hide in 2D mode.
- **2D/3D pose memory**: `is3D` is `pitch > 0.01`. An effect mirrors
  live `(pitch, yaw)` into `(savedPitch, savedYaw)` while in 3D, so
  flatten-and-restore works even for poses reached via drag rather
  than the toggle. Default 3D preset is `Math.PI / 4` if there's no
  saved pose yet.
- **Resize handle**: bottom-right corner, document-level pointer
  listeners (not `setPointerCapture`, which would steal events from
  uPlot or the canvas hover hit-testing). When the user has resized,
  `dimensions.canvasAspect` is recomputed from `wrapperWidth /
  userHeight` so the projection refits without letterboxing.
- **Reset view** appears top-right when zoom/pan/rotation differ from
  defaults. Doesn't touch `zExaggeration` or saved 3D pose.
- **Fullscreen** (top-right, beside Reset view): the browser's element
  fullscreen where it exists, a `fixed inset-0` overlay where it doesn't
  (iPhone). The box takes the visual viewport's height, the page can't
  scroll underneath, a placeholder keeps the page's height and the scroll
  position is restored on exit; Esc or the button leaves. In fullscreen one
  finger pans (there's no page to scroll), a tap still reads.
- **Shape changes keep the framing**: when `dimensions` change (fullscreen,
  resize handle, rotation) `refitViewport` (viewport.ts) re-defaults a view
  at rest and keeps a zoomed/panned one on the same content.

### Cross-component hover

`SegmentProfile` and `SegmentMap` each expose a `hoverDistM`
`$bindable` (live distance under cursor) and accept an
`externalHoverDistM` prop (peer's hover, drives a halo highlight on
the corresponding bar/polyline section). Parent wires them through
**two separate state vars** (`mapHoverDistM`, `chartHoverDistM`) — do
NOT bind both ends to the same variable, that would loop.

### Garmin integration (`garmin/` + `/api/garmin`)

A Connect IQ **data field** for the Edge 540 ("klym on the handlebars"):
whole-route profile with a you-are-here marker, auto-switching to a
ClimbPro-style view inside a detected climb — a **2 km window sliding
with the rider at 20%** (400 m behind, 1.6 km ahead), drawn as a
silhouette of the DP-simplified profile
(`garmin/source/Sections.mc`, the device sibling of
`computeAdaptiveBins`; the silhouette renders the section *chords*, so
it's inherently smoothed) colored by klym's grade bands with % labels,
plus the whole climb as a 500 m colored-bar strip bracketing the
on-screen slice. Rider = ring dot on the silhouette surface. Route
sections are cached once per load, climb sections once per climb entry.
Monkey C, built with a Makefile in `garmin/` (SDK is a manual SDK
Manager install; the devShell supplies the JDK — see `garmin/README.md`).
Distributed via the **Connect IQ store** (`make package` → `bin/klym.iq`
→ developer dashboard): store binaries are public, so the server URL and
token are Connect IQ **app settings** (`resources/settings/`), read via
`Application.Properties` with compile-time `Config` overrides that only
sim builds fill in (sideloading exists but the Edge x40 MTP write path
is unreliable — read-only state, all stacks/OSes). Two sim-only dev
aids: `make sim-config DEMO=true`
bakes a self-riding mode (rides the loaded route when there's no GPS
fix), and `garmin/preview/preview.html` is a JS/canvas port of the
renderer for browser-side design iteration — **keep it in sync with
Renderer.mc by hand**.

Web side: `buildGarminPayload` (`src/lib/garmin.ts`, pure + tested)
resamples a route onto one fixed step (≤ ~1200 samples) and emits
compact integer arrays — elevation in **decimeters**, lat/lon ×1e5,
climbs as `[startM, endM, cat, avgGrade10, gainM, maxGrade10]` tuples
(cat: 0 uncat, 1='4'…5='HC') — because the Edge 540 gives a data field
only ~125 KB and Monkey C dictionaries have brutal per-key overhead.
The device computes bar grades from the elevation array itself.

Flow: "Send to Garmin" (route viewer header, form action
`sendToGarmin`) pushes the payload into a single in-memory slot
(`src/lib/server/garmin.ts`, outside session storage — the device has
no cookie); the field fetches `GET /api/garmin/current?token=…` via the
paired phone. Everything is gated on the `KLYM_GARMIN_TOKEN` env var
(`$env/dynamic/private`; `.env` has `devtoken` for dev): unset = feature
off; the send button only renders when the browser holds the pairing
cookie from `/garmin/setup?token=…`. The client's *current* detections
travel in a hidden `climbs` form field (WYSIWYG with the preset picker)
through `sanitizeGarminClimbs`. Slot empties on every restart/deploy —
re-send before riding. `garmin/source/Palette.mc` mirrors the klym
THEME_BANDS + categoryColor values; keep them in sync by hand.

### Phones and touch

Every view works under a finger at 390px (verified with emulated touch:
taps, scrubs, pinches, twists, chip drags). The rules:

- **No text selection** (`app.css`): `body` is `user-select: none`; inputs,
  `<code>` ids and `.selectable` opt back in. `html` is `touch-action:
  manipulation` (no double-tap zoom). Inputs are `text-base sm:text-sm` —
  iOS zooms the page into any input under 16px.
- **Charts scrub, pages scroll.** A chart's hover goes through
  `use:scrub` (`src/lib/scrub.ts`, the same action as forj): touch-action
  `pan-y`, a tap reads, a sideways drag scrubs, the reading holds after
  lift until a touch lands elsewhere, a vertical swipe scrolls the page
  (pointercancel clears). Hit-testing is by position over the whole plot
  — a touch is implicitly captured by what it lands on, so per-element
  enter events never fire under a finger. Tooltips lift ~44px above a
  finger.
- **Route chart** (`ElevationChart`): uPlot's cursor only follows a mouse,
  so touch drives it via `u.setCursor`. Tap = place marker (as a click
  does), sideways drag = scrub without placing, two fingers = pinch-zoom /
  pan the x range. Chips are `touch-none` with an enlarged `before:` hit
  area; while dragged the readout follows the chip; `pointercancel` ends
  a drag without deleting the marker. Not sticky below `sm` (it would
  eat half the screen) — Adjust scrolls it back into view instead.
- **Route map**: `cooperativeGestures` on coarse pointers (one finger
  scrolls the page, two move the map); snap radius 44px.
- **CF profile**: below 640px the on-screen SVG switches to a compact
  800×640 layout with larger type and thinned km labels (`LAYOUTS` in
  `SegmentProfile`); the export layout is untouched.
- **Topo**: one finger = page scroll / route readout; two fingers =
  camera via the pure `src/lib/topo/touch.ts` (pinch zoom around the
  midpoint + midpoint pan, twist past a ~10° dead zone = yaw, and in 3D a
  vertical slide = tilt, Google-Maps style). The mode is judged on the
  pair's midpoint, spread and angle, not per finger (fingers start
  staggered), and a gesture that committed to pan/zoom can still become a
  tilt within its first 60px of travel (`regradeTwoFinger`; the pan, zoom
  and any rotation a lagging finger caused are undone). A non-passive `touchmove` listener
  claims multi-touch moves, or `pan-y` would let the browser scroll under
  the tilt. In fullscreen one finger pans instead (`touch-none`). Popovers open on tap (`controlPointer` remembers what pressed
  a control) and hang off the toolbar; controls grow to 36px on
  `pointer-coarse:`. Default height is near-square below 640px.
- Phone-only copy/sizing uses Tailwind's `pointer-coarse:` variant, not
  breakpoints, when it's about the finger rather than the width.

## UI conventions

- Tailwind only, no component library.
- Icons are inline SVG (Lucide paths), 3.5×3.5 sizing in stat labels.
- Gradient pills use white text on the colored background — yellow end
  of the scale is saturated (`#eab308`, not pale amber) so the text
  stays legible.
- Buttons: primary = `bg-neutral-900 text-white`, secondary = ghost text.

## User preferences (see also `~/.claude/projects/.../memory/`)

- Editor is Neovim, not VSCode. Don't commit `.vscode/`.
- `git` without `-C`; cwd is always the repo root.
- Prefer `pnpm <script>` over `pnpm exec <tool>`.
- UI/UX polish goes after functional correctness — the user will say
  when to polish.
- Don't force-push or amend published commits unless explicitly asked.

## Milestones shipped

M1 scaffold · M2 GPX upload + parse · M3 route viewer · M4 two-marker
crop · M5 save / list / delete segments · M6 CF-style image + export ·
M7 route/segment management (rename + delete + adjust) · M8 SegmentMap
3D topo view (OSM ground, anchor lines, 2D/3D toggle, resizable) ·
M9 topo split into testable modules under `src/lib/topo/` (projection,
tiles, geometry, viewport) + vitest suite covering elevation/geo/slug
helpers and all four topo modules (~120 tests) · M10 self-host:
adapter-node, anonymous per-visitor sessions (`hooks.server.ts`),
in-memory owner-scoped storage, Nix flake + NixOS module + hosting guide
(`HOSTING.md`); deployed live behind a Cloudflare Tunnel · M11 climb
autodetection in the route viewer (`src/lib/climbs.ts`): two-tier gap
bridging, expandable parts, hover preview + quick-save, three sensitivity
presets (see the autodetection note above) · M12 Garmin Connect IQ
integration (`garmin/` + the send/fetch endpoints; see the Garmin note
above) — web side live-verified, device field written but pending the
one-time SDK install for simulator/on-bike verification. · M13 durable
storage: postgres on esther, owner-scoped schema + bundled migrations
(`src/lib/server/db.ts`), persistent `klym_sid` cookie, gated integration
suite.

## Next milestone (planned)

M14 Strava sign-in + route/activity import (OAuth2). Routes via
`/routes/{id}/export_gpx` reuse `parseGpx` as-is; activities via
`/activities/{id}/streams` map to `RoutePoint[]` and carry HR/power/
cadence natively. The HTTPS callback URL it needs is already live:
`https://klym.hlink.dev`.
Caveat: Strava caps new apps to 1 athlete (you) until app review
(~7–10 business days). Note that storage is **no longer ephemeral** as of
M13, so Strava's no-long-term-retention terms are now a real constraint
rather than something the architecture satisfied for free — imported
activity data needs its own retention story.
