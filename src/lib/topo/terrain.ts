// Terrain mesh math for the segment topo view: a texture-mapped heightfield
// built from a DemGrid. 100% pure — terrainGl.ts draws the result.
//
// Grid vertex (r, c) sits at UV (c/(w−1), r/(h−1)) in the ground texture and
// each cell splits into two triangles on the NE–SW diagonal (the same split
// dem.ts demEleAt interpolates over). Both are static per grid and live in
// the renderer; per camera change only the projected vertex positions here
// change.

import type { Projector } from './projection.js';
import type { RefFrame } from './projection.js';
import { latToTileY, tileYToLat, type TileBBox } from './tiles.js';
import type { DemGrid } from './dem.js';

// Latitude of grid row r (rows are Mercator-uniform, row 0 = maxLat) and
// longitude of grid column c.
export function gridRowLat(grid: DemGrid, r: number): number {
	const yTop = latToTileY(grid.bbox.maxLat, 0);
	const yBot = latToTileY(grid.bbox.minLat, 0);
	return tileYToLat(yTop + ((yBot - yTop) * r) / (grid.h - 1), 0);
}
export function gridColLon(grid: DemGrid, c: number): number {
	return grid.bbox.minLon + ((grid.bbox.maxLon - grid.bbox.minLon) * c) / (grid.w - 1);
}

// The mesh for one camera pose: every grid vertex projected to viewBox
// (x, y) plus its depth (larger = closer to the viewer), row-major like
// DemGrid.ele, and the depth range for z-buffer normalization. A fresh
// object per call — the painter keys its redraw on `positions` identity.
export type TerrainMesh = {
	w: number;
	h: number;
	positions: Float32Array; // x, y, depth per vertex
	depthMin: number;
	depthMax: number;
};

export function buildTerrainMesh(grid: DemGrid, project: Projector): TerrainMesh {
	const { w, h, ele } = grid;
	const positions = new Float32Array(w * h * 3);
	const lons = new Float64Array(w);
	for (let c = 0; c < w; c++) lons[c] = gridColLon(grid, c);
	let depthMin = Infinity;
	let depthMax = -Infinity;
	let k = 0;
	for (let r = 0; r < h; r++) {
		const lat = gridRowLat(grid, r);
		for (let c = 0; c < w; c++) {
			const [x, y, d] = project(lat, lons[c], ele[r * w + c]);
			positions[k++] = x;
			positions[k++] = y;
			positions[k++] = d;
			if (d < depthMin) depthMin = d;
			if (d > depthMax) depthMax = d;
		}
	}
	return { w, h, positions, depthMin, depthMax };
}

export type TerrainFace = {
	// Also used for screen-space containment tests (the ghost pass needs
	// to know which route points a front wall covers — the walls aren't
	// terrain, so the visibility mask can't).
	verts: [number, number][];
	depth: number;
	isFront: boolean;
};

// The four "earth block" side faces under a terrain mesh: top edge follows
// the DEM boundary profile, bottom sits blockDepthM below the lowest of the
// grid and the route. isFront marks faces whose outward side points toward
// the viewer — the component draws back faces before the mesh and front
// faces after it, so a far valley can't bleed through the near silhouette.
export function buildTerrainBlockFaces(
	grid: DemGrid,
	refFrame: RefFrame | null,
	project: Projector,
	blockDepthM: number
): TerrainFace[] {
	if (!refFrame) return [];
	const { w, h, ele, bbox } = grid;
	const base = Math.min(grid.minEle, refFrame.minEle) - blockDepthM;

	const centerLat = (bbox.minLat + bbox.maxLat) / 2;
	const centerLon = (bbox.minLon + bbox.maxLon) / 2;
	const latSpan = bbox.maxLat - bbox.minLat;
	const lonSpan = bbox.maxLon - bbox.minLon;

	type Edge = {
		// vertex (lat, lon, ele) walker along the face's top profile
		count: number;
		at: (i: number) => [number, number, number];
		// outward direction in (lat, lon)
		outLat: number;
		outLon: number;
	};
	const edges: Edge[] = [
		{
			// north: row 0, west → east
			count: w,
			at: (i) => [gridRowLat(grid, 0), gridColLon(grid, i), ele[i]],
			outLat: 1,
			outLon: 0
		},
		{
			// south: last row, west → east
			count: w,
			at: (i) => [gridRowLat(grid, h - 1), gridColLon(grid, i), ele[(h - 1) * w + i]],
			outLat: -1,
			outLon: 0
		},
		{
			// west: col 0, north → south
			count: h,
			at: (i) => [gridRowLat(grid, i), gridColLon(grid, 0), ele[i * w]],
			outLat: 0,
			outLon: -1
		},
		{
			// east: last col, north → south
			count: h,
			at: (i) => [gridRowLat(grid, i), gridColLon(grid, w - 1), ele[i * w + w - 1]],
			outLat: 0,
			outLon: 1
		}
	];

	const out: TerrainFace[] = [];
	for (const edge of edges) {
		const verts: [number, number][] = [];
		let depthSum = 0;
		let first: [number, number, number] | null = null;
		let last: [number, number, number] | null = null;
		for (let i = 0; i < edge.count; i++) {
			const [lat, lon, e] = edge.at(i);
			if (i === 0) first = [lat, lon, e];
			last = [lat, lon, e];
			const [x, y, d] = project(lat, lon, e);
			verts.push([x, y]);
			depthSum += d;
		}
		// Close the fan: down to the base under the last vertex, back under
		// the first.
		const [lx, ly, ld] = project(last![0], last![1], base);
		const [fx, fy, fd] = project(first![0], first![1], base);
		verts.push([lx, ly], [fx, fy]);
		depthSum += ld + fd;

		// Front/back: nudge the face's center outward (in lat/lon) and see
		// whether it moves toward the viewer (larger depth = closer).
		const midEle = (grid.minEle + grid.maxEle) / 2;
		const faceLat = edge.outLat !== 0 ? centerLat + (edge.outLat * latSpan) / 2 : centerLat;
		const faceLon = edge.outLon !== 0 ? centerLon + (edge.outLon * lonSpan) / 2 : centerLon;
		const [, , d0] = project(faceLat, faceLon, midEle);
		const [, , d1] = project(
			faceLat + edge.outLat * latSpan * 0.01,
			faceLon + edge.outLon * lonSpan * 0.01,
			midEle
		);
		out.push({
			verts,
			depth: depthSum / (edge.count + 2),
			isFront: d1 > d0
		});
	}
	out.sort((a, b) => a.depth - b.depth);
	return out;
}

// Standard even-odd ray cast. Used to test route points against the
// front block-face polygons for the through-the-wall ghost.
export function pointInPolygon(
	x: number,
	y: number,
	verts: readonly (readonly [number, number])[]
): boolean {
	let inside = false;
	for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
		const [xi, yi] = verts[i];
		const [xj, yj] = verts[j];
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
			inside = !inside;
		}
	}
	return inside;
}
