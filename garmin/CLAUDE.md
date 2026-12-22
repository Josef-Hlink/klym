# garmin/

Connect IQ data field for the Edge 540. Setup, build targets and the
fetch-once behaviour are in `README.md`. The web side is `src/lib/garmin.ts`,
`src/lib/server/garmin.ts` and `/api/garmin/current`. Installed on the device
through the Connect IQ store, and parked.

- **Never compile in a secret or the server URL.** Store binaries are public:
  both are Connect IQ app settings. Only simulator builds bake overrides into
  `Config.mc`.
- **Copies to keep in sync by hand:** `preview/preview.html` (`RouteModel`,
  `Sections`, `Palette`, `Renderer`), `preview/locator-sim.cjs` (`Locator`; run
  it after a change there), and `source/Palette.mc` against
  `src/lib/elevation.ts` and `src/lib/climbs.ts`.
- **The field gets ~125 KB for code and data**, and Monkey C dictionaries cost
  a lot per key. Keep the payload to flat integer arrays; a schema change
  bumps `v`.
- The whole feature is off unless `KLYM_GARMIN_TOKEN` is set. For the
  simulator, set it to `devtoken` in `.env`.
- The route slot is one in-memory value outside the per-visitor storage (the
  device has no cookie). Every restart or deploy empties it.
- Sideloading over USB is unreliable on the Edge x40 (its MTP goes read-only).
  Use the store route.
