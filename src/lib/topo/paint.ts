// Executor for the scene ops built by scene.ts. This is this module's
// (single, policy-untested) DOM-touching function — everything above it
// (op order, styling, geometry) is pure and tested.
//
// Three stacked canvases, bottom to top: a 2D canvas for whatever paints
// BEFORE the terrain mesh (the earth block's back walls), the WebGL canvas
// terrainGl.ts draws the mesh into, and the main 2D canvas for everything
// after it. Stacking them in the DOM lets the compositor put the layers
// together — no per-frame copy of the mesh between contexts — and the mesh
// canvas's CSS opacity gives the terrain group-opacity semantics (it ghosts
// as one sheet). Without a mesh in the scene everything goes to the main
// canvas and the other two are emptied.
//
// Coordinates stay in viewBox units end-to-end: the view transform (from
// computeViewTransform — viewBox → device px, uniform scale) is baked into
// the context CTM, so lineWidth, dash patterns and radii are specified in
// viewBox units exactly like SVG stroke widths, and the CTM scales them.
//
// The mesh layer is also a cache: it is redrawn only when the mesh, the
// texture or the view changes, so hover-only repaints leave it alone.

import type { SceneOp } from './scene.js';
import { createTerrainGl, type TerrainGl } from './terrainGl.js';
import type { ViewTransform } from './viewport.js';

export type PaintImages = { ground?: HTMLCanvasElement; tile?: CanvasImageSource };

// The three canvases. `below` and `mesh` are optional: without them (or
// without WebGL) the scene simply has no terrain layer to draw into.
export type PaintLayers = {
	main: HTMLCanvasElement;
	below?: HTMLCanvasElement | null;
	mesh?: HTMLCanvasElement | null;
};

// Terrain-mesh layer state, owned by the component (one per canvas stack)
// and invalidated here by key comparison. All key parts are either
// reference-stable $derived outputs or plain numbers. `gl` is undefined
// until first needed and null when WebGL is unavailable.
export type MeshCache = {
	gl: TerrainGl | null | undefined;
	key: readonly unknown[] | null;
	// Whether the below/mesh canvases currently hold a frame.
	active: boolean;
};

export function createMeshCache(): MeshCache {
	return { gl: undefined, key: null, active: false };
}

export function disposeMeshCache(cache: MeshCache): void {
	cache.gl?.dispose();
	cache.gl = undefined;
	cache.key = null;
	cache.active = false;
}

