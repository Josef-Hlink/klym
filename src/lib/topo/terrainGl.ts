// WebGL renderer for the terrain mesh layer of the segment topo view.
//
// The rest of the scene stays on 2D canvases (paint.ts); only the textured
// heightfield is drawn here, into its own canvas stacked between them. A heightfield is thousands of textured triangles
// — one indexed draw call for a GPU, where the 2D canvas needed a
// save/clip/drawImage/restore cycle per triangle (≈ 90% of frame time while
// rotating or panning, measured).
//
// The vertices arrive ALREADY PROJECTED (terrain.ts buildTerrainMesh runs
// them through the same Projector as every other layer), so there is no
// second copy of the camera math in a shader: the vertex shader only applies
// the 2D view transform and normalizes depth for the z-buffer. Painter
// ordering is the depth buffer's job.
//
// This module's single DOM-touching function is `createTerrainGl`.

import type { TerrainMesh } from './terrain.js';
import type { ViewTransform } from './viewport.js';

export type TerrainGl = {
	// Draws the mesh at device size; false when the context is unusable (the
	// caller then skips the layer).
	draw(
		mesh: TerrainMesh,
		image: TexImageSource,
		view: ViewTransform,
		devW: number,
		devH: number
	): boolean;
	// Drop the big backing store while the layer isn't in the scene.
	release(): void;
	dispose(): void;
};

const VERT = `
attribute vec3 aPos;
attribute vec2 aUv;
uniform vec3 uView;  // k, tx, ty (viewBox -> device px)
uniform vec2 uDev;   // device width, height
uniform vec2 uDepth; // min, 1 / (max - min)
varying vec2 vUv;
void main() {
	vUv = aUv;
	vec2 px = aPos.xy * uView.x + uView.yz;
	// Larger projected depth = closer to the viewer = smaller clip z.
	float z = 1.0 - 2.0 * (aPos.z - uDepth.x) * uDepth.y;
	gl_Position = vec4(px.x / uDev.x * 2.0 - 1.0, 1.0 - px.y / uDev.y * 2.0, z * 0.999, 1.0);
}`;

const FRAG = `
precision mediump float;
uniform sampler2D uTex;
varying vec2 vUv;
void main() {
	gl_FragColor = texture2D(uTex, vUv);
}`;

type GL = WebGLRenderingContext | WebGL2RenderingContext;

let supported: boolean | null = null;

// Whether a WebGL context can be created at all. Probed once; the probe
// context is released immediately.
export function terrainGlSupported(): boolean {
	if (supported !== null) return supported;
	try {
		const c = document.createElement('canvas');
		const gl = (c.getContext('webgl2') ?? c.getContext('webgl')) as GL | null;
		supported = !!gl;
		gl?.getExtension('WEBGL_lose_context')?.loseContext();
	} catch {
		supported = false;
	}
	return supported;
}

function compile(gl: GL, type: number, src: string): WebGLShader | null {
	const s = gl.createShader(type);
	if (!s) return null;
	gl.shaderSource(s, src);
	gl.compileShader(s);
	if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
		gl.deleteShader(s);
		return null;
	}
	return s;
}

const isPow2 = (n: number) => (n & (n - 1)) === 0;

