<script lang="ts">
	import { T } from '@threlte/core';
	import { theme } from '$lib/stores/theme';
	import { sceneItemColor } from '$lib/utils/sceneColors';
	import * as THREE from 'three';
	import { isPolygonRoom, roomVertices, pointInPolygon } from '$lib/utils/roomGeometry';
	import type { CalcZone, RoomConfig, PlaneCalcMode, RefSurface, ZoneDisplayMode } from '$lib/types/project';
	import { valueToColor } from '$lib/utils/colormaps';
	import { formatValue } from '$lib/utils/formatting';
	import { userSettings } from '$lib/stores/settings';
	import { fromMeters, metersPerUnit } from '$lib/utils/unitConversion';
	import { plotSettings, results } from '$lib/stores/project';
	import { zoneLimitSet } from '$lib/stores/plotStyles';
	import { buildColorScale, resolvePlotSettings, valueRange, type ColorScale } from '$lib/utils/plotScale';
	import { drawPlaneData, levelFields, planeGrid, readPlotPalette, NO_ZOOM } from '$lib/utils/planePlot';
	import { planeFrame, planeNormal, frameToWorld } from '$lib/utils/planeWorld';

	const MARKER_SEGMENTS = 12;

	interface Props {
		zone: CalcZone;
		room: RoomConfig;
		scale: number;
		values?: number[][];  // 2D grid of values if calculated
		selected?: boolean;
		highlighted?: boolean;
		onclick?: (event: any) => void;
		globalValueRange?: { min: number; max: number } | null;
		/** Stored values to display units (dose conversion), for the zone's color levels. */
		valueFactor?: number;
	}

	let { zone, room, scale, values, selected = false, highlighted = false, onclick, globalValueRange = null, valueFactor = 1 }: Props = $props();

	// Standard zones in a polygon room are masked to the floor outline by the
	// backend; mirror that when drawing markers before results exist.
	// A zone drawn as a polygon follows its own outline the same way.
	const followsOutline = $derived((zone.vertices?.length ?? 0) >= 3 || (isPolygonRoom(room) && !!zone.isStandard));
	const outline = $derived(zone.vertices && zone.vertices.length >= 3 ? zone.vertices : roomVertices(room));

	// Neutral palette (lamps own hue): grey=disabled, max contrast=highlighted, cyan=selected
	const pointColor = $derived(
		sceneItemColor($theme, { disabled: zone.enabled === false, highlighted, selected })
	);

	// Higher opacity when highlighted or selected for visibility
	const heatmapOpacity = $derived(highlighted ? 0.95 : selected ? 0.9 : 0.8);

	// Get colormap from room config
	const colormap = $derived(room.colormap || 'plasma');

	// Reference surface determines plane orientation
	const refSurface = $derived(zone.ref_surface || 'xy');

	// A plane on a wall (at any angle): u runs along the wall from its first corner, v straight up
	const wallFrame = $derived.by(() => {
		const fr = zone.surface?.startsWith('wall:') ? planeFrame(zone, room) : null;
		return fr?.wall ? fr : null;
	});
	const wallNormal = $derived(wallFrame ? planeNormal(zone, room) : null);
	// Drawn just in front of the wall it lies on, so the two never share a depth
	const wallLift = $derived(wallFrame ? Math.max(0, fromMeters(0.02, $userSettings.units) - (zone.normal_offset ?? 0)) : 0);

	// Determine if we need to flip the V index when reading values
	// Use v_positive_direction from geometry if available, otherwise compute from ref_surface/direction
	const shouldFlipValues = $derived.by(() => {
		// A wall plane's values run down from its top edge, or up from its bottom one when flipped
		if (wallFrame) return !zone.flip;
		// Prefer the computed value from backend geometry
		if (zone.v_positive_direction != null) {
			// When v points negative, values are ordered opposite to world coordinates
			return !zone.v_positive_direction;
		}
		// Fallback: compute from ref_surface and direction (for axis-aligned planes)
		const direction = zone.direction ?? 1;
		if (refSurface === 'xz') {
			// XZ: v points +Z when direction=-1, -Z when direction=1
			// Flip when v points -Z (direction > 0)
			return direction > 0;
		}
		// XY and YZ: v points positive when direction=1, flip when negative
		return direction < 0;
	});

	// Get plane bounds based on reference surface
	function getPlaneBounds(): { u1: number; u2: number; v1: number; v2: number; fixed: number } {
		if (wallFrame) return { u1: wallFrame.u1, u2: wallFrame.u2, v1: wallFrame.v1, v2: wallFrame.v2, fixed: 0 };
		const height = zone.height ?? 0;

		let u1: number, u2: number, v1: number, v2: number;
		switch (refSurface) {
			case 'xz':
				// Vertical plane perpendicular to Y axis
				// U = X, V = Z, fixed = Y (height)
				u1 = zone.x1 ?? 0;
				u2 = zone.x2 ?? room.x;
				v1 = zone.z_min ?? 0;
				v2 = zone.z_max ?? room.z;
				break;
			case 'yz':
				// Vertical plane perpendicular to X axis
				// U = Y, V = Z, fixed = X (height)
				u1 = zone.y1 ?? 0;
				u2 = zone.y2 ?? room.y;
				v1 = zone.z_min ?? 0;
				v2 = zone.z_max ?? room.z;
				break;
			case 'xy':
			default:
				// Horizontal plane at constant Z
				// U = X, V = Y, fixed = Z (height)
				u1 = zone.x1 ?? 0;
				u2 = zone.x2 ?? room.x;
				v1 = zone.y1 ?? 0;
				v2 = zone.y2 ?? room.y;
				break;
		}
		// Normalize so u1 <= u2 and v1 <= v2
		if (u1 > u2) [u1, u2] = [u2, u1];
		if (v1 > v2) [v1, v2] = [v2, v1];
		return { u1, u2, v1, v2, fixed: height };
	}

	// Get grid dimensions from zone or calculate defaults
	function getGridDimensions(): { numU: number; numV: number } {
		if (zone.num_x && zone.num_y) {
			return { numU: zone.num_x, numV: zone.num_y };
		}
		// Fallback: derive from spacing or room.precision
		const bounds = getPlaneBounds();
		const uRange = bounds.u2 - bounds.u1;
		const vRange = bounds.v2 - bounds.v1;
		const uSpacing = zone.x_spacing || fromMeters(0.5, $userSettings.units);
		const vSpacing = zone.y_spacing || fromMeters(0.5, $userSettings.units);
		return {
			numU: Math.max(2, Math.ceil(uRange / uSpacing) + 1),
			numV: Math.max(2, Math.ceil(vRange / vSpacing) + 1)
		};
	}

	// Convert plane coordinates (u, v) to Three.js world coordinates (x, y, z)
	// Note: Three.js uses Y-up, so room Y becomes Three.js Z
	function planeToWorld(u: number, v: number, fixed: number): [number, number, number] {
		if (wallFrame && wallFrame.wall) {
			const [x, y, z] = frameToWorld(wallFrame, u, v);
			const lx = x + wallLift * wallFrame.wall.nx, ly = y + wallLift * wallFrame.wall.ny;
			return [lx * scale, z * scale, -ly * scale];
		}
		switch (refSurface) {
			case 'xz':
				// u=X, v=Z, fixed=Y -> Three.js: (X, Z, Y)
				return [u * scale, v * scale, -fixed * scale];
			case 'yz':
				// u=Y, v=Z, fixed=X -> Three.js: (X, Z, Y)
				return [fixed * scale, v * scale, -u * scale];
			case 'xy':
			default:
				// u=X, v=Y, fixed=Z -> Three.js: (X, Z, Y). A plane on the floor is
				// lifted just above the floor grid and the floor-plan image so the
				// three never share a depth and flicker into each other.
				return [u * scale, Math.max(fixed * scale, floorLift), -v * scale];
		}
	}

	// Floor grid sits at y = 0.001 and the floor-plan image at 0.03 + 0.2% of the
	// room's longest side (Room3D); a floor-level zone goes 2 cm above that.
	const floorLift = $derived(fromMeters(0.05, $userSettings.units) + 0.002 * Math.max(room.x, room.y, room.z) * scale);

	// Build geometry for heatmap surface when values exist
	// Takes colormap and flipV as parameters to ensure reactivity when they change
	function buildSurfaceGeometry(cm: string, flipV: boolean, useOffset: boolean, gvr: { min: number; max: number } | null): THREE.BufferGeometry | null {
		if (!values || values.length === 0) return null;

		const bounds = getPlaneBounds();
		const numU = values.length;
		const numV = values[0].length;

		const geometry = new THREE.BufferGeometry();
		const positions: number[] = [];
		const colors: number[] = [];
		const uvs: number[] = [];
		const indices: number[] = [];

		// Find value range for color mapping (use global range if provided).
		// Cells outside a polygon room's outline carry NaN and are skipped.
		let minVal: number, maxVal: number;
		if (gvr) {
			minVal = gvr.min;
			maxVal = gvr.max;
		} else {
			minVal = Infinity;
			maxVal = -Infinity;
			for (const row of values) {
				for (const v of row) {
					if (!Number.isFinite(v)) continue;
					if (v < minVal) minVal = v;
					if (v > maxVal) maxVal = v;
				}
			}
			if (!Number.isFinite(minVal)) { minVal = 0; maxVal = 0; }
		}
		const range = maxVal - minVal || 1;

		// Create vertices with colors based on values
		const isHole: boolean[] = new Array(numU * numV);
		for (let i = 0; i < numU; i++) {
			for (let j = 0; j < numV; j++) {
				const u = useOffset
					? bounds.u1 + ((i + 0.5) / numU) * (bounds.u2 - bounds.u1)
					: bounds.u1 + (i / (numU - 1)) * (bounds.u2 - bounds.u1);
				const v = useOffset
					? bounds.v1 + ((j + 0.5) / numV) * (bounds.v2 - bounds.v1)
					: bounds.v1 + (j / (numV - 1)) * (bounds.v2 - bounds.v1);
				const [wx, wy, wz] = planeToWorld(u, v, bounds.fixed);
				positions.push(wx, wy, wz);

				// Color based on value using the room's colormap
				// Flip V index when v axis points in negative direction (values ordered opposite to world coords)
				const valueJ = flipV ? (numV - 1 - j) : j;
				const val = values[i][valueJ];
				const hole = !Number.isFinite(val);
				isHole[i * numV + j] = hole;
				const t = hole ? 0 : (val - minVal) / range;
				const color = valueToColor(t, cm);
				colors.push(color.r, color.g, color.b);
				// Texture coordinates at the value's cell centre, v up (the contour texture's layout)
				uvs.push((i + 0.5) / numU, (j + 0.5) / numV);
			}
		}

		// Create triangle indices, leaving out any triangle that touches a hole
		for (let i = 0; i < numU - 1; i++) {
			for (let j = 0; j < numV - 1; j++) {
				const a = i * numV + j;
				const b = i * numV + (j + 1);
				const c = (i + 1) * numV + j;
				const d = (i + 1) * numV + (j + 1);
				if (!isHole[a] && !isHole[b] && !isHole[c]) indices.push(a, b, c);
				if (!isHole[b] && !isHole[d] && !isHole[c]) indices.push(b, d, c);
			}
		}

		geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
		geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
		geometry.setIndex(indices);
		geometry.computeVertexNormals();
		geometry.computeBoundingBox();
		geometry.computeBoundingSphere();

		return geometry;
	}

	// Get the plane normal direction in Three.js coordinates (Y-up)
	function getPlaneNormal(ref: RefSurface, direction: number): THREE.Vector3 {
		if (wallNormal) return new THREE.Vector3(wallNormal[0], wallNormal[2], -wallNormal[1]);
		const dir = direction || 1;
		switch (ref) {
			case 'xy': return new THREE.Vector3(0, dir, 0);   // normal along Three.js Y (room Z)
			case 'xz': return new THREE.Vector3(0, 0, -dir);  // normal along Three.js -Z (room Y)
			case 'yz': return new THREE.Vector3(dir, 0, 0);   // normal along Three.js X (room X)
			default:   return new THREE.Vector3(0, dir, 0);
		}
	}

	// Compute marker radius from zone/grid dimensions so markers scale with room size
	function computeMarkerRadius(): number {
		const bounds = getPlaneBounds();
		const { numU, numV } = getGridDimensions();
		const uSpacing = numU > 1 ? (bounds.u2 - bounds.u1) / (numU - 1) : (bounds.u2 - bounds.u1);
		const vSpacing = numV > 1 ? (bounds.v2 - bounds.v1) / (numV - 1) : (bounds.v2 - bounds.v1);
		const minSpacing = Math.min(uSpacing, vSpacing);
		// Radius = 15% of smallest spacing: a fine dot grid that stays clear of what it covers
		return Math.max(fromMeters(0.001, $userSettings.units), minSpacing * 0.15);
	}

	// Convert room direction vector to Three.js direction (Y-up, Z-negated)
	function roomDirToThreeJS(d: [number, number, number]): THREE.Vector3 {
		return new THREE.Vector3(d[0], d[2], -d[1]).normalize();
	}

	// Convert room position to Three.js scaled position
	function roomPosToThreeJS(p: [number, number, number]): THREE.Vector3 {
		return new THREE.Vector3(p[0] * scale, p[2] * scale, -p[1] * scale);
	}

	// Build the appropriate marker geometry for each calc type
	function buildMarkerGeometry(calcMode: PlaneCalcMode): THREE.BufferGeometry {
		const r = computeMarkerRadius();
		const s = MARKER_SEGMENTS;
		switch (calcMode) {
			case 'fluence_rate':
				return new THREE.SphereGeometry(r, s, 6);
			case 'planar_max':
				return new THREE.SphereGeometry(r, s, 6, 0, Math.PI * 2, 0, Math.PI / 2);
			case 'planar_normal':
				return new THREE.CircleGeometry(r, s);
			case 'vertical':
			case 'eye_worst_case':
				return new THREE.CircleGeometry(r, s);
			case 'vertical_dir':
				return new THREE.CircleGeometry(r, s, 0, Math.PI);
			case 'eye_directional':
			case 'eye_target': {
				// Cone (arrowhead) pointing +Y by default, base at origin
				const coneR = r * 0.5;
				const coneH = r * 2.5;
				const cone = new THREE.ConeGeometry(coneR, coneH, s);
				cone.translate(0, coneH / 2, 0);
				return cone;
			}
			default:
				return new THREE.SphereGeometry(r, s, 6);
		}
	}

	// Build orientation quaternion for each shape based on calc type and plane orientation
	function buildOrientationQuaternion(
		calcMode: PlaneCalcMode,
		ref: RefSurface,
		direction: number,
		viewDirection?: [number, number, number]
	): THREE.Quaternion {
		const q = new THREE.Quaternion();
		switch (calcMode) {
			case 'fluence_rate':
				// Sphere — no orientation needed
				return q;
			case 'planar_max': {
				// Dome points along plane normal
				const normal = getPlaneNormal(ref, direction);
				q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), normal);
				return q;
			}
			case 'planar_normal': {
				// Flat disc faces along plane normal — CircleGeometry faces +Z by default
				const normal = getPlaneNormal(ref, direction);
				q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
				return q;
			}
			case 'vertical':
			case 'eye_worst_case':
				// CircleGeometry is already in XY plane (vertical in Three.js)
				// DoubleSide material handles back-face visibility
				return q;
			case 'vertical_dir': {
				// Half-disc with flat edge facing the normal direction
				const face = getPlaneNormal(ref, direction);
				// Choose an up vector that isn't parallel to face
				let up = new THREE.Vector3(0, 1, 0);
				if (Math.abs(face.dot(up)) > 0.9) {
					up = new THREE.Vector3(0, 0, 1);
				}
				const right = new THREE.Vector3().crossVectors(up, face).normalize();
				up = new THREE.Vector3().crossVectors(face, right).normalize();
				const m = new THREE.Matrix4().makeBasis(right, up, face);
				q.setFromRotationMatrix(m);
				return q;
			}
			case 'eye_directional': {
				// Cone points along view direction (shared for all instances)
				if (!viewDirection) return q;
				const dir = roomDirToThreeJS(viewDirection);
				q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
				return q;
			}
			case 'eye_target':
				// Per-instance orientation — handled in buildInstancedMesh
				return q;
			default:
				return q;
		}
	}

	// Build an InstancedMesh with shaped markers at each grid position
	function buildInstancedMesh(
		calcMode: PlaneCalcMode,
		ref: RefSurface,
		direction: number,
		useOffset: boolean,
		color: string,
		viewDirection?: [number, number, number],
		viewTarget?: [number, number, number]
	): THREE.InstancedMesh {
		const bounds = getPlaneBounds();
		const { numU, numV } = getGridDimensions();
		const count = numU * numV;

		const geometry = buildMarkerGeometry(calcMode);
		// Faint until the zone is hovered or selected
		const solid = highlighted || selected;
		const material = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: !solid, opacity: solid ? 1 : 0.6, depthWrite: solid });
		const mesh = new THREE.InstancedMesh(geometry, material, count);

		const sharedOrientation = buildOrientationQuaternion(calcMode, ref, direction, viewDirection);
		const perInstanceTarget = calcMode === 'eye_target' && viewTarget;
		const targetPos = perInstanceTarget ? roomPosToThreeJS(viewTarget) : null;
		const scaleVec = new THREE.Vector3(scale, scale, scale);
		const mat = new THREE.Matrix4();

		let idx = 0;
		for (let i = 0; i < numU; i++) {
			for (let j = 0; j < numV; j++) {
				const u = useOffset
					? bounds.u1 + ((i + 0.5) / numU) * (bounds.u2 - bounds.u1)
					: bounds.u1 + (i / (numU - 1)) * (bounds.u2 - bounds.u1);
				const v = useOffset
					? bounds.v1 + ((j + 0.5) / numV) * (bounds.v2 - bounds.v1)
					: bounds.v1 + (j / (numV - 1)) * (bounds.v2 - bounds.v1);
				// Horizontal standard zones in a polygon room are masked to the outline
				if (followsOutline && ref === 'xy' && !wallFrame && !pointInPolygon(outline, u, v)) continue;
				// A drawn wall plane's points outside its outline are not computed
				if (wallFrame?.outline && !pointInPolygon(wallFrame.outline, u, v)) continue;
				const [wx, wy, wz] = planeToWorld(u, v, bounds.fixed);
				const pos = new THREE.Vector3(wx, wy, wz);

				let orientation: THREE.Quaternion;
				if (perInstanceTarget && targetPos) {
					// Each cone points from its grid position toward the target
					const dir = targetPos.clone().sub(pos);
					if (dir.lengthSq() > 1e-8) {
						dir.normalize();
						orientation = new THREE.Quaternion().setFromUnitVectors(
							new THREE.Vector3(0, 1, 0), dir
						);
					} else {
						orientation = sharedOrientation;
					}
				} else {
					orientation = sharedOrientation;
				}

				mat.compose(pos, orientation, scaleVec);
				mesh.setMatrixAt(idx, mat);
				idx++;
			}
		}

		mesh.count = idx;
		mesh.instanceMatrix.needsUpdate = true;
		return mesh;
	}

	// Reverse-map primitive fields (horiz, vert, direction) to a PlaneCalcMode
	// so standard zones (EyeLimits, SkinLimits) get the correct marker shape.
	function deriveCalcMode(zone: CalcZone): PlaneCalcMode {
		if (zone.calc_mode) return zone.calc_mode;
		if (zone.horiz) return 'planar_normal';
		if (zone.vert) return zone.direction ? 'vertical_dir' : 'vertical';
		return zone.direction ? 'planar_max' : 'fluence_rate';
	}

	// Resolve display_mode, migrating from legacy show_values
	const displayMode = $derived<ZoneDisplayMode>(
		zone.display_mode ?? (zone.show_values === false ? 'markers' : 'heatmap')
	);

	// Build a single quad for the values overlay, visible from both sides via DoubleSide material.
	// Uses flipY=false on the texture so canvas Y maps directly to UV V.
	function buildValuesQuadGeometry(): THREE.BufferGeometry {
		const bounds = getPlaneBounds();
		const bl = planeToWorld(bounds.u1, bounds.v1, bounds.fixed);
		const br = planeToWorld(bounds.u2, bounds.v1, bounds.fixed);
		const tl = planeToWorld(bounds.u1, bounds.v2, bounds.fixed);
		const tr = planeToWorld(bounds.u2, bounds.v2, bounds.fixed);

		const positions = new Float32Array([
			...bl, ...br, ...tl, ...tr
		]);
		const uvs = new Float32Array([
			0, 0,  1, 0,  0, 1,  1, 1
		]);
		const indices = [0, 2, 1, 1, 2, 3];

		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
		geometry.setIndex(indices);
		return geometry;
	}

	// Build a canvas texture with formatted values at each grid point
	function buildValuesOverlay(flipV: boolean, useOffset: boolean): { texture: THREE.CanvasTexture; geometry: THREE.BufferGeometry } | null {
		if (!values || values.length === 0) return null;

		const numU = values.length;
		const numV = values[0].length;

		// Canvas size: allocate pixels per cell for readability
		// Cap total canvas size to 4096px (safe GPU texture limit) to avoid
		// hanging on large grids (e.g. 101x101 standard zones at 0.1m spacing)
		const MAX_TEXTURE_SIZE = 4096;
		const baseCellPx = 128;
		const cellPx = Math.min(
			baseCellPx,
			Math.floor(MAX_TEXTURE_SIZE / Math.max(numU, numV))
		);
		// If cells are too small for legible text, skip the overlay entirely
		if (cellPx < 16) return null;

		const width = numU * cellPx;
		const height = numV * cellPx;

		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d')!;
		ctx.clearRect(0, 0, width, height);

		// Determine font size: scale to fit the longest value string within a cell
		const flatValues = values.flat().filter((v) => Number.isFinite(v));
		const maxLen = flatValues.reduce((max, v) => {
			const len = formatValue(v, room.precision ?? 1).length;
			return len > max ? len : max;
		}, 1);
		// ~0.6em per character in monospace; leave some padding
		const fontByWidth = cellPx * 0.85 / (maxLen * 0.6);
		const fontSize = Math.max(10, Math.min(fontByWidth, cellPx * 0.45));

		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.font = `bold ${Math.round(fontSize)}px monospace`;

		for (let i = 0; i < numU; i++) {
			for (let j = 0; j < numV; j++) {
				const valueJ = flipV ? (numV - 1 - j) : j;
				const val = values[i][valueJ];
				if (!Number.isFinite(val)) continue; // outside the room outline
				const text = formatValue(val, room.precision ?? 1);

				const cx = (i + 0.5) * cellPx;
				// With flipY=false, canvas Y maps directly to UV V:
				// j=0 (low V, min coord) → canvas top, j=max → canvas bottom
				const cy = (j + 0.5) * cellPx;

				// Dark outline for contrast against any background
				ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
				ctx.lineWidth = Math.max(3, fontSize * 0.12);
				ctx.strokeText(text, cx, cy);
				ctx.fillStyle = '#ffffff';
				ctx.fillText(text, cx, cy);
			}
		}

		const texture = new THREE.CanvasTexture(canvas);
		texture.flipY = false;
		texture.minFilter = THREE.LinearFilter;
		texture.magFilter = THREE.LinearFilter;
		texture.generateMipmaps = false;

		return { texture, geometry: buildValuesQuadGeometry() };
	}

	// Build a normal-direction arrow at the center of the zone
	function buildNormalArrow(
		ref: RefSurface,
		direction: number,
		color: string,
		viewDirection?: [number, number, number]
	): THREE.ArrowHelper {
		const bounds = getPlaneBounds();
		const centerU = (bounds.u1 + bounds.u2) / 2;
		const centerV = (bounds.v1 + bounds.v2) / 2;
		const [cx, cy, cz] = planeToWorld(centerU, centerV, bounds.fixed);
		const origin = new THREE.Vector3(cx, cy, cz);

		const arrowDir = viewDirection
			? roomDirToThreeJS(viewDirection)
			: getPlaneNormal(ref, direction);

		// Arrow length — sqrt-scaled from the smaller zone dimension so
		// normals stay visible without becoming massive in large rooms.
		const uSpan = (bounds.u2 - bounds.u1) * scale;
		const vSpan = (bounds.v2 - bounds.v1) * scale;
		// sqrt scaling is done in meters so the arrow is the same physical size in any unit
		const minSpanM = Math.min(uSpan, vSpan) * metersPerUnit($userSettings.units);
		const arrowLength = fromMeters(Math.min(2.0, Math.max(0.05, Math.sqrt(minSpanM) * 0.3)), $userSettings.units);

		return new THREE.ArrowHelper(
			arrowDir,
			origin,
			arrowLength,
			new THREE.Color(color).getHex(),
			arrowLength * 0.3,  // head length
			arrowLength * 0.15  // head width
		);
	}

	// Derived values
	const useOffset = $derived(zone.offset !== false);
	const effectiveCalcMode = $derived(deriveCalcMode(zone));
	// The zone's contour levels and colors, as its plot window draws them
	const zonePlot = $derived(resolvePlotSettings('plane', $plotSettings[zone.id], displayMode));
	const bandScale = $derived.by((): ColorScale | null => {
		if (!values || values.length === 0 || displayMode !== 'contours') return null;
		return buildColorScale({ ...zonePlot, view: 'contours' }, valueRange(values.flat(), valueFactor), colormap, zoneLimitSet(zone, $results?.zones?.[zone.id]));
	});
	const palette = $derived.by(() => {
		void $theme;
		return readPlotPalette();
	});

	// Pass colormap, offset, and globalValueRange to ensure geometry rebuilds when they change
	const surfaceGeometry = $derived(buildSurfaceGeometry(colormap, shouldFlipValues, useOffset, globalValueRange));

	// Contours drawn by the plot window's renderer onto a texture over the surface
	const contourTexture = $derived.by((): THREE.CanvasTexture | null => {
		if (displayMode !== 'contours' || !bandScale?.levels || !values?.length) return null;
		// The texture's rows run top-down; the surface's v runs up, so build the grid the other way round
		const grid = planeGrid(values, !shouldFlipValues, valueFactor);
		const cellPx = Math.max(4, Math.min(32, Math.floor(2048 / Math.max(grid.nU, grid.nV))));
		const canvas = document.createElement('canvas');
		canvas.width = grid.nU * cellPx;
		canvas.height = grid.nV * cellPx;
		const ctx = canvas.getContext('2d');
		if (!ctx) return null;
		drawPlaneData(ctx, { x: 0, y: 0, w: canvas.width, h: canvas.height }, NO_ZOOM, {
			grid,
			view: 'contours',
			scale: bandScale,
			fields: levelFields(grid, !shouldFlipValues, bandScale.levelLimits),
			filled: zonePlot.filled,
			decimals: zonePlot.decimals,
			palette,
			px: Math.max(1, canvas.width / 600),
			clearHoles: true,
		});
		const texture = new THREE.CanvasTexture(canvas);
		texture.colorSpace = THREE.SRGBColorSpace;
		return texture;
	});
	$effect(() => {
		const texture = contourTexture;
		return () => texture?.dispose();
	});
	const hasValues = $derived(values && values.length > 0);
	const valuesOverlay = $derived(displayMode === 'numeric' ? buildValuesOverlay(shouldFlipValues, useOffset) : null);

	// buildInstancedMesh is O(num_x * num_y) and allocates a Vector3 and a Matrix4
	// per grid point — 2,500 points for each of the two standard zones present in
	// every room. It is only ever mounted by the fallback branch of the template
	// below, so gate it on that branch rather than rebuilding it on every store
	// emit. These conditions mirror the template's; keep the two in sync.
	const showsNone = $derived(zone.enabled !== false && displayMode === 'none');
	const showsHeatmap = $derived(
		zone.enabled !== false && hasValues && displayMode === 'heatmap' && !!surfaceGeometry
	);
	const showsNumeric = $derived(
		zone.enabled !== false && hasValues && displayMode === 'numeric' && !!valuesOverlay
	);
	const showsContours = $derived(
		zone.enabled !== false && hasValues && displayMode === 'contours' && !!surfaceGeometry && !!contourTexture
	);
	const needsMarkers = $derived(!showsNone && !showsHeatmap && !showsNumeric && !showsContours);
	const markerMesh = $derived(
		needsMarkers
			? buildInstancedMesh(
					effectiveCalcMode,
					refSurface,
					zone.direction ?? 0,
					useOffset,
					pointColor,
					zone.view_direction,
					zone.view_target
				)
			: null
	);

	// Normal arrow for directional calc types (not eye_target — it gets a target marker instead)
	const showNormalArrow = $derived(
		(effectiveCalcMode === 'planar_normal' || effectiveCalcMode === 'planar_max' ||
		 effectiveCalcMode === 'vertical_dir' ||
		 effectiveCalcMode === 'eye_directional')
		&& zone.enabled !== false
	);
	const normalArrow = $derived(showNormalArrow ? buildNormalArrow(
		refSurface, zone.direction ?? 1, pointColor,
		effectiveCalcMode === 'eye_directional' ? zone.view_direction : undefined
	) : null);

	// Target point marker for eye_target mode
	function buildTargetMarker(target: [number, number, number], color: string): THREE.Group {
		const pos = roomPosToThreeJS(target);
		const bounds = getPlaneBounds();
		const uSpan = (bounds.u2 - bounds.u1) * scale;
		const vSpan = (bounds.v2 - bounds.v1) * scale;
		const size = Math.min(uSpan, vSpan) * 0.015;

		const group = new THREE.Group();
		group.position.copy(pos);

		// Inner solid sphere
		const sphere = new THREE.Mesh(
			new THREE.SphereGeometry(size, 8, 8),
			new THREE.MeshBasicMaterial({ color })
		);
		group.add(sphere);

		// Wireframe octahedron shell
		const octa = new THREE.Mesh(
			new THREE.OctahedronGeometry(size * 2.5),
			new THREE.MeshBasicMaterial({ color, wireframe: true })
		);
		group.add(octa);

		return group;
	}

	const showTargetMarker = $derived(
		effectiveCalcMode === 'eye_target' && zone.view_target != null && zone.enabled !== false
	);
	const targetMarker = $derived(showTargetMarker
		? buildTargetMarker(zone.view_target!, pointColor)
		: null
	);

	// Cleanup surface geometry when it changes
	$effect(() => {
		const geo = surfaceGeometry;
		return () => { geo?.dispose(); };
	});

	// Cleanup instanced mesh resources when it changes
	$effect(() => {
		const mesh = markerMesh;
		if (!mesh) return;
		return () => {
			mesh.geometry.dispose();
			(mesh.material as THREE.Material).dispose();
		};
	});

	// Cleanup values overlay resources when it changes
	$effect(() => {
		const overlay = valuesOverlay;
		return () => {
			if (overlay) {
				overlay.texture.dispose();
				overlay.geometry.dispose();
			}
		};
	});

	// Cleanup normal arrow resources when it changes
	$effect(() => {
		const arrow = normalArrow;
		return () => {
			if (arrow) {
				arrow.line.geometry.dispose();
				(arrow.line.material as THREE.Material).dispose();
				arrow.cone.geometry.dispose();
				(arrow.cone.material as THREE.Material).dispose();
			}
		};
	});

	// Cleanup target marker resources when it changes
	$effect(() => {
		const marker = targetMarker;
		return () => {
			if (marker) {
				marker.traverse((child) => {
					if (child instanceof THREE.Mesh) {
						child.geometry.dispose();
						(child.material as THREE.Material).dispose();
					}
				});
			}
		};
	});
