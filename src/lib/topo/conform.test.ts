import { describe, it, expect } from 'vitest';
import { demEleAt, type DemGrid } from './dem.js';
import {
	conformGridToRoute,
	lowerGrid,
	sampleRouteOnGrid,
	seatGridUnderRoute,
	type RoutePt
} from './conform.js';

function makeGrid(w: number, h: number, eleAt: (r: number, c: number) => number): DemGrid {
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
	return { w, h, bbox: BBOX, ele, minEle, maxEle };
}

// ~7.8 km × 5.6 km.
const BBOX = { minLat: 45, maxLat: 45.05, minLon: 6, maxLon: 6.1 };

// A west→east line through the middle of BBOX, 50 m apart.
function route(eleAt: (t: number) => number, n = 121): RoutePt[] {
	return Array.from({ length: n }, (_, i) => {
		const t = i / (n - 1);
		return { lat: 45.025, lon: 6.01 + 0.08 * t, ele: eleAt(t), cumDistM: i * 50 };
	});
}

const gapAt = (grid: DemGrid, p: RoutePt) => p.ele - demEleAt(grid, p.lat, p.lon);
const rms = (xs: number[]) => Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length);

describe('sampleRouteOnGrid', () => {
	it('samples densely enough to constrain every cell the route crosses', () => {
		const grid = makeGrid(33, 25, () => 0);
		// Two points 6 km apart: far sparser than the grid.
		const sparse: RoutePt[] = [
			{ lat: 45.025, lon: 6.01, ele: 100, cumDistM: 0 },
			{ lat: 45.025, lon: 6.09, ele: 200, cumDistM: 6000 }
		];
		const samples = sampleRouteOnGrid(sparse, grid);
		expect(samples.length).toBeGreaterThan(2 * 25);
		expect(samples[0].ele).toBe(100);
		expect(samples[samples.length - 1].ele).toBe(200);
		for (const s of samples) expect(s.w0 + s.w1 + s.w2).toBeCloseTo(1, 9);
	});

	it('returns nothing for an empty route', () => {
		expect(sampleRouteOnGrid([], makeGrid(5, 5, () => 0))).toEqual([]);
	});
});

describe('conformGridToRoute', () => {
	it('absorbs a pure datum offset as a uniform shift', () => {
		const grid = makeGrid(33, 25, (r, c) => 500 + c * 10 + r * 4);
		const pts = route(() => 0).map((p) => ({ ...p, ele: demEleAt(grid, p.lat, p.lon) + 12 }));
		const out = conformGridToRoute(grid, pts);
		for (let i = 0; i < grid.ele.length; i++) expect(out.ele[i] - grid.ele[i]).toBeCloseTo(12, 2);
	});

	it('pulls the surface onto a route the DEM disagrees with', () => {
		const grid = makeGrid(33, 25, () => 1000);
		// GPS says there's a 60 m rise the flat DEM knows nothing about.
		const pts = route((t) => 1000 + 60 * Math.sin(Math.PI * t));
		const before = rms(pts.map((p) => gapAt(grid, p)));
		const after = rms(pts.map((p) => gapAt(conformGridToRoute(grid, pts), p)));
		expect(before).toBeGreaterThan(30);
		expect(after).toBeLessThan(before / 8);
	});

	it('leaves terrain far from the route at the datum-shifted DEM', () => {
		const grid = makeGrid(33, 25, () => 1000);
		const pts = route((t) => 1000 + (t > 0.45 && t < 0.55 ? 50 : 0));
		const out = conformGridToRoute(grid, pts);
		// North-west corner: ~2.8 km from the route, far beyond the fade.
		expect(Math.abs(out.ele[0] - 1000)).toBeLessThan(2);
		expect(out.maxEle).toBeGreaterThan(1020);
	});

	it('returns the grid untouched for an empty route', () => {
		const grid = makeGrid(5, 5, () => 3);
		expect(conformGridToRoute(grid, [])).toBe(grid);
	});
});

describe('seatGridUnderRoute', () => {
	const grid = makeGrid(33, 25, (r, c) => 1000 + ((r * 7 + c * 13) % 5) * 12);
	const pts = route((t) => 1010 + 20 * t);

	it('puts the surface at least the clearance below every route sample', () => {
		for (const clearance of [0, 5, 25]) {
			const out = seatGridUnderRoute(grid, pts, clearance);
			for (const s of sampleRouteOnGrid(pts, out)) {
				const surface = out.ele[s.i0] * s.w0 + out.ele[s.i1] * s.w1 + out.ele[s.i2] * s.w2;
				expect(surface).toBeLessThanOrEqual(s.ele - clearance + 1e-3);
			}
		}
	});

	it('only ever lowers vertices, and only near the route', () => {
		const out = seatGridUnderRoute(grid, pts, 5);
		let changed = 0;
		for (let i = 0; i < grid.ele.length; i++) {
			expect(out.ele[i]).toBeLessThanOrEqual(grid.ele[i]);
			if (out.ele[i] !== grid.ele[i]) changed++;
		}
		expect(changed).toBeGreaterThan(0);
		// The route crosses one row band of a 33×25 grid.
		expect(changed).toBeLessThan(33 * 4);
		expect(out.ele[0]).toBe(grid.ele[0]);
	});

	it('changes nothing when the terrain is already below the route', () => {
		const low = makeGrid(9, 9, () => 100);
		const out = seatGridUnderRoute(low, pts, 5);
		expect(Array.from(out.ele)).toEqual(Array.from(low.ele));
	});

	it('keeps minEle/maxEle in step with the lowered vertices', () => {
		const out = seatGridUnderRoute(grid, pts, 200);
		expect(out.minEle).toBe(Math.min(...out.ele));
		expect(out.maxEle).toBe(Math.max(...out.ele));
		expect(out.minEle).toBeLessThan(grid.minEle);
	});
});

describe('lowerGrid', () => {
	const grid = makeGrid(4, 3, (r, c) => 100 + r * 10 + c);

	it('lowers every vertex and the range by the same amount', () => {
		const out = lowerGrid(grid, 7);
		for (let i = 0; i < grid.ele.length; i++) expect(out.ele[i]).toBeCloseTo(grid.ele[i] - 7, 4);
		expect(out.minEle).toBe(grid.minEle - 7);
		expect(out.maxEle).toBe(grid.maxEle - 7);
	});

	it('returns the same grid for a zero offset', () => {
		expect(lowerGrid(grid, 0)).toBe(grid);
	});
});