export function createTerrainGl(canvas: HTMLCanvasElement): TerrainGl | null {
	const attrs: WebGLContextAttributes = {
		alpha: true,
		antialias: true,
		depth: true,
		premultipliedAlpha: true
	};
	let gl: GL | null = null;
	let isGl2 = false;
	try {
		gl = canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
		isGl2 = !!gl;
		gl ??= canvas.getContext('webgl', attrs) as WebGLRenderingContext | null;
	} catch {
		gl = null;
	}
	if (!gl) return null;
	const g = gl;

	// Everything below is rebuilt from scratch after a context loss.
	let program: WebGLProgram | null = null;
	let posBuf: WebGLBuffer | null = null;
	let uvBuf: WebGLBuffer | null = null;
	let idxBuf: WebGLBuffer | null = null;
	let texture: WebGLTexture | null = null;
	let loc: {
		aPos: number;
		aUv: number;
		uView: WebGLUniformLocation | null;
		uDev: WebGLUniformLocation | null;
		uDepth: WebGLUniformLocation | null;
	} | null = null;
	let gridW = 0;
	let gridH = 0;
	let indexCount = 0;
	let indexType = 0;
	let lastPositions: Float32Array | null = null;
	let lastImage: TexImageSource | null = null;

	function reset() {
		program = posBuf = uvBuf = idxBuf = texture = null;
		loc = null;
		gridW = gridH = indexCount = 0;
		lastPositions = null;
		lastImage = null;
	}
	const onLost = (e: Event) => {
		e.preventDefault();
		reset();
	};
	canvas.addEventListener('webglcontextlost', onLost);

	function init(): boolean {
		if (program) return true;
		const vs = compile(g, g.VERTEX_SHADER, VERT);
		const fs = compile(g, g.FRAGMENT_SHADER, FRAG);
		const p = g.createProgram();
		if (!vs || !fs || !p) return false;
		g.attachShader(p, vs);
		g.attachShader(p, fs);
		g.linkProgram(p);
		if (!g.getProgramParameter(p, g.LINK_STATUS)) return false;
		program = p;
		loc = {
			aPos: g.getAttribLocation(p, 'aPos'),
			aUv: g.getAttribLocation(p, 'aUv'),
			uView: g.getUniformLocation(p, 'uView'),
			uDev: g.getUniformLocation(p, 'uDev'),
			uDepth: g.getUniformLocation(p, 'uDepth')
		};
		posBuf = g.createBuffer();
		uvBuf = g.createBuffer();
		idxBuf = g.createBuffer();
		texture = g.createTexture();
		return true;
	}

	// Static per grid size: UVs (vertex (r, c) sits at (c/(w−1), r/(h−1)) in
	// the ground texture) and the index list, two triangles per cell split on
	// the NE–SW diagonal — the same split dem.ts demEleAt interpolates over.
	function setGrid(w: number, h: number): boolean {
		if (w === gridW && h === gridH) return true;
		const n = w * h;
		const big = n > 65535;
		if (big && !isGl2 && !g.getExtension('OES_element_index_uint')) return false;
		const uv = new Float32Array(n * 2);
		for (let r = 0; r < h; r++) {
			for (let c = 0; c < w; c++) {
				uv[(r * w + c) * 2] = c / (w - 1);
				uv[(r * w + c) * 2 + 1] = r / (h - 1);
			}
		}
		const cells = (w - 1) * (h - 1);
		const idx = big ? new Uint32Array(cells * 6) : new Uint16Array(cells * 6);
		let k = 0;
		for (let r = 0; r < h - 1; r++) {
			for (let c = 0; c < w - 1; c++) {
				const nw = r * w + c;
				const ne = nw + 1;
				const sw = nw + w;
				const se = sw + 1;
				idx[k++] = nw;
				idx[k++] = ne;
				idx[k++] = sw;
				idx[k++] = ne;
				idx[k++] = se;
				idx[k++] = sw;
			}
		}
		g.bindBuffer(g.ARRAY_BUFFER, uvBuf);
		g.bufferData(g.ARRAY_BUFFER, uv, g.STATIC_DRAW);
		g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, idxBuf);
		g.bufferData(g.ELEMENT_ARRAY_BUFFER, idx, g.STATIC_DRAW);
		gridW = w;
		gridH = h;
		indexCount = idx.length;
		indexType = big ? g.UNSIGNED_INT : g.UNSIGNED_SHORT;
		lastPositions = null;
		return true;
	}

	function setTexture(image: TexImageSource) {
		if (image === lastImage) return;
		g.bindTexture(g.TEXTURE_2D, texture);
		g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
		g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, image);
		g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
		g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
		g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
		const iw = (image as { width: number }).width;
		const ih = (image as { height: number }).height;
		// Mipmaps keep the map legible on slopes seen at a grazing angle;
		// WebGL1 only allows them on power-of-two textures.
		if (isGl2 || (isPow2(iw) && isPow2(ih))) {
			g.generateMipmap(g.TEXTURE_2D);
			g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
			const aniso = g.getExtension('EXT_texture_filter_anisotropic');
			if (aniso) {
				const max = g.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
				g.texParameterf(g.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
			}
		} else {
			g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
		}
		lastImage = image;
	}

	return {
		draw(mesh, image, view, devW, devH) {
			if (g.isContextLost()) return false;
			if (canvas.width !== devW) canvas.width = devW;
			if (canvas.height !== devH) canvas.height = devH;
			if (!init() || !loc) return false;
			if (!setGrid(mesh.w, mesh.h)) return false;
			try {
				setTexture(image);
			} catch {
				return false; // e.g. a tainted source
			}

			g.viewport(0, 0, devW, devH);
			g.clearColor(0, 0, 0, 0);
			g.clearDepth(1);
			g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT);
			g.enable(g.DEPTH_TEST);
			g.depthFunc(g.LEQUAL);
			g.disable(g.CULL_FACE);
			g.disable(g.BLEND);
			g.useProgram(program);

			g.bindBuffer(g.ARRAY_BUFFER, posBuf);
			if (mesh.positions !== lastPositions) {
				g.bufferData(g.ARRAY_BUFFER, mesh.positions, g.DYNAMIC_DRAW);
				lastPositions = mesh.positions;
			}
			g.enableVertexAttribArray(loc.aPos);
			g.vertexAttribPointer(loc.aPos, 3, g.FLOAT, false, 0, 0);
			g.bindBuffer(g.ARRAY_BUFFER, uvBuf);
			g.enableVertexAttribArray(loc.aUv);
			g.vertexAttribPointer(loc.aUv, 2, g.FLOAT, false, 0, 0);
			g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, idxBuf);

			g.activeTexture(g.TEXTURE0);
			g.bindTexture(g.TEXTURE_2D, texture);
			g.uniform3f(loc.uView, view.k, view.tx, view.ty);
			g.uniform2f(loc.uDev, devW, devH);
			const span = mesh.depthMax - mesh.depthMin;
			g.uniform2f(loc.uDepth, mesh.depthMin, span > 0 ? 1 / span : 0);

			g.drawElements(g.TRIANGLES, indexCount, indexType, 0);
			return true;
		},
		release() {
			if (canvas.width !== 1) canvas.width = 1;
			if (canvas.height !== 1) canvas.height = 1;
		},
		dispose() {
			canvas.removeEventListener('webglcontextlost', onLost);
			reset();
			g.getExtension('WEBGL_lose_context')?.loseContext();
		}
	};
}
