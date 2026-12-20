// Seat the terrain mesh under the route (segment topo view).
//
// The route is always drawn at its GPS elevations — terrain on or off, the
// line must not move. But the DEM never agrees with GPS exactly (its own
// resolution, datum differences, the mesh's facets), so a raw DEM mesh would
// leave the route hovering in places and buried in others. So the TERRAIN
// gives way: `conformGridToRoute` bends the mesh toward the route, and
// `seatGridUnderRoute` then guarantees the surface never rises above it.
//
// The bend is a smooth correction field c over the grid vertices,
//
//   minimize  Σ_samples (surface(c) − gps)²  +  μ Σ_edges (c_i − c_j)²
//             + ε Σ_vertices (c_i − bias)²
//
// — hit the route, stay smooth, and relax to a uniform datum shift (`bias`,
// the median DEM−GPS disagreement) away from it. ε is set from a fade
// distance in metres so the look doesn't depend on mesh density. Linear in c
// (the surface is piecewise-linear in the vertex heights), solved by
// conjugate gradient.
//
// 100% pure. Run once per grid/route, never per frame.

import { M_PER_DEG } from './projection.js';
import { demTriangleAt, type DemGrid } from './dem.js';

// Smoothness weight relative to one route sample's pull.
export const CONFORM_SMOOTH = 0.5;
// Distance over which the correction fades back to the plain DEM (metres).
export const CONFORM_FADE_M = 400;
const CG_MAX_ITER = 400;
const CG_TOL = 1e-8;

export type RoutePt = { lat: number; lon: number; ele: number; cumDistM: number };

type Sample = {
	i0: number;
	i1: number;
	i2: number;
	w0: number;
	w1: number;
	w2: number;
	ele: number;
};

function cellSizeM(grid: DemGrid): { w: number; h: number } {
	const { bbox } = grid;
	const cosLat = Math.cos((((bbox.minLat + bbox.maxLat) / 2) * Math.PI) / 180);
	return {
		w: ((bbox.maxLon - bbox.minLon) * cosLat * M_PER_DEG) / (grid.w - 1),
		h: ((bbox.maxLat - bbox.minLat) * M_PER_DEG) / (grid.h - 1)
	};
}

// The route resampled at half-cell spacing (plus every original point), each
// sample resolved to the mesh triangle under it — so every triangle the
// route crosses is constrained, however sparse the GPX.
export function sampleRouteOnGrid(points: readonly RoutePt[], grid: DemGrid): Sample[] {
	const out: Sample[] = [];
	if (points.length === 0) return out;
	const cell = cellSizeM(grid);
	const stepM = Math.max(1, Math.min(cell.w, cell.h) / 2);
	const push = (lat: number, lon: number, ele: number) => {
		out.push({ ...demTriangleAt(grid, lat, lon), ele });
	};
	push(points[0].lat, points[0].lon, points[0].ele);
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1];
		const b = points[i];
		const d = b.cumDistM - a.cumDistM;
		const n = d > stepM ? Math.ceil(d / stepM) : 1;
		for (let k = 1; k <= n; k++) {
			const t = k / n;
			push(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t, a.ele + (b.ele - a.ele) * t);
		}
	}
	return out;
}

const surfaceAt = (ele: ArrayLike<number>, s: Sample) =>
	ele[s.i0] * s.w0 + ele[s.i1] * s.w1 + ele[s.i2] * s.w2;

function withEle(grid: DemGrid, ele: Float32Array): DemGrid {
	let minEle = Infinity;
	let maxEle = -Infinity;
	for (let i = 0; i < ele.length; i++) {
		if (ele[i] < minEle) minEle = ele[i];
		if (ele[i] > maxEle) maxEle = ele[i];
	}
	return { ...grid, ele, minEle, maxEle };
}