function sameKey(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function finiteAffine(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
	return (
		Number.isFinite(m.a) &&
		Number.isFinite(m.b) &&
		Number.isFinite(m.c) &&
		Number.isFinite(m.d) &&
		Number.isFinite(m.e) &&
		Number.isFinite(m.f)
	);
}

function tracePolyline(ctx: CanvasRenderingContext2D, pts: readonly (readonly [number, number])[]) {
	ctx.beginPath();
	ctx.moveTo(pts[0][0], pts[0][1]);
	for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
}

function begin(
	canvas: HTMLCanvasElement,
	view: ViewTransform,
	devW: number,
	devH: number
): CanvasRenderingContext2D | null {
	if (canvas.width !== devW) canvas.width = devW;
	if (canvas.height !== devH) canvas.height = devH;
	const ctx = canvas.getContext('2d');
	if (!ctx) return null;
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.clearRect(0, 0, devW, devH);
	ctx.setTransform(view.k, 0, 0, view.k, view.tx, view.ty);
	// Context state resets whenever the backing store is resized, so set
	// it per paint rather than once.
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'medium';
	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';
	return ctx;
}

function setStyle(el: HTMLCanvasElement, prop: 'opacity' | 'visibility', value: string) {
	if (el.style[prop] !== value) el.style[prop] = value;
}

function drawOp(ctx: CanvasRenderingContext2D, op: SceneOp, images: PaintImages) {
	switch (op.kind) {
		case 'polygon': {
			if (op.pts.length < 3) break;
			ctx.globalAlpha = op.opacity;
			tracePolyline(ctx, op.pts);
			ctx.closePath();
			ctx.fillStyle = op.fill;
			ctx.fill();
			ctx.strokeStyle = op.stroke;
			ctx.lineWidth = op.strokeWidth;
			ctx.stroke();
			ctx.globalAlpha = 1;
			break;
		}
		case 'image': {
			const image = images[op.image];
			if (!image || !finiteAffine(op.m)) break;
			ctx.save();
			ctx.globalAlpha = op.opacity;
			ctx.transform(op.m.a, op.m.b, op.m.c, op.m.d, op.m.e, op.m.f);
			ctx.drawImage(image, 0, 0, 1, 1);
			ctx.restore();
			break;
		}
		case 'quads': {
			// All quads as subpaths of ONE nonzero fill — overlap between
			// quads (switchbacks) must not accumulate alpha.
			ctx.globalAlpha = op.opacity;
			ctx.beginPath();
			for (const q of op.quads) {
				ctx.moveTo(q[0][0], q[0][1]);
				ctx.lineTo(q[1][0], q[1][1]);
				ctx.lineTo(q[2][0], q[2][1]);
				ctx.lineTo(q[3][0], q[3][1]);
				ctx.closePath();
			}
			ctx.fillStyle = op.color;
			ctx.fill('nonzero');
			ctx.globalAlpha = 1;
			break;
		}
		case 'lines': {
			ctx.globalAlpha = op.opacity;
			ctx.lineWidth = op.width;
			ctx.setLineDash(op.dash as [number, number]);
			for (const l of op.lines) {
				ctx.strokeStyle = l.color;
				ctx.beginPath();
				ctx.moveTo(l.x1, l.y1);
				ctx.lineTo(l.x2, l.y2);
				ctx.stroke();
			}
			ctx.setLineDash([]);
			ctx.globalAlpha = 1;
			break;
		}
		case 'polyline': {
			if (op.pts.length < 2) break;
			ctx.globalAlpha = op.opacity;
			ctx.strokeStyle = op.color;
			ctx.lineWidth = op.width;
			tracePolyline(ctx, op.pts);
			ctx.stroke();
			ctx.globalAlpha = 1;
			break;
		}
		case 'circle': {
			ctx.beginPath();
			ctx.arc(op.cx, op.cy, op.r, 0, Math.PI * 2);
			ctx.fillStyle = op.fill;
			ctx.fill();
			ctx.strokeStyle = op.stroke;
			ctx.lineWidth = op.strokeWidth;
			ctx.stroke();
			break;
		}
		case 'mesh':
			break; // drawn by the WebGL layer, never on a 2D context
	}
}

export function renderScene(
	layers: PaintLayers,
	ops: readonly SceneOp[],
	view: ViewTransform,
	images: PaintImages,
	cache: MeshCache
): void {
	const devW = layers.main.width;
	const devH = layers.main.height;
	if (devW <= 0 || devH <= 0) return;
	if (!Number.isFinite(view.k) || !Number.isFinite(view.tx) || !Number.isFinite(view.ty)) return;

	const main = begin(layers.main, view, devW, devH);
	if (!main) return;

	// The mesh layer, if the scene has one and the stack can draw it.
	const meshIndex = ops.findIndex((op) => op.kind === 'mesh');
	const meshOp = meshIndex >= 0 ? ops[meshIndex] : null;
	let meshDrawn = false;
	if (meshOp && meshOp.kind === 'mesh' && layers.below && layers.mesh) {
		const image = images[meshOp.image];
		if (cache.gl === undefined) cache.gl = createTerrainGl(layers.mesh);
		const gl = cache.gl;
		if (image && gl) {
			const key = [meshOp.mesh.positions, image, view.k, view.tx, view.ty, devW, devH];
			if (!sameKey(cache.key, key)) {
				cache.key = gl.draw(meshOp.mesh, image, view, devW, devH) ? key : null;
			}
			meshDrawn = !!cache.key;
		}
		if (meshDrawn) {
			setStyle(layers.mesh, 'opacity', String(meshOp.opacity));
			setStyle(layers.mesh, 'visibility', 'visible');
		}
	}

	if (meshDrawn && layers.below) {
		const below = begin(layers.below, view, devW, devH);
		for (let i = 0; i < ops.length; i++) {
			const ctx = i < meshIndex ? below : main;
			if (ctx) drawOp(ctx, ops[i], images);
		}
		cache.active = true;
		return;
	}

	for (const op of ops) drawOp(main, op, images);

	// No mesh this frame: empty the other two layers and free their
	// (device-sized, potentially tens of MB) backing stores.
	if (cache.active) {
		if (layers.below) {
			layers.below.width = 1;
			layers.below.height = 1;
		}
		if (layers.mesh) setStyle(layers.mesh, 'visibility', 'hidden');
		cache.gl?.release();
		cache.key = null;
		cache.active = false;
	}
}
