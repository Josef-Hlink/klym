# klym

GPX files in, climbfinder.com-style coloured-bar climb profiles out.
SvelteKit on one Node process plus postgres, no login. Public repo (MIT):
keep private host names and people out of it.

Subsystem notes sit beside the code:

- `src/lib/components/CLAUDE.md`: uPlot, hover wiring, export, touch
- `src/lib/topo/CLAUDE.md`: the 3D segment view (`SegmentMap.svelte` too)
- `garmin/CLAUDE.md`: the Connect IQ data field
- `HOSTING.md`: NixOS module, database setup, dependency hash

## Working here

- `pnpm check` after every change, `pnpm test` after anything under
  `src/lib/`. Use `pnpm <script>`, not `pnpm exec <tool>`.
- The dev server is pinned to port 1047 (`strictPort`). `vite.config.ts` takes
  its `KLYM_WEB_*` / `KLYM_HMR_CLIENT_PORT` settings from the gitignored `.env`.
- The storage and db suites skip silently unless `DATABASE_URL` is in the
  environment, and vitest doesn't read `.env`:
  `DATABASE_URL=<dev database> pnpm test`. They apply pending migrations to
  that database and delete only the rows of their own test owners.
- Pushing `main` deploys klym.hlink.dev. Have check and tests green first, and
  never rewrite pushed history: no force-push, no amending published commits
  unless explicitly asked.
- A changed `pnpm-lock.yaml` needs a new `pnpmDeps` hash in `flake.nix` (the
  comment there says how), or the deploy build fails.
- Plain `git`, no `-C`: the cwd is the repo root. Don't commit `.vscode/`.
- Function first. UI polish comes when Josef asks for it.

## Decisions

- **Manual crop first, autodetect assists.** Detection suggests, previews and
  loads bounds into the markers on "Adjust". It never places markers or saves
  segments on its own.
- **Detections are never saved.** They are cheap to recompute and reopen from
  their explore URL, so only manual crops become segments.
- **Per-visitor sandboxes without login.** The `klym_sid` cookie is the owner
  id. It has to outlive the browser session, or durable rows are orphaned.
  `owners.user_id` is nullable so accounts can be added later.
- **Ascent is summed over 50 m-smoothed elevation.** Raw GPS elevation
  over-reports by about 2×.
- **Detection gap budgets are relative to the climbs they connect**
  (`climbs.ts`). A flat loss cap can never join two real climbs over a real
  descent, and per-gap absolute budgets let chains of tiny runs bridge
  unlimited mush. Regression anchor: the final climb of bundled TdF stage 19
  (Alpe d'Huez), `strict` preset, is one piece without parts, 13.9 km @ 8.0%,
  HC, FIETS 9.7.
- **Bars default to 500 m**, adjustable per segment view, not per route.
- **The colour theme is a segment-view control.** The route viewer and its
  chart stay on the `klym` default.
- Tailwind only, no component library. Icons are inline Lucide SVG paths.
  Pills use white text, so the yellow end of the scale stays saturated
  (`#eab308`).

## Invariants

- `markerA ≤ markerB` always: placement and drag clamping both enforce it.
- A crop is at least 10 m; anything shorter counts as no selection.
- The `klym` theme's grade bands (`elevation.ts`) and `categoryColor`
  (`climbs.ts`) are copied in `garmin/source/Palette.mc`. Change both by hand.

## Storage (`src/lib/server/`)

- `listRoutes` must never read `points` (up to ~50k objects per route). That is
  why `point_count` is denormalized, and why points are JSON `text`, not
  `jsonb`: nothing queries inside them.
- Migrations and the bundled GPX go through `import.meta.glob(…'?raw')`,
  because adapter-node only ships what Vite bundles. Loose files never reach
  `build/`.
- A database that is down leaves klym down, on purpose: never serve an empty
  store instead.
- `DATABASE_URL` keeps libpq's `?host=/socket/dir` spelling so `psql` and
  `pg_dump` take the same string. postgres.js doesn't understand it; `db.ts`
  translates.
- In production the systemd `DynamicUser` named `klym` maps onto the postgres
  role by peer auth. There is no password, so a static user would break it.

### Bundled race stages (`builtin.ts`)

- Parsed once and shared read-only by reference across all visitors: never
  mutate a builtin route. A segment saved on a stage creates a hidden overlay
  row (`builtin = true`, no points) that `listRoutes` skips.
- Adding a race is data-only: a sibling directory of slimmed `stage-NN.gpx`
  files plus a `RACES` entry. Source:
  `cdn.cyclingstage.com/images/{vuelta-spain,tour-de-france}/2026/stage-{n}-route.gpx`.
  Slimming: collapse whitespace between tags, strip trailing zeros from `trkpt`
  lat/lon and `<ele>` only (`<bounds>` keeps its padding), one trailing newline.
- The traces are approximations, not parser bugs: Vuelta stage 20 is ~19 km
  short (it predates the El Duque reroute), Vuelta stage 8 ~10 km, TdF stage 6
  ~57 km.
- The traces belong to their owners and aren't covered by the MIT license.

## Next (planned): browse climbs (M14)

Pan the map and climbs appear; a click opens the explore view. In phases:

1. A `/browse` page with OpenStreetMap `mountain_pass=yes` markers via Overpass
   (ODbL: attribution required).
2. Click a pass → route valley to pass (prototype on OpenRouteService, then
   self-hosted BRouter) → `detectClimbs` → explore view.
3. A precomputed climb database, starting with the Alps.

Strava segments can't be the source: the API terms only allow showing them to
the signed-in athlete.

## After that: Strava sign-in and import

OAuth2, callback on `https://klym.hlink.dev`. Routes via
`/routes/{id}/export_gpx` reuse `parseGpx`; activities via
`/activities/{id}/streams` map to `RoutePoint[]` with HR/power/cadence.

- New Strava apps are capped to one athlete until app review (~7–10 business
  days).
- Strava's terms forbid long-term retention and storage is durable now, so
  imported activity data needs its own retention story first.
