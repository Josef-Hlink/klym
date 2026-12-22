# src/lib/components/

`SegmentMap.svelte` is the state and event half of the 3D view. Read
`../topo/CLAUDE.md` before changing how it draws.

## uPlot (`ElevationChart`)

- `u.valToPos(val, 'x')` and `u.cursor.left` are relative to the plotting area,
  not the uPlot root. Overlays sit in a wrapper that starts at the root, so add
  `u.bbox.left / uPlot.pxRatio`.
- `uPlot.pxRatio` is static. `u.pxRatio` fails svelte-check.
- uPlot sometimes absorbs `click` on `.u-over`, so the chart listens for
  `pointerdown` on the wrapper.

## Hover

- Chart and route map share one two-way `hoverDistM`. When it is set while
  uPlot's cursor is idle, the hover came from the map and the chart draws its
  own indicator.
- `SegmentProfile` and `SegmentMap` do not share one: each exposes a bindable
  `hoverDistM` and takes the peer's as `externalHoverDistM`, through two state
  vars in the parent. Binding both ends to one var loops.
- While a segment or detection row is hovered, the marker callbacks are passed
  as `undefined`, so a preview can't move the user's own markers.

## Export (`SegmentView`, `SegmentProfile`)

- CSS classes don't survive rendering an SVG from a data URL. Everything that
  must show in an export needs inline attributes; that's why the mark and
  wordmark are inlined as polygons and paths.
- iOS rejects clipboard writes and `navigator.share` after an `await` in the
  tap. So the PNG starts rendering when the menu opens, and Copy hands
  `ClipboardItem` the promise.
- Exports are always the full 1600×800 layout, never the compact phone one.
- In the profile's branding block the mark is the only coloured element; the
  wordmark is black.

## Touch

Every view has to work under a finger at 390px.

- Charts scrub, pages scroll. New charts use `use:scrub` (`scrub.ts`);
  `ElevationChart` and `SegmentMap` handle touch themselves because they also
  take two-finger gestures.
- Hit-test by position over the whole plot. A touch is captured by what it
  lands on, so per-element enter events never fire under a finger.
- Two-finger gestures need a non-passive `touchmove` listener that claims
  them, or `pan-y` lets the browser scroll underneath.
- `pointercancel` ends a chip drag; it must never count as the click that
  deletes the marker.
- Text inputs are `text-base sm:text-sm`: iOS zooms the page into any input
  under 16px.
- `body` is `user-select: none`; inputs, `<code>` and `.selectable` opt back in.
- Use `pointer-coarse:` when it's about the finger, breakpoints when it's
  about the width.

## SegmentMap state

- The resize handle uses document-level listeners. `setPointerCapture` would
  steal events from uPlot and the canvas hover hit-testing.
- The saved 3D pose mirrors the live one, so 2D/3D restores dragged poses too.
  Reset view leaves the vertical exaggeration and the saved pose alone.