</script>

{#if zone.enabled !== false && displayMode === 'none'}
	<!-- None mode: no visualization -->
{:else if zone.enabled !== false && hasValues && displayMode === 'heatmap' && surfaceGeometry}
	<!-- Heatmap surface -->
	<T.Mesh geometry={surfaceGeometry} renderOrder={1} onclick={onclick} userData={{ clickType: 'zone', clickId: zone.id }} oncreate={(ref) => { if (onclick) ref.cursor = 'pointer'; }}>
		<T.MeshBasicMaterial
			polygonOffset={true}
			polygonOffsetFactor={-1}
			polygonOffsetUnits={-2}
			vertexColors
			transparent
			opacity={heatmapOpacity}
			side={THREE.DoubleSide}
			depthWrite={false}
		/>
	</T.Mesh>
{:else if zone.enabled !== false && hasValues && displayMode === 'contours' && surfaceGeometry && contourTexture}
	<!-- Contours: the plot window's contour image on the surface -->
	<T.Mesh geometry={surfaceGeometry} renderOrder={1} onclick={onclick} userData={{ clickType: 'zone', clickId: zone.id }} oncreate={(ref) => { if (onclick) ref.cursor = 'pointer'; }}>
		<T.MeshBasicMaterial
			polygonOffset={true}
			polygonOffsetFactor={-1}
			polygonOffsetUnits={-2}
			map={contourTexture}
			transparent
			opacity={heatmapOpacity}
			side={THREE.DoubleSide}
			depthWrite={false}
		/>
	</T.Mesh>
{:else if zone.enabled !== false && hasValues && displayMode === 'numeric' && valuesOverlay}
	<!-- Numerical values on a textured quad (double-sided with correct text orientation) -->
	<T.Mesh
		geometry={valuesOverlay.geometry}
		renderOrder={2}
		onclick={onclick}
		userData={{ clickType: 'zone', clickId: zone.id }}
		oncreate={(ref) => { if (onclick) ref.cursor = 'pointer'; }}
	>
		<T.MeshBasicMaterial
			map={valuesOverlay.texture}
			transparent
			side={THREE.DoubleSide}
			depthWrite={false}
		/>
	</T.Mesh>
{:else if markerMesh}
	<!-- Shaped markers at grid positions (uncalculated, markers mode, or disabled) -->
	<T is={markerMesh} onclick={onclick} userData={{ clickType: 'zone', clickId: zone.id }} oncreate={(ref) => { if (onclick) ref.cursor = 'pointer'; }} />
{/if}

{#if normalArrow}
	<!-- Normal direction arrow at center of planar_normal zones -->
	<T is={normalArrow} />
{/if}

{#if targetMarker}
	<!-- Target point marker for eye_target mode -->
	<T is={targetMarker} />
{/if}