// Bend the grid toward the route's GPS elevations (see the header).
export function conformGridToRoute(
	grid: DemGrid,
	points: readonly RoutePt[],
	smooth = CONFORM_SMOOTH,
	fadeM = CONFORM_FADE_M
): DemGrid {
	const samples = sampleRouteOnGrid(points, grid);
	if (samples.length === 0) return grid;
	const { w, h } = grid;
	const n = w * h;

	// Residuals the correction should reproduce at the samples.
	const resid = samples.map((s) => s.ele - surfaceAt(grid.ele, s));
	const sorted = [...resid].sort((a, b) => a - b);
	const bias = sorted[sorted.length >> 1];

	const cell = cellSizeM(grid);
	const fadeCells = Math.max(2, fadeM / Math.max(1, Math.min(cell.w, cell.h)));
	const mu = smooth;
	const eps = mu / (fadeCells * fadeCells);

	// Solve for d = c − bias:  (WᵀW + μL + εI) d = Wᵀ(resid − bias).
	const apply = (x: Float64Array, out: Float64Array) => {
		out.fill(0);
		for (const s of samples) {
			const p = x[s.i0] * s.w0 + x[s.i1] * s.w1 + x[s.i2] * s.w2;
			out[s.i0] += s.w0 * p;
			out[s.i1] += s.w1 * p;
			out[s.i2] += s.w2 * p;
		}
		for (let r = 0; r < h; r++) {
			for (let c = 0; c < w; c++) {
				const i = r * w + c;
				if (c + 1 < w) {
					const d = mu * (x[i] - x[i + 1]);
					out[i] += d;
					out[i + 1] -= d;
				}
				if (r + 1 < h) {
					const d = mu * (x[i] - x[i + w]);
					out[i] += d;
					out[i + w] -= d;
				}
				out[i] += eps * x[i];
			}
		}
	};

	const b = new Float64Array(n);
	samples.forEach((s, k) => {
		const r = resid[k] - bias;
		b[s.i0] += s.w0 * r;
		b[s.i1] += s.w1 * r;
		b[s.i2] += s.w2 * r;
	});
	const d = new Float64Array(n);
	const res = b.slice();
	const dir = b.slice();
	const Ad = new Float64Array(n);
	let rr = 0;
	for (let i = 0; i < n; i++) rr += res[i] * res[i];
	const stop = CG_TOL * rr;
	for (let it = 0; it < CG_MAX_ITER && rr > stop && rr > 0; it++) {
		apply(dir, Ad);
		let dAd = 0;
		for (let i = 0; i < n; i++) dAd += dir[i] * Ad[i];
		if (!(dAd > 0)) break;
		const alpha = rr / dAd;
		let rrNew = 0;
		for (let i = 0; i < n; i++) {
			d[i] += alpha * dir[i];
			res[i] -= alpha * Ad[i];
			rrNew += res[i] * res[i];
		}
		const beta = rrNew / rr;
		rr = rrNew;
		for (let i = 0; i < n; i++) dir[i] = res[i] + beta * dir[i];
	}

	const ele = new Float32Array(n);
	for (let i = 0; i < n; i++) ele[i] = grid.ele[i] + bias + d[i];
	return withEle(grid, ele);
}

// Guarantee the surface sits at least `clearanceM` below the route at every
// route sample. Where it doesn't, the three vertices of the triangle under
// the sample drop by the excess — which lowers the surface there by exactly
// that much and never raises it anywhere, so one pass is enough. After
// conformGridToRoute the excess is the small residual the smooth fit left.
export function seatGridUnderRoute(
	grid: DemGrid,
	points: readonly RoutePt[],
	clearanceM = 0
): DemGrid {
	const samples = sampleRouteOnGrid(points, grid);
	if (samples.length === 0) return grid;
	const ele = new Float32Array(grid.ele);
	for (const s of samples) {
		const excess = surfaceAt(ele, s) - (s.ele - clearanceM);
		if (excess > 0) {
			ele[s.i0] -= excess;
			if (s.i1 !== s.i0) ele[s.i1] -= excess;
			if (s.i2 !== s.i0 && s.i2 !== s.i1) ele[s.i2] -= excess;
		}
	}
	return withEle(grid, ele);
}

// The whole grid lowered by a uniform offset — the Float control: the
// terrain sinks away under the route as one sheet, the route stays put.
export function lowerGrid(grid: DemGrid, byM: number): DemGrid {
	if (!(byM !== 0)) return grid;
	const ele = new Float32Array(grid.ele.length);
	for (let i = 0; i < ele.length; i++) ele[i] = grid.ele[i] - byM;
	return { ...grid, ele, minEle: grid.minEle - byM, maxEle: grid.maxEle - byM };
}
