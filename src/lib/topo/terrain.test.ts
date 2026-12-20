import { describe, it, expect } from 'vitest';
import type { Projected, Projector } from './projection.js';
import { computeRefFrame } from './projection.js';
import {
	buildTerrainBlockFaces,
	buildTerrainMesh,
	gridColLon,
	gridRowLat,
	pointInPolygon
} from './terrain.js';
import type { DemGrid } from './dem.js';

// Same identity-style projector trick as geometry.test.ts.
const identity: Projector = (lat, lon, ele) => [lon, -lat, ele] as Projected;

function makeGrid(
	w: number,
	h: number,
	bbox: DemGrid['bbox'],
	eleAt: (r: number, c: number) => number
): DemGrid {
	const ele = new Float32Array(w * h);
	let minEle = Infinity;
	let maxEle = -Infinity;
	for (let r = 0; r < h; r++) {
		for (let c = 0; c < w; c++) {
			const e = eleAt(r, c);
			ele[r * w + c] = e;
			if (e < minEle) minEle = e;
			if (e > maxEle) maxEle = e;
		}
	}
	return { w, h, bbox, ele, minEle, maxEle };
}

const BBOX = { minLat: 45, maxLat: 45.1, minLon: 6, maxLon: 6.2 };

describe('buildTerrainMesh', () => {
	const grid = makeGrid(4, 3, BBOX, (r, c) => r * 50 + c * 10);

	it('projects every grid vertex, row-major', () => {
		const mesh = buildTerrainMesh(grid, identity);
		expect(mesh.w).toBe(4);
		expect(mesh.h).toBe(3);
		expect(mesh.positions.length).toBe(4 * 3 * 3);
		for (let r = 0; r < grid.h; r++) {
			for (let c = 0; c < grid.w; c++) {
				const k = (r * grid.w + c) * 3;
				expect(mesh.positions[k]).toBeCloseTo(gridColLon(grid, c), 4);
				expect(mesh.positions[k + 1]).toBeCloseTo(-gridRowLat(grid, r), 4);
				expect(mesh.positions[k + 2]).toBeCloseTo(r * 50 + c * 10, 4);
			}
		}
	});

	it('reports the depth range of the projected vertices', () => {
		const mesh = buildTerrainMesh(grid, identity);
		expect(mesh.depthMin).toBe(0);
		expect(mesh.depthMax).toBe(2 * 50 + 3 * 10);
	});

	it('returns a fresh positions array per call (the painter keys on identity)', () => {
		expect(buildTerrainMesh(grid, identity).positions).not.toBe(
			buildTerrainMesh(grid, identity).positions
		);
	});
});

describe('buildTerrainBlockFaces', () => {
	const grid = makeGrid(4, 3, BBOX, (r, c) => 400 + r * 50 + c * 10);
	const refFrame = computeRefFrame([
		{ lat: 45.02, lon: 6.05, ele: 500 },
		{ lat: 45.08, lon: 6.15, ele: 800 }
	])!;

	it('returns four faces sorted back-to-front by depth', () => {
		// Depth = ele under the identity projector — degenerate for sorting,
		// so use a projector whose depth is -lat (north = far).
		const project: Projector = (lat, lon, ele) => [lon, ele, -lat] as Projected;
		const faces = buildTerrainBlockFaces(grid, refFrame, project, 100);
		expect(faces.length).toBe(4);
		for (let i = 1; i < faces.length; i++) {
			expect(faces[i].depth).toBeGreaterThanOrEqual(faces[i - 1].depth);
		}
	});

	it('classifies front/back by the outward-nudge depth test', () => {
		// depth = -(lat + lon): outward north or east lowers depth (back),
		// south and west raise it (front).
		const neFar: Projector = (lat, lon, ele) => [lon, ele, -(lat + lon)] as Projected;
		const faces = buildTerrainBlockFaces(grid, refFrame, neFar, 100);
		expect(faces.filter((f) => !f.isFront).length).toBe(2);
		expect(faces.filter((f) => f.isFront).length).toBe(2);
		// Flip the projector → every classification flips. Match faces
		// across the two runs by their identical vertex polygons.
		const swFar: Projector = (lat, lon, ele) => [lon, ele, lat + lon] as Projected;
		const flipped = buildTerrainBlockFaces(grid, refFrame, swFar, 100);
		const key = (f: { verts: [number, number][] }) => JSON.stringify(f.verts);
		for (let i = 0; i < 4; i++) {
			const match = flipped.find((f) => key(f) === key(faces[i]))!;
			expect(match.isFront).toBe(!faces[i].isFront);
		}
	});

	it('drops the base below both the grid and the route minimum', () => {
		// Identity projector: y = -lat unaffected by ele; use a projector that
		// exposes ele as y so we can read the base back out of the verts.
		const eleAsY: Projector = (lat, lon, ele) => [lon, ele, -lat] as Projected;
		const faces = buildTerrainBlockFaces(grid, refFrame, eleAsY, 100);
		const expectedBase = Math.min(grid.minEle, refFrame.minEle) - 100;
		// grid.minEle = 400 < refFrame.minEle = 500 → base = 300.
		expect(expectedBase).toBe(300);
		for (const face of faces) {
			const ys = face.verts.map(([, y]) => y);
			expect(Math.min(...ys)).toBeCloseTo(expectedBase, 1);
		}
	});
});

describe('pointInPolygon', () => {
	const square: [number, number][] = [
		[0, 0],
		[10, 0],
		[10, 10],
		[0, 10]
	];

	it('classifies inside and outside points of a square', () => {
		expect(pointInPolygon(5, 5, square)).toBe(true);
		expect(pointInPolygon(-1, 5, square)).toBe(false);
		expect(pointInPolygon(11, 5, square)).toBe(false);
		expect(pointInPolygon(5, 12, square)).toBe(false);
	});

	it('handles a concave polygon (block-face-like profile)', () => {
		// A "notched wall": tall at both ends, low in the middle.
		const wall: [number, number][] = [
			[0, 10],
			[4, 10],
			[4, 4],
			[6, 4],
			[6, 10],
			[10, 10],
			[10, 0],
			[0, 0]
		];
		expect(pointInPolygon(5, 2, wall)).toBe(true); // below the notch
		expect(pointInPolygon(5, 6, wall)).toBe(false); // inside the notch
		expect(pointInPolygon(2, 8, wall)).toBe(true); // left tower
	});
});
