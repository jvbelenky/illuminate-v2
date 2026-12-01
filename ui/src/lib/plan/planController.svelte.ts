import { tick } from 'svelte';
import { get } from 'svelte/store';
import type PlanCanvas from '$lib/components/PlanCanvas.svelte';
import type { CanvasTool, PlanShape } from '$lib/components/PlanCanvas.svelte';
import type { CalcZone, FloorPlanPlacement, LampInstance } from '$lib/types/project';
import type { PlanContext } from '$lib/workspace/editorNav';
import type { PlanActions, PlanScene } from './planActions';
import { draftsFromObjects, draftFromPolygon, duplicateDraft, objectFromDraft, footprintGeometry, type ObstacleDraft } from '$lib/utils/obstacleDrafts';
import { footprintUpdate } from '$lib/utils/objectGeometry';
import { clipToRect, normalizeYaw, rotateShapeBy } from './shapeTransform';
import { moveLampWithAim, movePointWithAim, pointPlacement } from '$lib/utils/lampMove';
import { nextHit, orderHits, type ViewHit } from './viewPick';
import { zoneHasFootprint, zoneFootprint, footprintGeometry as zoneFootprintGeometry } from '$lib/utils/zoneFootprint';
import { displayDimension } from '$lib/utils/formatting';
import { unitAbbrev, unitsPerMeter, unitSnap, lengthFactor, roundToUnit, fromMeters, type LengthUnit } from '$lib/utils/unitConversion';
import {
  type Vertex,
  polygonArea,
  polygonBoundingBox,
  polygonEdgeLengths,
  edgeMidpoints,
  validatePolygon,
  normalizeCCW,
  pointInPolygon,
} from '$lib/utils/roomGeometry';
import { imageRect, imageCorners, DEFAULT_FLOORPLAN_OPACITY } from '$lib/utils/floorplanImage';
import { placementFromFrame, type ImportFrame } from '$lib/floorplan/importFrame';
import { wallNames, wallObject, type WallMeters } from '$lib/floorplan/wallStructures';
import { defaultObject } from '$lib/types/project';
import { decodeFloorPlanFile, isSupportedFloorPlanFile, FloorPlanDecodeError, type DecodedFloorPlan } from '$lib/utils/floorplanDecode';
import { planShouldHandleKey } from './planKeys';
import { fitAffine, type Affine } from './zoneField';
import { clipboard, setClipboard, takePaste, type ClipboardContent } from './clipboard';
import { stepSurface as stepSurfaceFrom, viewSurfaces, planSurface, wallIndex, wallSegment, zoneSurface, zoneWallIndex, toWall, fromWall, type Surface, type WallSegment } from '$lib/utils/surfaces';
import { pickMode, type PickRequest } from '$lib/stores/pickMode';
import { wallOutline, wallDepth, projectLamps, projectStructures, neighbourLabels, wallToCanvas, canvasToWall, unprojectLampMove, unprojectStructureMove } from './wallProjection';
import { wallPlaneOutline } from '$lib/utils/planeWorld';
import { tileGrid, tileLines, clipTileLines, snapToTileCentre, keepOutEditAllowed, pointMoveAllowed, polygonInRoom, MAX_CEILING_ITEMS, type CeilingItem, type CeilingKind, type CeilingKeepOut, type CeilingPointItem } from '$lib/ceiling/ceilingLayout';

/** A lamp (Lamps context) or a calc point (Zones context) on the plan. */
export interface Marker { id: string; name: string; x: number; y: number; ax: number; ay: number; enabled: boolean; /** Draw the name; false only for a lamp with its 2D label off */ label?: boolean }

interface PlanHistory { undo(): void; redo(): void; canUndo: boolean; canRedo: boolean }

const clone = (vs: Vertex[]) => vs.map((v) => [v[0], v[1]] as Vertex);
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
/** The picks the plan answers: a point's Place and Aim, a lamp's Position and Aim. */
type PlanPickType = 'point_position' | 'aim_point' | 'lamp_position' | 'lamp_aim';
/** A one-shot edit-strip tool: the next canvas gesture does it, then it is off. */
export type StripTool = 'grid' | 'move' | 'aim';

/** The image the floor plan import window is configuring: a new upload, or the current image reopened. */
export interface FloorplanImportSession {
  /** The decoded file ('' until a file is chosen: the window opens on Select floor plan file). */
  src: string;
  mime: string;
  widthPx: number;
  heightPx: number;
  fileName: string | null;
  /** A PDF's file and page, so the page picker can reopen it. */
  pdf: { file: File; page: number; pageCount: number } | null;
  /** The current image's id when reopened (Adjust image…); null for a new image. */
  imageId: string | null;
  /** The placement to start from (reopened, or a same-size page of the same PDF). */
  initial: FloorPlanPlacement | null;
  /** The image's opacity as the window shows it, and as the plan view will (full by default). */
  opacity: number;
}
/** A selected shape (structure, zone outline, keep-out area, or the room outline on Floorplan) is selected for moving, resizing and rotating, or has its corners editable. */
export type ShapeMode = 'select' | 'corners';
/** What a drawing makes: a polygon clicked corner by corner, or a rectangle dragged out. */
export type DrawShape = 'polygon' | 'rect';
/** The canvas cursor while a tool is active (over the Pan or Zoom cursor). */
export type ToolCursor = 'move' | 'crosshair' | 'default';
const PLAN_PICKS: readonly string[] = ['point_position', 'aim_point', 'lamp_position', 'lamp_aim'];
/** A flow waiting for the 2D canvas is dropped if the canvas takes longer than this. */
const CANVAS_WAIT_MS = 2000;
/** In a wall view only structures at least this opaque (near the wall) can be dragged, so far ones don't steal clicks. */
const WALL_DRAGGABLE_OPACITY = 0.5;

/**
 * The same polygon up to where it starts and which way it winds. The store
 * keeps outlines CCW (and an origin rectangle as plain x/y), so an applied
 * draft can come back reordered; the corner table must not jump when it does.
 */
export function samePolygon(a: Vertex[], b: Vertex[]): boolean {
  const n = a.length;
  if (n !== b.length) return false;
  if (n === 0) return true;
  const close = (p: Vertex, q: Vertex) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9;
  for (let start = 0; start < n; start++) {
    for (const dir of [1, -1]) {
      if (a.every((p, i) => close(p, b[(((start + dir * i) % n) + n) % n]))) return true;
    }
  }
  return false;
}

/** The polygon moved up and right just enough that no corner is below zero (unchanged when none is). */
export function intoFirstQuadrant(vs: Vertex[]): Vertex[] {
  if (!vs.length) return vs;
  const dx = Math.max(0, -Math.min(...vs.map((p) => p[0])));
  const dy = Math.max(0, -Math.min(...vs.map((p) => p[1])));
  if (dx === 0 && dy === 0) return vs;
  return vs.map(([x, y]) => [Math.max(0, r6(x + dx)), Math.max(0, r6(y + dy))] as Vertex);
}

export { isTypingTarget, planShouldHandleKey } from './planKeys';

/**
 * The guided plan editor's state and behaviour: the outline, obstacles, lamps,
 * calc zones and reference image, and the keyboard. Every finished edit goes
 * through `actions`; the stored scene is read through `scene()`. Whoever renders
 * the canvas binds `canvas`, `draft`, `drawing`, `selectedIndex` and `tool`, and
 * keeps the draft following the stored polygon with an effect that calls
 * `followSource(ctl.source)`.
 */
export class PlanController {
  readonly actions: PlanActions;
  readonly scene: () => PlanScene;
  readonly history: PlanHistory | undefined;

  // Every finished edit is applied at once through `actions`; the scene is as
  // stored. The canvas edits `draft`, a copy of one polygon (the outline, or the
  // selected obstacle's world footprint) that only lives for the gesture in
  // flight. An edit that leaves the polygon invalid stays local (drawn red) and
  // is not applied, so the stored scene is always the last valid one.
  draft = $state<Vertex[]>([]);
  // 'custom' while placing or picking: the canvas hands clicks and moves to us
  tool = $state<CanvasTool>('edit');
  drawing = $state(false);
  selectedIndex = $state(-1);
  #canvas = $state<PlanCanvas | null>(null);
  get canvas(): PlanCanvas | null {
    return this.#canvas;
  }
  set canvas(c: PlanCanvas | null) {
    this.#canvas = c;
    const pending = this.#pendingCanvas;
    if (!c || !pending) return;
    this.#pendingCanvas = null;
    // Once the canvas has mounted; dropped if it took too long to come
    tick().then(() => {
      if (this.#canvas && Date.now() - pending.at <= CANVAS_WAIT_MS) pending.run();
    });
  }
  /** Asked when a flow needs the 2D canvas and it is not there (the host shows the 2D view). */
  onNeedCanvas: (() => void) | undefined = undefined;
  #pendingCanvas: { run: () => void; at: number } | null = null;
  /** Run a flow that needs the canvas now, or once the host has brought it up. */
  private withCanvas(run: () => void) {
    if (this.#canvas || !this.onNeedCanvas) {
      run();
      return;
    }
    this.#pendingCanvas = { run, at: Date.now() };
    this.onNeedCanvas();
  }
  /** Run a tool that works on the 2D canvas (the edit strip in 3D brings the 2D view up first). */
  inCanvas = (run: () => void) => this.withCanvas(run);

  // --- Edit-strip tools. Move grid and Move are one-shot: a button arms one,
  // the next canvas gesture does it, and the canvas goes back to Pan or Zoom.
  // Aim stays on, gesture after gesture, until Move, Aim again or Escape.
  // Again, or Escape, cancels.
  activeTool = $state<StripTool | null>(null);
  /** A gesture the active tool started: its pointer-up ends the tool. */
  #toolGesture = false;
  readonly toolCursor = $derived.by<ToolCursor | null>(() => {
    if (this.drawing) return 'crosshair';
    switch (this.activeTool) {
      case 'grid':
      case 'move':
        return 'move';
      case 'aim':
        return 'crosshair';
      default:
        return null;
    }
  });
  /** Arm a tool, or cancel it when it is the active one. */
  toggleTool = (t: StripTool) => {
    if (this.activeTool === t) {
      this.endTool();
      return;
    }
    if (this.drawing || (t === 'grid' && !this.tilesActive)) return;
    // Move and Aim act on the selected lamps (or the selected calc point): without one there is nothing to arm
    if (t !== 'grid' && this.onLamps && !this.liveLampIds.length) return;
    this.activeTool = t;
  };
  endTool = () => {
    this.activeTool = null;
    this.#toolGesture = false;
  };
  /** A tool's gesture is over: one-shot tools go off, Aim stays on for the next one. */
  private endToolGesture() {
    if (!this.#toolGesture) return;
    if (this.activeTool === 'aim') this.#toolGesture = false;
    else this.endTool();
  }
  /** An edit settled on the canvas (a corner, a move, a resize or a turn): apply it. */
  onCanvasEdit = () => {
    this.commitDraft();
  };
  /** A press on empty canvas with a tool armed: the tool takes the drag. */
  private startToolDrag(event: PointerEvent): boolean {
    const canvas = this.canvas;
    const t = this.activeTool;
    if (!t || !canvas) return false;
    if (t === 'grid') {
      this.startGridDrag(event);
    } else if (t === 'move' || t === 'aim') {
      // The selected lamps, or the selected calc point
      const ids = this.onLamps ? this.liveLampIds : this.selectedPoint ? [this.selectedPoint.id] : [];
      if (!ids.length) {
        // Nothing left to move or aim (the selection went away): the tool goes with it
        this.endTool();
        return false;
      }
      {
        const part = t === 'aim' && !this.onWall ? 'aimAt' : 'body';
        // Aim: the press itself is a target, so a plain click aims there (a drag moves it on)
        this.markerDrag = { id: ids[0], part, start: canvas.pointerToRoom(event), dx: 0, dy: 0, target: part === 'aimAt' ? this.snappedPointer(event) : null, group: [...ids] };
      }
    }
    this.#toolGesture = true;
    return true;
  }
  /**
   * Whether the edit strip has tools for this context: not on reflectance or
   * the view, not on a wall outside Zones, and on the ceiling only with an item
   * selected or tiles to move.
   */
  get editStripShown(): boolean {
    if (this.context === 'reflectance' || this.context === 'view') return false;
    return !(this.onWall && !this.onZones);
  }
  /** A local edit of the current polygon that is invalid, so not applied. */
  dirty = $state(false);

  // --- Surface (what the 2D view shows: the plan view, 'floor', or a wall). The
  // plan view is top-down and shows the floor's and the ceiling's items together;
  // only the ceiling designer's own plan (the 'ceiling' context) is on 'ceiling'.
  private _surface = $state<Surface>('floor');
  /** A wall whose index the outline no longer has reads as the plan view, as does the ceiling outside the ceiling designer. */
  get surface(): Surface {
    if (this._surface === 'ceiling') return this.context === 'ceiling' ? 'ceiling' : 'floor';
    const w = wallIndex(this._surface);
    return w !== null && w >= this.scene().vertices.length ? 'floor' : this._surface;
  }
  set surface(s: Surface) { this._surface = planSurface(s); }
  /** The 2D view's choices: the plan view, then the walls. */
  get surfaces(): Surface[] { return viewSurfaces(this.scene().vertices); }
  get wallSeg(): ReturnType<typeof wallSegment> {
    const w = wallIndex(this.surface);
    return w === null ? null : wallSegment(this.scene().vertices, w);
  }
  /** A wall is showing: its elevation, with nothing of the floor plan to edit. */
  get onWall(): boolean { return this.wallSeg !== null; }
  /**
   * The wall view on its canvas, seen from inside (`wallToCanvas`): the wall face, the lamps
   * and structures in front of it (farthest first, faded by distance), and
   * the walls meeting it at each end. Null off a wall.
   */
  readonly wallView = $derived.by(() => {
    const seg = this.wallSeg;
    const w = wallIndex(this.surface);
    if (!seg || w === null) return null;
    const { vertices, roomZ } = this.scene();
    const lamps = this.scene().lamps.filter((l) => !this.isHidden('lamps', l.id));
    const depth = wallDepth(vertices, seg);
    const lampById = new Map(lamps.map((l) => [l.id, l]));
    const projected = projectLamps(lamps, seg, depth);
    const mdrag = this.markerDrag?.part === 'body' ? this.markerDrag : null;
    const sdrag = this.wallShapeDrag;
    const obstacleByKey = new Map(this.obstacles.map((o) => [o.key, o]));
    const structures = projectStructures(this.obstacles.filter((o) => !this.isHidden('objects', o.id)).map((o) => ({ id: o.key, vertices: o.vertices, z: o.z, height: o.height })), seg, roomZ, depth);
    return {
      outline: wallOutline(seg, roomZ),
      lamps: projected.map((p): LampInstance => {
        const [x, y] = wallToCanvas(p.along, p.up, seg);
        const d = mdrag && mdrag.group.includes(p.id) ? mdrag : null;
        return { ...lampById.get(p.id)!, x: x + (d?.dx ?? 0), y: y + (d?.dy ?? 0) };
      }),
      lampOpacity: Object.fromEntries(projected.map((p) => [p.id, p.opacity])) as Record<string, number>,
      shapes: structures.map((st): PlanShape => {
        const o = obstacleByKey.get(st.id)!;
        const d = sdrag && sdrag.id === st.id ? sdrag : null;
        const vertices = st.rect.map(([a, u]) => wallToCanvas(a, u, seg)).map(([x, y]): Vertex => [x + (d?.dx ?? 0), y + (d?.dy ?? 0)]);
        return { id: st.id, vertices, name: o.name, opacity: st.opacity, selected: (this.onObstacles || this.context === 'view') && o.id === this.selectedId, disabled: !o.enabled, inert: st.opacity < WALL_DRAGGABLE_OPACITY };
      }),
      labels: neighbourLabels(vertices, w),
      planes: this.userZones
        .filter((z) => zoneWallIndex(z) === w)
        .map((z) => ({ id: z.id, name: z.name || z.id, vertices: this.wallCanvasOutline(z, seg), enabled: z.enabled !== false })),
    };
  });
  /** A wall plane's outline on its wall's canvas (seen from inside). */
  private wallCanvasOutline(z: CalcZone, seg: WallSegment): Vertex[] {
    return wallPlaneOutline(z, seg, this.scene().roomZ).map(([a, u]) => wallToCanvas(a, u, seg));
  }
  /** Corners drawn on a wall's canvas as a stored outline: (along, up), CCW. */
  private toWallOutline(draft: Vertex[], seg: WallSegment): [number, number][] {
    return normalizeCCW(draft.map(([x, y]) => {
      const { along, up } = canvasToWall(x, y, seg);
      return [r6(along), r6(up)] as Vertex;
    })).map(([a, u]) => [a, u] as [number, number]);
  }
  /** The zone shows on the view showing: the plan view has volumes, points and the floor's and the ceiling's planes; a wall its own planes. */
  private zoneOnSurface(z: CalcZone): boolean {
    if (z.type !== 'plane') return this.surface === 'floor';
    const on = zoneSurface(z, this.scene().roomZ);
    return this.surface === 'ceiling' ? on === 'ceiling' : planSurface(on) === this.surface;
  }
  /** The polygon the canvas edits for a zone: a wall plane's outline on its wall, else its footprint. */
  private zoneOutline(z: CalcZone): Vertex[] {
    const w = zoneWallIndex(z);
    const seg = w === null ? null : wallSegment(this.scene().vertices, w);
    if (seg) return this.wallCanvasOutline(z, seg);
    return z.type !== 'point' && zoneHasFootprint(z) ? clone(zoneFootprint(z)) : [];
  }
  /** The draft a context starts with: the outline's corners when editing it on the floor, else none. */
  private contextDraft(context: PlanContext = this.context): Vertex[] {
    return clone(context === 'outline' && !this.onWall ? this.scene().vertices : []);
  }
  /** Show another surface, dropping the draft and selection (a zone pick keeps them: it sets `surface` itself). */
  setSurface = (to: Surface) => {
    const next = this.context === 'ceiling' ? to : planSurface(to);
    if (next === this.surface) return;
    const refit = wallIndex(next) !== null || this.onWall;
    if (this.drawing) this.canvas?.cancelDraw();
    if (this.tool === 'custom') this.tool = 'edit';
    this.planSelected = false;
    this.selectedId = null;
    this.selectedLampIds = [];
    // A selected point stays selected: Place and Aim can pick on any surface
    if (!(this.onZones && this.selectedZone?.type === 'point')) this.selectedZoneId = null;
    this.clearCeilingState();
    this.endTool();
    this.shapeMode = 'select';
    this.marquee = null;
    this.selectedIndex = -1;
    this._surface = next;
    this.draft = this.contextDraft();
    if (refit) this.fitRequest++;
  };
  stepSurface = (delta: 1 | -1) => this.setSurface(stepSurfaceFrom(this.surface, this.scene().vertices, delta));

  // --- Context (what the plan edits)
  context = $state<PlanContext>('outline');
  readonly onOutline = $derived(this.context === 'outline');
  readonly onObstacles = $derived(this.context === 'obstacles');
  readonly onLamps = $derived(this.context === 'lamps');
  readonly onZones = $derived(this.context === 'zones');
  readonly onReflectance = $derived(this.context === 'reflectance');
  readonly onCeiling = $derived(this.context === 'ceiling');

  // --- Obstacles, straight from the scene
  readonly obstacles = $derived.by(() => draftsFromObjects(this.scene().objects));
  /** An item hidden with its eye: left out of the plan, as 3D leaves it out. */
  isHidden = (kind: 'lamps' | 'zones' | 'objects', id: string | null): boolean => id !== null && !!this.scene().hidden?.[kind]?.has(id);
  selectedId = $state<string | null>(null);
  readonly selected = $derived(this.selectedId ? this.obstacles.find((o) => o.id === this.selectedId) ?? null : null);
  /** Reflectance: the surface the pointer is over in the list ('walls' or an obstacle id). */
  hoveredSurface = $state<'walls' | string | null>(null);
  readonly shapes = $derived<PlanShape[]>(
    this.obstacles
      .filter((o) => !this.isHidden('objects', o.id) && !(this.onObstacles && o.id === this.selectedId && !this.drawing))
      .map((o) => {
        const lit = this.onReflectance && this.hoveredSurface === o.id;
        return { id: o.key, vertices: o.vertices, name: o.name, selected: (this.onObstacles && o.id === this.selectedId) || lit, dimmed: !this.onObstacles && !lit, disabled: !o.enabled };
      })
  );

  // Calc zones: flat planes and volumes are footprints drawn like obstacles
  readonly userZones = $derived.by(() => this.scene().zones.filter((z) => !z.isStandard));
  selectedZoneId = $state<string | null>(null);
  readonly selectedZone = $derived(this.selectedZoneId ? this.userZones.find((z) => z.id === this.selectedZoneId) ?? null : null);
  /** The selected calc point (Zones): it moves and aims as a lamp does. */
  readonly selectedPoint = $derived(this.onZones && this.selectedZone?.type === 'point' ? this.selectedZone : null);
  readonly selectedFootprint = $derived(this.selectedZone && this.selectedZone.type !== 'point' && zoneHasFootprint(this.selectedZone) && this.zoneOnSurface(this.selectedZone) ? this.selectedZone : null);
  /** The selected plane on the wall showing: its outline is the canvas's polygon there. */
  readonly selectedWallPlane = $derived(this.onWall && this.selectedZone && zoneWallIndex(this.selectedZone) === wallIndex(this.surface) ? this.selectedZone : null);
  /** The selected plane's or volume's outline is the canvas's polygon (on the floor, the ceiling or its wall): Edit corners has corners to edit. */
  get zoneCornersEditable(): boolean {
    return this.onZones && !!(this.selectedFootprint || this.selectedWallPlane);
  }
  drawKind = $state<'plane' | 'volume' | null>(null);
  /** A Draw that replaces the selected zone's outline, rather than adding a zone (its old outline is hidden meanwhile). */
  redrawZoneId = $state<string | null>(null);
  readonly footprintZones = $derived(this.userZones.filter((z) => z.type !== 'point' && zoneHasFootprint(z)));
  /** Footprints on the floor or ceiling showing: floor planes and volumes on the floor, ceiling planes on the ceiling. */
  readonly surfaceZones = $derived(this.footprintZones.filter((z) => this.zoneOnSurface(z)));
  /** Wall planes seen on the floor view: a line along their wall, at their distance from it. */
  readonly wallPlaneLines = $derived.by(() => {
    const { vertices, roomZ } = this.scene();
    return this.userZones.flatMap((z) => {
      const w = zoneWallIndex(z);
      const seg = w === null ? null : wallSegment(vertices, w);
      if (!seg) return [];
      const along = wallPlaneOutline(z, seg, roomZ).map((p) => p[0]);
      const off = z.normal_offset ?? 0;
      const a = fromWall(Math.min(...along), 0, off, seg), b = fromWall(Math.max(...along), 0, off, seg);
      return [{ id: z.id, name: z.name || z.id, x1: a.x, y1: a.y, x2: b.x, y2: b.y, enabled: z.enabled !== false }];
    });
  });

  // --- Ceiling: the tile grid and the items on it. A detector, vent or sensor
  // drags to move (to the middle of a tile while the tiles show; Alt: free); a
  // keep-out area, once selected, is the canvas's polygon like a structure's
  // footprint. Move grid drags the grid's offset.
  readonly ceiling = $derived.by(() => this.scene().ceiling);
  selectedCeilingId = $state<string | null>(null);
  readonly selectedCeilingItem = $derived.by<CeilingItem | null>(() => (this.selectedCeilingId ? this.ceiling.items.find((i) => i.id === this.selectedCeilingId) ?? null : null));
  readonly selectedKeepOut = $derived.by<CeilingKeepOut | null>(() => (this.selectedCeilingItem?.kind === 'keep' ? this.selectedCeilingItem : null));
  /** Whether an item shows on the plan (its eye, the items' eye and the ceiling's eye). */
  ceilingItemShown = (it: CeilingItem): boolean => this.ceiling.ceilingShown && this.ceiling.itemsShown && !it.hidden;
  /** The selected keep-out area while it shows: the canvas edits it (no handles for a hidden one). */
  readonly editableKeepOut = $derived.by<CeilingKeepOut | null>(() => (this.selectedKeepOut && this.ceilingItemShown(this.selectedKeepOut) ? this.selectedKeepOut : null));
  gridDrag = $state<{ start: Vertex; from: [number, number]; offset: [number, number] } | null>(null);
  ceilingDrag = $state<{ id: string; start: Vertex; from: Vertex; at: Vertex } | null>(null);
  /** Tiles that snap items and can be moved: a size is chosen and they are shown. */
  readonly tilesActive = $derived(this.ceiling.tileSize !== 'none' && this.ceiling.tilesShown);
  readonly ceilingGrid = $derived.by(() => tileGrid({ ...this.ceiling, offset: this.gridDrag?.offset ?? this.ceiling.offset }, this.scene().vertices, this.scene().units));
  /** The tile grid's lines, cut to the room outline. */
  readonly tileSegments = $derived.by(() => {
    const vs = this.scene().vertices;
    if (!this.tilesActive || vs.length < 3) return [];
    return clipTileLines(tileLines(this.ceilingGrid, polygonBoundingBox(vs)), vs);
  });

  /** The stored polygon the canvas edits in this context. */
  readonly source = $derived.by(() =>
    this.onWall ? (this.onZones && this.selectedWallPlane && this.wallSeg ? this.wallCanvasOutline(this.selectedWallPlane, this.wallSeg) : [])
      : this.onOutline ? this.scene().vertices
      : this.onObstacles ? (this.selected?.vertices ?? [])
      : this.onZones && this.selectedFootprint ? zoneFootprint(this.selectedFootprint)
      : this.onCeiling && this.editableKeepOut ? this.editableKeepOut.vertices
      : []
  );

  /** The stored polygon's own frame (degrees): a structure's or keep-out area's yaw; zones have none. */
  readonly sourceYaw = $derived.by(() =>
    this.onWall ? 0
      : this.onObstacles ? (this.selected?.sourceYaw ?? 0)
      : this.onCeiling && this.editableKeepOut ? (this.editableKeepOut.yaw ?? 0)
      : 0
  );

  /** The last draft seen at rest (not reactive): what an edit in flight started from. */
  private restDraft: Vertex[] = [];

  /**
   * The selected zone while an edit of it is on screen (a drag, resize, turn or
   * corner edit not yet applied), so its results follow: `transform` maps the
   * stored outline onto the one on screen when one map does (move, resize,
   * turn); otherwise `zone` is the zone as the screen outline would make it
   * (its markers show there, its results hide). Null at rest.
   */
  readonly liveZone = $derived.by((): { id: string; transform: Affine | null; zone: CalcZone | null } | null => {
    if (!this.onZones || this.drawing) return null;
    const z = this.onWall ? this.selectedWallPlane : this.selectedFootprint;
    const src = this.source;
    if (!z || src.length < 3 || this.draft.length < 3) return null;
    if (samePolygon(this.draft, src)) {
      // The draft at rest, corner for corner as the edit will move it (the stored
      // outline may list the same corners from another start)
      this.restDraft = this.draft;
      return null;
    }
    const transform = fitAffine(samePolygon(this.restDraft, src) ? this.restDraft : src, this.draft);
    if (transform) return { id: z.id, transform, zone: null };
    if (validatePolygon(this.draft) !== null) return { id: z.id, transform: null, zone: null };
    const seg = this.wallSeg;
    const zone: CalcZone = this.onWall
      ? (seg ? { ...z, wall_vertices: this.toWallOutline(this.draft, seg), fit_room: false } : z)
      : { ...z, ...zoneFootprintGeometry(z.type as 'plane' | 'volume', normalizeCCW(this.draft)), fit_room: false };
    return { id: z.id, transform: null, zone };
  });

  // --- Shapes (structures, zone outlines, keep-out areas, and the room outline
  // on Floorplan), PowerPoint style: a selected shape shows a box to move,
  // resize and rotate it ('select'); a double-click, Edit vertices in the strip
  // or its editor, edits its corners ('corners'). Esc, Done, or the editor's
  // toggle goes back. The room outline is always "selected" on Floorplan.
  shapeMode = $state<ShapeMode>('select');
  /** The draft's own frame (degrees): the box turns with it, and a rotate changes it. */
  draftYaw = $state(0);
  /** What the drawing in progress makes. */
  drawShape = $state<DrawShape>('polygon');
  /** On Floorplan, on the plan view, with an outline: the room outline is the canvas's shape. */
  get outlineEditable(): boolean {
    return this.onOutline && !this.onWall && this.hasOutline;
  }
  /** A selected shape whose outline is the canvas's polygon (on this surface, shown). */
  get shapeSelected(): boolean {
    return this.outlineEditable || this.structureCornersEditable || this.zoneCornersEditable || (this.onCeiling && !!this.editableKeepOut);
  }
  /** The canvas shows the selected shape's transform box. */
  get transformable(): boolean {
    return this.shapeSelected && this.shapeMode === 'select' && !this.drawing;
  }
  /** Edit the selected shape's corners. */
  editCorners = () => {
    if (!this.shapeSelected || this.drawing) return;
    this.endTool();
    this.shapeMode = 'corners';
  };
  /** Back to select mode (an invalid edit on screen is dropped), the shape still selected. */
  endCorners = () => {
    if (this.shapeMode !== 'corners') return;
    if (this.dirty) this.revertDraft();
    this.shapeMode = 'select';
    this.selectedIndex = -1;
  };
  /** The editor's Edit corners for an item: select it if needed, then toggle its corner editing. */
  private toggleCornersOf(isSelected: boolean, select: () => void) {
    this.withCanvas(() => {
      if (this.drawing) return;
      if (isSelected && this.shapeMode === 'corners') {
        this.endCorners();
        return;
      }
      if (!isSelected) select();
      this.editCorners();
    });
  }
  /** Rotate 90°: the selected shape turns a quarter (counter-clockwise) about its box's centre. */
  rotateSelected90 = () => {
    if (!this.shapeSelected || this.drawing || this.draft.length < 3) return;
    const r = rotateShapeBy(this.draft, this.draftYaw, 90);
    this.draft = r.vertices;
    this.draftYaw = r.yaw;
    this.commitDraft();
  };

  // Leaving a context (or closing) with an invalid outline asks first
  pendingLeave = $state<(() => void) | null>(null);

  // --- Lamps and calc points. Each is a ring (drag to move it; the aim point
  // stays, so it re-aims) with a dot at its aim point (drag to aim). Each finished
  // drag is one update. Lamps live in the Lamps context, points in Zones.
  // Lamps: one or several selected (Shift-click, or drag a box on empty space);
  // a calc point: the selected one. Move drags the selection; Aim points it at
  // where the drag ends.
  selectedLampIds = $state<string[]>([]);
  /** The selection minus ids that no longer exist (an undone add leaves them behind). */
  readonly liveLampIds = $derived.by(() => {
    const lamps = this.scene().lamps;
    return this.selectedLampIds.filter((id) => lamps.some((l) => l.id === id));
  });
  readonly selectedLampId = $derived(this.selectedLampIds.length === 1 ? this.selectedLampIds[0] : null);
  readonly selectedLamp = $derived.by(() => this.selectedLampId ? this.scene().lamps.find((l) => l.id === this.selectedLampId) ?? null : null);
  // Placing a new lamp or point by clicking the plan
  placing = $state(false);
  placeCursor = $state<Vertex | null>(null);
  /** A selected point's Place or Aim pick, or a lamp's Position or Aim pick, running on this canvas: the next click sets that position. */
  pointPick = $state<PlanPickType | null>(null);
  /** The lamp a lamp pick is for (the lamp editor names it; else the selected lamp). */
  private pickLampId: string | null = null;
  markerDrag = $state<{ id: string; part: 'body' | 'aim' | 'aimAt'; start: Vertex; dx: number; dy: number; target: Vertex | null; group: string[] } | null>(null);
  marquee = $state<{ a: Vertex; b: Vertex; add: boolean } | null>(null);

  // --- Add lamp: a new lamp, selected, whose editor then asks for its fixture
  addingLamp = $state(false);

  readonly markers = $derived.by<Marker[]>(() => {
    const seg = this.wallSeg;
    if (seg && this.onLamps) {
      // In a wall view the markers are the lamps in front of it, on its canvas (no aim point)
      const lamps = this.scene().lamps.filter((l) => !this.isHidden('lamps', l.id));
      const front = new Set(projectLamps(lamps, seg).map((p) => p.id));
      return lamps.filter((l) => front.has(l.id)).map((l) => {
        const w = toWall(l.x, l.y, l.z, seg);
        const [x, y] = wallToCanvas(w.along, w.up, seg);
        return { id: l.id, name: l.name || l.id, x, y, ax: x, ay: y, enabled: l.enabled !== false, label: l.show_label_2d !== false };
      });
    }
    if (seg && this.onZones) {
      // In a wall view, as lamps: the calc points in front of it, on its canvas (no aim point)
      const points = this.userZones.filter((z) => z.type === 'point' && !this.isHidden('zones', z.id));
      const front = new Set(projectLamps(points.map((z) => ({ id: z.id, ...pointPlacement(z) })), seg).map((p) => p.id));
      return points.filter((z) => front.has(z.id)).map((z) => {
        const at = pointPlacement(z);
        const w = toWall(at.x, at.y, at.z, seg);
        const [x, y] = wallToCanvas(w.along, w.up, seg);
        return { id: z.id, name: z.name || z.id, x, y, ax: x, ay: y, enabled: z.enabled !== false, label: z.show_label_2d !== false };
      });
    }
    return this.floorMarkers();
  });
  private floorMarkers(): Marker[] {
    return this.onLamps
      ? this.scene().lamps.filter((l) => !this.isHidden('lamps', l.id)).map((l) => ({ id: l.id, name: l.name || l.id, x: l.x, y: l.y, ax: l.aimx, ay: l.aimy, enabled: l.enabled !== false, label: l.show_label_2d !== false }))
      : this.onZones
        ? this.userZones.filter((z) => z.type === 'point' && !this.isHidden('zones', z.id)).map((z) => {
            const p = pointPlacement(z);
            return { id: z.id, name: z.name || z.id, x: p.x, y: p.y, ax: p.aimx, ay: p.aimy, enabled: z.enabled !== false, label: z.show_label_2d !== false };
          })
        : [];
  }
  readonly selectedMarkerId = $derived(this.onZones ? this.selectedZoneId : null);

  // --- Reference image. The placement is in meters; `k` converts to display
  // units at render. A drag or an opacity slide previews locally and is applied
  // when it ends.
  dragPlacement = $state<FloorPlanPlacement | null>(null);
  readonly placement = $derived.by<FloorPlanPlacement | null>(() => this.dragPlacement ?? this.scene().floorplan ?? null);
  imageFileName = $state<string | null>(null);
  imageError = $state<string | null>(null);
  decoding = $state(false);
  pdfFile: File | null = null;
  pdfPageCount = $state(0);
  pdfPage = $state(1);
  readonly k = $derived.by(() => unitsPerMeter(this.scene().units));
  readonly imageMissing = $derived.by(() => this.placement !== null && this.scene().image === null);
  readonly hasImage = $derived.by(() => this.placement !== null && this.scene().image !== null);
  readonly planImage = $derived.by(() => {
    const image = this.scene().image;
    const placement = this.placement;
    if (!placement || !image) return null;
    const r = imageRect(placement, this.k);
    // SVG y is flipped, so a clockwise turn seen from above is SVG's own rotate() about the centre
    const rotation = placement.rotation ?? 0;
    const transform = rotation ? `rotate(${rotation} ${r.x + r.width / 2} ${-(r.y + r.height / 2)})` : undefined;
    return { ...r, href: image.src, opacity: placement.opacity, rotation, transform };
  });
  /** The image's corners, so Fit shows the plan as well as the outline. */
  readonly imageFitPoints = $derived.by((): Vertex[] => (this.placement ? imageCorners(this.placement, this.k) : []));

  readonly unit = $derived.by(() => unitAbbrev(this.scene().units));
  // Snap step: 10 cm in metric units, 3 inches in imperial ones. Alt disables snapping.
  readonly snapStep = $derived.by(() => unitSnap(this.scene().units));

  readonly validationMessage = $derived(this.drawing ? null : validatePolygon(this.draft));
  readonly area = $derived(this.draft.length >= 3 ? polygonArea(this.draft) : 0);
  readonly edgeLengths = $derived(this.draft.length >= 2 ? polygonEdgeLengths(this.draft) : []);
  readonly midpoints = $derived(this.draft.length >= 2 ? edgeMidpoints(this.draft) : []);


  // --- The plan: click to select it (highlight + position readout); a selected
  // plan drags anywhere on the image, snapping its offset to the grid unless Alt.
  // Clicking elsewhere or Escape deselects.
  imageDrag = $state<{ startPointer: Vertex; startPlacement: FloorPlanPlacement } | null>(null);
  planSelected = $state(false);
  readonly planInteractive = $derived(this.hasImage && !this.drawing && this.tool !== 'custom' && this.onOutline);

  readonly hasOutline = $derived.by(() => this.scene().vertices.length >= 3);

  /**
   * Called with an item's id after it is selected on the 2D plan, or added or
   * copied there, so the host can scroll its editor row into view. Selections
   * made from the editor rows themselves do not call it.
   */
  onItemSelected: ((id: string) => void) | undefined;
  /** Paste switches the editor to the pasted item's stage; the host shows it. */
  onNeedContext: ((context: PlanContext) => void) | undefined;
  /** Before a paste: true when the host takes it instead (a ceiling item goes to the ceiling designer's own plan). */
  pasteElsewhere: ((content: ClipboardContent) => boolean) | undefined;
  /** This plan lives in a window (the ceiling designer): its keys count while that window is in front. */
  inDialog = false;

  constructor(opts: { actions: PlanActions; scene: () => PlanScene; history?: PlanHistory; onItemSelected?: (id: string) => void; onNeedContext?: (context: PlanContext) => void }) {
    this.actions = opts.actions;
    this.scene = opts.scene;
    this.history = opts.history;
    this.onItemSelected = opts.onItemSelected;
    this.onNeedContext = opts.onNeedContext;
    this.draft = clone(opts.scene().vertices);
  }

  // --- Draft

  /**
   * Follow the stored polygon (an undo, a units switch, a backend nudge), except
   * mid-gesture or while a local invalid edit is on screen. Called from an
   * effect that tracks `source`.
   */
  followSource = (src: Vertex[], yaw: number = this.sourceYaw) => {
    if (this.drawing || this.dirty || this.canvas?.isDragging()) return;
    if (!samePolygon(this.draft, src)) this.draft = clone(src);
    if (this.draftYaw !== yaw) this.draftYaw = yaw;
  };

  /**
   * Apply the draft as the outline or the selected obstacle's footprint, if
   * valid and changed. `typed`: a corner typed in the vertex table, which (like
   * a corner drag) stays on screen when invalid instead of snapping back.
   */
  commitDraft = (typed = false) => {
    if (this.drawing) return;
    // A turned zone keeps to the room (its wall): what a turn carries outside is cut off.
    // (A whole-room plane turned 90° in a room longer than wide no longer fits in it.)
    if (this.zoneCornersEditable && this.shapeMode === 'select' && normalizeYaw(this.draftYaw) !== 0) {
      const clipped = this.clipToSurface(this.draft);
      if (clipped) this.draft = clipped;
    }
    // The room lives at x, y >= 0: a move or turn that carries the outline below the axes moves it back up
    if (this.outlineEditable && this.shapeMode === 'select' && !typed) this.draft = intoFirstQuadrant(this.draft);
    if (this.onWall) {
      // On a wall only the selected wall plane's outline is editable
      const z = this.onZones ? this.selectedWallPlane : null;
      const seg = this.wallSeg;
      if (!z || !seg) return;
      if (validatePolygon(this.draft) !== null) {
        this.rejectDraft(typed);
        return;
      }
      this.dirty = false;
      const next = this.toWallOutline(this.draft, seg);
      // A zone has no yaw of its own: a turned outline is just its new corners
      this.draftYaw = 0;
      if (!samePolygon(next, wallPlaneOutline(z, seg, this.scene().roomZ))) this.actions.updateZone(z.id, { wall_vertices: next, fit_room: false });
      return;
    }
    if (!(this.onOutline || this.onObstacles || this.onZones || this.onCeiling)) return;
    if (this.onObstacles && !this.selected) return;
    if (this.onZones && !this.selectedFootprint) return;
    if (this.onCeiling && !this.editableKeepOut) return;
    if (validatePolygon(this.draft) !== null) {
      this.rejectDraft(typed);
      return;
    }
    this.dirty = false;
    const next = normalizeCCW(this.draft);
    const yaw = normalizeYaw(this.draftYaw);
    if (this.onOutline) {
      // The room has no yaw of its own: a turned outline is just its new corners (its height stays)
      this.draftYaw = 0;
      if (!samePolygon(next, this.scene().vertices)) this.actions.setOutline(next);
    } else if (this.onCeiling) {
      const k = this.editableKeepOut!;
      // A keep-out area stays in the room: an edit that leaves it snaps back
      // (one a room change left outside takes any edit, to come back in)
      if (!keepOutEditAllowed(k.vertices, next, this.scene().vertices)) {
        this.revertDraft();
        return;
      }
      if (!samePolygon(next, k.vertices) || yaw !== normalizeYaw(k.yaw ?? 0)) this.actions.updateCeilingItem(k.id, { vertices: next, yaw });
    } else if (this.onZones) {
      const z = this.selectedFootprint!;
      this.draftYaw = 0;
      // Reshaping a whole-room zone makes it a drawn one
      if (!samePolygon(next, zoneFootprint(z))) this.actions.updateZone(z.id, { ...zoneFootprintGeometry(z.type as 'plane' | 'volume', next), fit_room: false });
    } else if (this.selected && (!samePolygon(next, this.selected.vertices) || yaw !== normalizeYaw(this.selected.sourceYaw ?? 0))) {
      // Its bottom and top stay; the footprint keeps the structure's own frame (yaw)
      const obj = this.scene().objects.find((o) => o.id === this.selected!.id);
      this.actions.updateObstacle(this.selected.id!, obj ? footprintUpdate(obj, next, yaw) : footprintGeometry(next));
    }
  };

  /**
   * An invalid polygon on screen: while its corners are edited (or the outline)
   * it stays, drawn red, to be fixed; a move, resize or turn of the box snaps back.
   */
  private rejectDraft(typed: boolean) {
    if (this.shapeSelected && this.shapeMode === 'select' && !typed) this.revertDraft();
    else this.dirty = true;
  }

  /** The draft cut to the surface showing: the room's bounding box, or the wall's face. Null when it is already inside. */
  private clipToSurface(draft: Vertex[]): Vertex[] | null {
    const seg = this.wallSeg;
    let box: [number, number, number, number];
    if (seg) box = [0, seg.length, 0, this.scene().roomZ];
    else {
      const bb = polygonBoundingBox(this.scene().vertices);
      box = [bb.xMin, bb.xMax, bb.yMin, bb.yMax];
    }
    const out = draft.some(([x, y]) => x < box[0] - 1e-9 || x > box[1] + 1e-9 || y < box[2] - 1e-9 || y > box[3] + 1e-9);
    return out ? clipToRect(draft, box) : null;
  }

  /** Drop a local invalid edit and show the stored polygon again. */
  revertDraft = () => {
    this.dirty = false;
    this.draft = clone(this.source);
    this.draftYaw = this.sourceYaw;
  };

  // --- Context

  /** Leave the current context (or the editor): at once, unless an invalid edit is on screen. */
  requestLeave = (proceed: () => void) => {
    if (this.drawing) this.canvas?.cancelDraw();
    if (this.dirty) {
      this.pendingLeave = proceed;
      return;
    }
    proceed();
  };

  /** Answer the "outline not saved" question: drop the edit and go, or stay to fix it. */
  resolveLeave = (choice: 'keep-saved' | 'stay') => {
    const proceed = this.pendingLeave;
    this.pendingLeave = null;
    if (choice !== 'keep-saved' || !proceed) return;
    this.revertDraft();
    proceed();
  };

  // --- Picking in the views with nothing being edited (the summary: the 'view' context).
  // The selection lives in the same fields the editor uses, so both views draw it;
  // leaving the context clears it, as any selection.

  /** The item selected from a view in the summary. */
  get viewSelection(): ViewHit | null {
    if (this.context !== 'view') return null;
    if (this.selectedLampIds.length) return { type: 'lamp', id: this.selectedLampIds[0] };
    if (this.selectedId) return { type: 'object', id: this.selectedId };
    if (this.selectedZoneId) return { type: 'zone', id: this.selectedZoneId };
    return null;
  }
  private setViewSelection(hit: ViewHit | null) {
    this.selectedLampIds = hit?.type === 'lamp' ? [hit.id] : [];
    this.selectedId = hit?.type === 'object' ? hit.id : null;
    this.selectedZoneId = hit?.type === 'zone' ? hit.id : null;
  }
  /** The pointer's target in a view: what the next click selects, and its place among what lies there. */
  viewHover = $state<{ hit: ViewHit; index: number; count: number } | null>(null);
  /** A click in a view on `hits` (everything under the pointer): select the next of them, or let go. */
  viewPick = (hits: ViewHit[]) => {
    if (this.context !== 'view') return;
    const next = nextHit(orderHits(hits, this.scene().zones), this.viewSelection);
    this.setViewSelection(next);
    this.setViewHover(hits);
  };
  /** The pointer is over `hits` in a view (none: it left): light what a click would select. */
  setViewHover = (hits: ViewHit[]) => {
    const kind = { lamp: 'lamps', zone: 'zones', object: 'objects' } as const;
    const was = this.viewHover;
    if (was && this.hoveredItem?.kind === kind[was.hit.type] && this.hoveredItem.id === was.hit.id) this.hoveredItem = null;
    this.viewHover = null;
    if (this.context !== 'view' || hits.length === 0) return;
    const ordered = orderHits(hits, this.scene().zones);
    const next = nextHit(ordered, this.viewSelection);
    if (!next) return;
    this.viewHover = { hit: next, index: ordered.findIndex((h) => h.type === next.type && h.id === next.id), count: ordered.length };
    this.hoveredItem = { kind: kind[next.type], id: next.id };
  };
  /**
   * Everything at a point of the 2D view (canvas units), within `tol` of a lamp or a calc point: for a
   * click or the pointer there. On the floor or ceiling view the footprints holding the point; on a wall
   * view the lamps, structures and wall planes as they are drawn on it.
   */
  viewHitsAt = (x: number, y: number, tol: number): ViewHit[] => {
    if (this.context !== 'view') return [];
    const scene = this.scene();
    const near = (px: number | undefined, py: number | undefined) => px !== undefined && py !== undefined && Math.hypot(px - x, py - y) <= tol;
    const hits: ViewHit[] = [];
    const wall = this.wallView;
    if (wall) {
      for (const l of wall.lamps) if (near(l.x, l.y)) hits.push({ type: 'lamp', id: l.id });
      for (const sh of wall.shapes) {
        const o = this.obstacles.find((d) => d.key === sh.id);
        if (o?.id && sh.vertices.length >= 3 && pointInPolygon(sh.vertices, x, y)) hits.push({ type: 'object', id: o.id });
      }
      for (const p of wall.planes) if (!this.isHidden('zones', p.id) && p.vertices.length >= 3 && pointInPolygon(p.vertices, x, y)) hits.push({ type: 'zone', id: p.id });
      return hits;
    }
    const onFloor = this.surface === 'floor';
    for (const l of scene.lamps) if (!this.isHidden('lamps', l.id) && near(l.x, l.y)) hits.push({ type: 'lamp', id: l.id });
    // Structures stand on the floor: the ceiling view leaves them out
    if (onFloor) for (const o of this.obstacles) if (o.id && !this.isHidden('objects', o.id) && o.vertices.length >= 3 && pointInPolygon(o.vertices, x, y)) hits.push({ type: 'object', id: o.id });
    for (const z of scene.zones) {
      if (this.isHidden('zones', z.id)) continue;
      if (z.type === 'point') {
        if (near(z.x, z.y)) hits.push({ type: 'zone', id: z.id });
      } else if (zoneHasFootprint(z) && this.zoneOnSurface(z)) {
        const fp = z.isStandard && !z.vertices ? scene.vertices : zoneFootprint(z);
        if (fp.length >= 3 && pointInPolygon(fp, x, y)) hits.push({ type: 'zone', id: z.id });
      }
    }
    return hits;
  };

  /** Switch what the plan edits, clearing every per-context selection and tool. */
  setContext = (next: PlanContext) => {
    if (next === this.context) return;
    if (this.drawing) this.canvas?.cancelDraw();
    if (this.tool === 'custom') this.tool = 'edit';
    this.planSelected = false;
    this.hoveredSurface = null;
    this.hoveredItem = null;
    this.viewHover = null;
    this.selectedId = null;
    this.selectedLampIds = [];
    this.selectedZoneId = null;
    this.clearCeilingState();
    this.endTool();
    this.shapeMode = 'select';
    this.markerDrag = null;
    this.wallShapeDrag = null;
    this.marquee = null;
    this.drawKind = null;
    this.placing = false;
    this.placeCursor = null;
    this.selectedIndex = -1;
    if (next === 'ceiling') this._surface = 'ceiling';
    else if (this.context === 'ceiling' && this._surface === 'ceiling') this._surface = 'floor';
    this.context = next;
    this.draft = this.contextDraft(next);
  };

  /**
   * Another project replaced the scene (opened, or New): drop any gesture,
   * invalid edit, prompt and selection, show the new polygon, and ask the
   * canvas to fit the new room.
   */
  resetForNewScene = () => {
    if (this.drawing) this.canvas?.cancelDraw();
    if (this.tool === 'custom') this.tool = 'edit';
    this.pendingLeave = null;
    this.dirty = false;
    this.planSelected = false;
    this.hoveredSurface = null;
    this.hoveredItem = null;
    this.viewHover = null;
    this.selectedId = null;
    this.selectedLampIds = [];
    this.selectedZoneId = null;
    this.clearCeilingState();
    this.endTool();
    this.shapeMode = 'select';
    this.markerDrag = null;
    this.wallShapeDrag = null;
    this.marquee = null;
    this.drawKind = null;
    this.placing = false;
    this.placeCursor = null;
    this.selectedIndex = -1;
    this.draft = this.contextDraft();
    this.fitRequest++;
  };

  // --- Hover: the item whose row the pointer is over, highlighted in 3D

  hoveredItem = $state<{ kind: 'lamps' | 'zones' | 'objects'; id: string } | null>(null);
  hoverItem = (kind: 'lamps' | 'zones' | 'objects', id: string, on: boolean) => {
    if (on) this.hoveredItem = { kind, id };
    else if (this.hoveredItem?.kind === kind && this.hoveredItem.id === id) this.hoveredItem = null;
  };

  /** Bumped when the canvas should fit the room again (the pane fits on each change). */
  fitRequest = $state(0);
  /** Fit the room in the canvas again (after a typed room size, whatever the user's zoom). */
  requestFit = () => {
    this.fitRequest++;
  };

  // --- Obstacles

  selectObstacle = (id: string | null) => {
    if (this.drawing) return;
    if (this.dirty) this.revertDraft();
    this.selectedId = id;
    this.selectedIndex = -1;
    this.shapeMode = 'select';
    const o = id ? this.obstacles.find((x) => x.id === id) : null;
    // A wall view edits no footprint (its canvas is in wall coordinates)
    this.draft = o && !this.onWall ? clone(o.vertices) : [];
    this.draftYaw = o && !this.onWall ? (o.sourceYaw ?? 0) : 0;
  };

  /** The selected structure's footprint is the canvas's polygon: it has a box and corners to edit. */
  get structureCornersEditable(): boolean {
    return this.onObstacles && !!this.selected && !this.onWall;
  }
  /** The structure whose footprint the Draw in progress replaces (null: a Draw adds one). */
  redrawObstacleId = $state<string | null>(null);

  /**
   * Redraw footprint: draw this structure's footprint again on the 2D view, as a
   * polygon (bottom and top stay; the footprint and yaw come from the drawing).
   * Again, or Escape, cancels.
   */
  startObstacleRedraw = (id: string) => {
    if (this.drawing) {
      const same = this.redrawObstacleId === id;
      this.canvas?.cancelDraw();
      if (same) return;
    }
    this.withCanvas(() => {
      if (this.onWall) this.setSurface('floor');
      this.endTool();
      if (this.selectedId !== id || this.dirty) this.selectObstacle(id);
      if (!this.selected) return;
      this.redrawObstacleId = id;
      this.drawShape = 'polygon';
      this.canvas?.startDraw('polygon');
    });
  };

  /** The structure editor's Edit corners: select it and edit its corners (again goes back to select mode). */
  editStructureCorners = (id: string) => {
    if (this.onWall && !this.drawing) this.setSurface('floor');
    this.toggleCornersOf(this.selectedId === id, () => this.selectObstacle(id));
  };
  /** The zone editor's Edit corners. */
  editZoneCorners = (id: string) => {
    this.toggleCornersOf(this.selectedZoneId === id, () => this.selectZone(id));
  };
  /** The keep-out area editor's Edit corners. */
  editKeepOutCorners = (id: string) => {
    this.toggleCornersOf(this.selectedCeilingId === id, () => this.selectCeilingItem(id));
  };
  /** Floorplan's Edit vertices: edit the room outline's corners (again goes back to the box). */
  editOutlineCorners = () => {
    if (this.onWall && !this.drawing) this.setSurface('floor');
    this.toggleCornersOf(true, () => {});
  };

  /**
   * The strip's Rectangle or Polygon with nothing selected: draw a new
   * structure, zone (a plane on the surface showing) or keep-out area. Again,
   * or Escape, cancels.
   */
  startShapeDraw = (shape: DrawShape) => {
    if (this.drawing) {
      const same = this.drawShape === shape;
      this.canvas?.cancelDraw();
      if (same) return;
    }
    if (this.onObstacles) this.startObstacleDraw(shape);
    else if (this.onZones) this.startZoneDraw('plane', shape);
    else if (this.onCeiling) this.startKeepOutDraw(shape);
  };

  /** A structure picked on the 2D plan: select it and bring its row into view. */
  clickObstacle = (id: string) => {
    if (this.drawing) return;
    this.selectObstacle(id);
    this.onItemSelected?.(id);
  };

  startObstacleDraw = (shape: DrawShape = 'polygon') => {
    this.withCanvas(() => {
      this.endTool();
      this.selectObstacle(null);
      this.redrawObstacleId = null;
      this.drawShape = shape;
      this.canvas?.startDraw(shape);
    });
  };
  stopObstacleDraw = () => {
    if (this.drawing) this.canvas?.cancelDraw();
  };
  onDrawEnd = async (committed: boolean) => {
    this.shapeMode = 'select';
    if (this.onCeiling) {
      this.endKeepOutDraw(committed);
      return;
    }
    // A plane drawn on the surface showing (reached through startZoneDraw)
    if (this.onZones) {
      const kind = this.drawKind;
      this.drawKind = null;
      const redraw = this.redrawZoneId;
      this.redrawZoneId = null;
      if (!committed || this.draft.length < 3 || !kind) return;
      const seg = this.wallSeg;
      if (redraw) {
        // The selected plane takes the drawn outline
        const partial = seg ? { wall_vertices: this.toWallOutline(this.draft, seg) } : zoneFootprintGeometry(kind, this.draft);
        this.draftYaw = 0;
        this.actions.updateZone(redraw, { ...partial, fit_room: false });
        return;
      }
      try {
        this.draftYaw = 0;
        this.selectedZoneId = await this.actions.addZone(kind, { ...this.drawnZoneGeometry(kind, this.draft, seg), fit_room: false });
        this.onItemSelected?.(this.selectedZoneId);
      } catch (e) {
        console.error('Failed to add zone:', e);
        this.draft = [];
      }
      return;
    }
    const redrawObstacle = this.redrawObstacleId;
    this.redrawObstacleId = null;
    if (!committed || this.draft.length < 3) return;
    if (this.onOutline) {
      this.commitDraft();
      return;
    }
    if (!this.onObstacles) return;
    this.draftYaw = 0;
    if (redrawObstacle) {
      // The structure takes the drawn footprint; its bottom and top stay
      if (this.scene().objects.some((o) => o.id === redrawObstacle)) this.actions.updateObstacle(redrawObstacle, footprintGeometry(this.draft));
      return;
    }
    // The new obstacle is selected, in select mode
    const d = draftFromPolygon(this.draft, this.scene().roomZ, this.obstacles);
    try {
      this.selectedId = await this.actions.addObstacle(objectFromDraft(d));
      this.onItemSelected?.(this.selectedId);
    } catch (e) {
      console.error('Failed to add obstacle:', e);
      this.draft = [];
    }
  };

  /** A new zone's fields for a polygon drawn on the surface showing. */
  private drawnZoneGeometry(kind: 'plane' | 'volume', draft: Vertex[], seg: WallSegment | null): Partial<CalcZone> {
    if (seg && kind === 'plane') return { surface: this.surface, wall_vertices: this.toWallOutline(draft, seg), normal_offset: 0, flip: false };
    const footprint = zoneFootprintGeometry(kind, draft);
    if (kind === 'volume') return footprint;
    // At eye height, as Add puts a floor plane
    const units = this.scene().units;
    return { ...footprint, surface: 'floor', height: roundToUnit(fromMeters(1.8, units), units) };
  }

  duplicateSelected = async () => {
    if (!this.selected || this.drawing) return;
    const copy = duplicateDraft(this.selected, this.snapStep * 2, this.obstacles);
    try {
      const id = await this.actions.addObstacle(objectFromDraft(copy));
      this.selectObstacle(null);
      this.selectedId = id;
      this.onItemSelected?.(id);
    } catch (e) {
      console.error('Failed to copy obstacle:', e);
    }
  };
  // --- Clipboard (Ctrl+C / Ctrl+V)

  /** The selection in this context as clipboard content, or null. */
  private selectionForClipboard(): ClipboardContent | null {
    if (this.drawing || this.placing) return null;
    if (this.onLamps) {
      const ids = this.liveLampIds;
      const lamps = this.scene().lamps.filter((l) => ids.includes(l.id));
      return lamps.length ? { kind: 'lamps', lamps: $state.snapshot(lamps) as LampInstance[] } : null;
    }
    if (this.onZones) return this.selectedZone ? { kind: 'zone', zone: $state.snapshot(this.selectedZone) as CalcZone } : null;
    if (this.onObstacles) return this.selected ? { kind: 'object', draft: $state.snapshot(this.selected) as ObstacleDraft } : null;
    if (this.onCeiling) return this.selectedCeilingItem ? { kind: 'ceiling', item: $state.snapshot(this.selectedCeilingItem) as CeilingItem } : null;
    return null;
  }
  /** Something is selected that Copy can take. */
  get canCopy(): boolean {
    return this.selectionForClipboard() !== null;
  }
  /** The clipboard holds something and nothing is mid-draw. */
  get canPaste(): boolean {
    return !this.drawing && !this.placing && get(clipboard) !== null;
  }
  /** Ctrl+C: store a snapshot of the selected item(s). False (and nothing stored) with no selection. */
  copyToClipboard = (): boolean => {
    const content = this.selectionForClipboard();
    if (!content) return false;
    setClipboard(content);
    return true;
  };
  /** Ctrl+V: add a copy of the clipboard item(s), select it and open its row; each paste lands one step further on. */
  paste = async () => {
    if (!this.canPaste) return;
    if (this.pasteElsewhere?.(get(clipboard)!.content)) return;
    const taken = takePaste();
    if (!taken) return;
    const { content, n } = taken;
    const context: PlanContext = content.kind === 'lamps' ? 'lamps' : content.kind === 'zone' ? 'zones' : content.kind === 'object' ? 'obstacles' : 'ceiling';
    if (this.context !== context) {
      this.setContext(context);
      this.onNeedContext?.(context);
    }
    const off = this.snapStep * 2 * n;
    try {
      if (content.kind === 'lamps') {
        this.selectedLampIds = await this.actions.pasteLamps(content.lamps, off, off);
        if (this.selectedLampIds.length) this.onItemSelected?.(this.selectedLampIds[0]);
      } else if (content.kind === 'zone') {
        const id = await this.actions.pasteZone(content.zone, off, off);
        this.selectZone(null);
        this.selectedZoneId = id;
        this.onItemSelected?.(id);
      } else if (content.kind === 'object') {
        const copy = duplicateDraft(content.draft, off, this.obstacles);
        const id = await this.actions.addObstacle(objectFromDraft(copy));
        this.selectObstacle(null);
        this.selectedId = id;
        this.onItemSelected?.(id);
      } else {
        const id = this.actions.pasteCeilingItem(content.item, n);
        if (id) {
          this.selectCeilingItem(id);
          this.onItemSelected?.(id);
        }
      }
    } catch (e) {
      console.error('Failed to paste:', e);
    }
  };
  deleteSelected = () => {
    if (!this.selected?.id || this.drawing) return;
    const id = this.selected.id;
    this.selectObstacle(null);
    this.actions.removeObstacle(id);
  };

  // --- Keyboard

  onWindowKey = (event: KeyboardEvent) => {
    if (!planShouldHandleKey(event, this.inDialog)) return;
    // F fits the view, in every context
    if (event.key.toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      this.canvas?.fitView();
      return;
    }
    if ((event.key === '[' || event.key === ']') && !event.ctrlKey && !event.metaKey && !event.altKey && !this.drawing) {
      event.preventDefault();
      this.stepSurface(event.key === ']' ? 1 : -1);
      return;
    }
    // Ctrl/Cmd+C takes the selection, Ctrl/Cmd+V pastes it, in any context
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const k = event.key.toLowerCase();
      if (k === 'c' && this.copyToClipboard()) {
        event.preventDefault();
        return;
      }
      if (k === 'v' && this.canPaste) {
        event.preventDefault();
        this.paste();
        return;
      }
    }
    // A plane selected on its wall in Zones can be deleted or copied there (no nudges)
    if (this.onWall && this.onZones && this.selectedWallPlane && !this.drawing && !this.placing) {
      if ((event.key === 'Delete' || event.key === 'Backspace') && this.selectedIndex < 0) {
        event.preventDefault();
        this.deleteSelectedZone();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        this.copySelectedZone();
      }
      return;
    }
    // The rest act on the floor plan (floor x / y nudges, delete, copy); a wall view has none yet
    if (this.onWall) return;
    if (this.onCeiling) {
      this.onCeilingKey(event);
      return;
    }
    const lamps = this.scene().lamps;
    if (this.onLamps && !this.drawing) {
      const key = event.key.toLowerCase();
      if (!event.ctrlKey && !event.metaKey && !event.altKey && (key === 'm' || key === 'a') && lamps.length) {
        this.toggleTool(key === 'm' ? 'move' : 'aim');
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'a') {
        event.preventDefault();
        this.selectedLampIds = lamps.map((l) => l.id);
        return;
      }
      if (this.liveLampIds.length === 0) return;
      const st = this.snapStep;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        this.deleteSelectedLamps();
      } else if ((event.ctrlKey || event.metaKey) && key === 'd') {
        event.preventDefault();
        this.copySelectedLamps();
      } else if (event.key.startsWith('Arrow')) {
        event.preventDefault();
        const dx = event.key === 'ArrowLeft' ? -st : event.key === 'ArrowRight' ? st : 0;
        const dy = event.key === 'ArrowUp' ? st : event.key === 'ArrowDown' ? -st : 0;
        for (const m of this.markers) if (this.liveLampIds.includes(m.id)) this.moveMarker(m, dx, dy);
      }
      return;
    }
    const markerSel = this.selectedPoint?.id ?? null;
    if (this.onZones && !this.placing && !this.drawing && (markerSel || this.selectedZone)) {
      const st = this.snapStep;
      const key = event.key.toLowerCase();
      if (markerSel && !event.ctrlKey && !event.metaKey && !event.altKey && (key === 'm' || key === 'a')) {
        this.toggleTool(key === 'm' ? 'move' : 'aim');
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (this.selectedIndex >= 0) return; // the canvas removes a corner
        event.preventDefault();
        this.deleteSelectedZone();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        this.copySelectedZone();
      } else if (event.key.startsWith('Arrow')) {
        event.preventDefault();
        const dx = event.key === 'ArrowLeft' ? -st : event.key === 'ArrowRight' ? st : 0;
        const dy = event.key === 'ArrowUp' ? st : event.key === 'ArrowDown' ? -st : 0;
        const m = this.markers.find((x) => x.id === markerSel);
        if (m) this.moveMarker(m, dx, dy);
        else this.canvas?.nudge(dx, dy);
      }
      return;
    }
    if (!this.onObstacles) return;
    const selected = this.selected;
    if ((event.key === 'Delete' || event.key === 'Backspace') && selected && this.selectedIndex < 0 && !this.drawing) {
      event.preventDefault();
      this.deleteSelected();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd' && selected && !this.drawing) {
      event.preventDefault();
      this.duplicateSelected();
    } else if (event.key.startsWith('Arrow') && selected && !this.drawing) {
      event.preventDefault();
      const s = this.snapStep;
      this.canvas?.nudge(event.key === 'ArrowLeft' ? -s : event.key === 'ArrowRight' ? s : 0, event.key === 'ArrowUp' ? s : event.key === 'ArrowDown' ? -s : 0);
    }
  };

  /** Escape: cancel an in-progress gesture or selection. True when it did something. */
  onEscapeKey = (): boolean => {
    if (this.pointPick) { this.endPointPick(true); return true; }
    // The summary: let go of what was picked in a view
    if (this.context === 'view') {
      if (!this.viewSelection) return false;
      this.setViewSelection(null);
      return true;
    }
    if (this.activeTool) {
      if (this.#toolGesture) this.cancelHostDrag();
      this.endTool();
      return true;
    }
    // Editing a shape's corners: back to select mode, still selected (a selected floor plan image is let go first)
    if (this.shapeMode === 'corners' && !this.drawing && !(this.onOutline && this.planSelected)) {
      this.endCorners();
      return true;
    }
    if (this.onCeiling) {
      if (this.drawing) { this.canvas?.cancelDraw(); return true; }
      if (this.selectedCeilingId) { this.selectCeilingItem(null); return true; }
      return false;
    }
    if (this.onLamps) {
      if (this.placing) { this.setPlacing(false); return true; }
      if (this.selectedLampId) { this.selectLamp(null); return true; }
      return false;
    }
    if (this.onZones) {
      if (this.drawing) { this.canvas?.cancelDraw(); return true; }
      if (this.placing) { this.setPlacing(false); return true; }
      if (this.selectedZoneId) { this.selectZone(null); return true; }
      return false;
    }
    if (this.onObstacles) {
      if (this.drawing) { this.stopObstacleDraw(); return true; }
      if (this.selectedId) { this.selectObstacle(null); return true; }
      return false;
    }
    if (this.planSelected) {
      this.planSelected = false;
      return true;
    }
    if (this.drawing) {
      this.cancelDraw();
      return true;
    }
    return false;
  };

  /**
   * Ctrl+Z: while drawing it drops the last corner; with an invalid edit on
   * screen it drops that edit. False lets the app-wide undo run.
   */
  undoInterceptor = (): boolean => {
    if (this.canvas?.undoLastPoint()) return true;
    if (this.dirty) { this.revertDraft(); return true; }
    return false;
  };

  // --- Lamps

  /** Add a new lamp and select it; its id, or null when it could not be added. */
  addNewLamp = async (): Promise<string | null> => {
    if (this.addingLamp) return null;
    this.addingLamp = true;
    try {
      const id = await this.actions.addNewLamp();
      this.selectLamp(id);
      return id;
    } catch (e) {
      console.error('Failed to add lamp:', e);
      return null;
    } finally {
      this.addingLamp = false;
    }
  };
  toggleLamp = (id: string) => {
    this.selectedLampIds = this.selectedLampIds.includes(id) ? this.selectedLampIds.filter((x) => x !== id) : [...this.selectedLampIds, id];
  };
  copySelectedLamps = async () => {
    const ids = this.liveLampIds;
    if (!ids.length) return;
    try {
      this.selectedLampIds = await this.actions.copyLamps(ids, this.snapStep * 2, this.snapStep * 2);
      if (this.selectedLampIds.length) this.onItemSelected?.(this.selectedLampIds[0]);
    } catch (e) {
      console.error('Failed to copy lamps:', e);
    }
  };
  deleteSelectedLamps = () => {
    const ids = [...this.liveLampIds];
    this.selectLamp(null);
    for (const id of ids) this.actions.removeLamp(id);
  };
  /** Shift + drag on empty space (Lamps) draws a box that adds the lamps inside to the selection; a plain drag follows the view's Hand / Zoom mode. */
  onBackgroundDragStart = (event: PointerEvent): boolean => {
    if (this.startToolDrag(event)) return true;
    if (this.onCeiling) return false;
    if (!this.onLamps || !event.shiftKey || this.placing || this.drawing || !this.canvas) return false;
    const a = this.canvas.pointerToRoom(event);
    this.marquee = { a, b: a, add: event.shiftKey };
    return true;
  };
  /** A press on empty canvas deselects everything, except lamps: a lamp stays selected (Escape or its row lets it go). */
  onBackgroundPointerDown = () => {
    this.planSelected = false;
    if (this.onCeiling) this.selectCeilingItem(null);
    if (this.onObstacles) this.selectObstacle(null);
    if (this.onZones) this.selectZone(null);
  };
  endMarquee = () => {
    const m = this.marquee;
    this.marquee = null;
    if (!m) return;
    const x0 = Math.min(m.a[0], m.b[0]), x1 = Math.max(m.a[0], m.b[0]);
    const y0 = Math.min(m.a[1], m.b[1]), y1 = Math.max(m.a[1], m.b[1]);
    if (x1 - x0 < this.snapStep / 2 && y1 - y0 < this.snapStep / 2) {
      // A click on empty space
      if (!m.add) this.selectLamp(null);
      return;
    }
    const inside = this.scene().lamps.filter((l) => !this.isHidden('lamps', l.id) && l.x >= x0 && l.x <= x1 && l.y >= y0 && l.y <= y1).map((l) => l.id);
    this.selectedLampIds = m.add ? [...new Set([...this.selectedLampIds, ...inside])] : inside;
  };

  /** Where a marker and its aim point are drawn, including a drag in flight. */
  markerView = (m: Marker) => {
    const d = this.markerDrag;
    if (!d || !d.group.includes(m.id)) return { x: m.x, y: m.y, ax: m.ax, ay: m.ay };
    if (d.part === 'aimAt') return d.target ? { x: m.x, y: m.y, ax: d.target[0], ay: d.target[1] } : { x: m.x, y: m.y, ax: m.ax, ay: m.ay };
    if (d.part === 'aim') return { x: m.x, y: m.y, ax: m.ax + d.dx, ay: m.ay + d.dy };
    // A lamp or a calc point moves with its aim point: its direction is kept
    return { x: m.x + d.dx, y: m.y + d.dy, ax: m.ax + d.dx, ay: m.ay + d.dy };
  };

  selectLamp = (id: string | null) => {
    this.selectedLampIds = id ? [id] : [];
  };

  // --- Zones

  selectZone = (id: string | null) => {
    if (this.drawing) return;
    if (this.dirty) this.revertDraft();
    this.selectedZoneId = id;
    this.selectedIndex = -1;
    this.shapeMode = 'select';
    this.draftYaw = 0;
    const z = id ? this.userZones.find((x) => x.id === id) : null;
    // Move and Aim are a calc point's tools
    if (z?.type !== 'point' && (this.activeTool === 'move' || this.activeTool === 'aim')) this.endTool();
    // A plane opens on its surface and a volume on the floor; a point stays on the surface showing
    if (z) {
      const next = z.type === 'plane' ? planSurface(zoneSurface(z, this.scene().roomZ)) : z.type === 'point' ? this.surface : 'floor';
      if (next !== this.surface) {
        const refit = wallIndex(next) !== null || this.onWall;
        this._surface = next;
        if (refit) this.fitRequest++;
      }
    }
    this.draft = z ? this.zoneOutline(z) : [];
  };
  /** A zone picked on the 2D plan: select it and bring its row into view. */
  clickZone = (id: string) => {
    if (this.drawing) return;
    this.selectZone(id);
    this.onItemSelected?.(id);
  };
  setPlacing = (on: boolean) => {
    if (on && !this.canvas && this.onNeedCanvas) {
      this.withCanvas(() => this.setPlacing(true));
      return;
    }
    this.placing = on;
    this.tool = on ? 'custom' : 'edit';
    this.placeCursor = null;
    if (on) this.canvas?.focus();
  };
  /**
   * Follow the pick request of the zone panel (Place or Aim on a point) or the lamp editor
   * (Position or Aim on a lamp): while one runs and this canvas is the main view, a click
   * here sets it. Any other request, or none, ends it.
   */
  syncPointPick = (req: PickRequest) => {
    const type = req && PLAN_PICKS.includes(req.type) ? (req.type as PlanPickType) : null;
    this.pickLampId = type ? req?.lampId ?? null : null;
    if (type === this.pointPick) return;
    const was = this.pointPick;
    this.pointPick = type;
    this.placeCursor = null;
    if (type) {
      this.tool = 'custom';
      this.canvas?.focus();
    } else if (was && this.tool === 'custom') this.tool = 'edit';
  };
  /** End a point pick (and the request behind it when `cancel`). */
  private endPointPick(cancel: boolean) {
    if (cancel) pickMode.set(null);
    this.syncPointPick(null);
  }
  /** The click of a point pick: the position (or aim) from the pointer, on the floor or on the wall showing. One update. */
  private pickAt = (event: MouseEvent) => {
    const type = this.pointPick;
    if (type === 'lamp_position' || type === 'lamp_aim') return this.pickLampAt(event, type);
    const z = this.selectedZone;
    if (!type || !this.canvas || !z || z.type !== 'point') return;
    const [cx, cy] = this.snappedPointer(event);
    const room = this.scene().room;
    const seg = this.wallSeg;
    const place = type === 'point_position';
    let partial: Partial<CalcZone>;
    if (seg) {
      // On a wall: (along, up) from the click, at the point's current depth from that wall
      const cur = place
        ? { x: z.x ?? room.x / 2, y: z.y ?? room.y / 2, z: z.z ?? 1 }
        : { x: z.aim_x ?? room.x / 2, y: z.aim_y ?? room.y / 2, z: z.aim_z ?? 2 };
      const { along, up } = canvasToWall(cx, cy, seg);
      const w = fromWall(along, up, toWall(cur.x, cur.y, cur.z, seg).depth, seg);
      partial = place ? movePointWithAim(z, w.x, w.y, w.z) : { aim_x: r6(w.x), aim_y: r6(w.y), aim_z: r6(w.z) };
    } else {
      // Position carries the aim point along, as a drag does
      partial = place ? movePointWithAim(z, cx, cy) : { aim_x: r6(cx), aim_y: r6(cy) };
    }
    this.endPointPick(true);
    this.actions.updateZone(z.id, partial);
  };
  /**
   * The click of a lamp pick. On the floor: Position moves x and y (z kept), the aim point
   * going with it; Aim sets aimx and aimy (aimz kept). On a wall: (along, up) from the click at
   * the lamp's (or the aim point's) depth from that wall, a lamp stuck to it staying on it.
   * One update; the store unsticks a lamp moved off its surface, as for a drag.
   */
  private pickLampAt(event: MouseEvent, type: 'lamp_position' | 'lamp_aim') {
    const id = this.pickLampId ?? this.selectedLampId;
    const lamp = id ? this.scene().lamps.find((l) => l.id === id) : null;
    if (!this.canvas || !lamp) return;
    const [cx, cy] = this.snappedPointer(event);
    const seg = this.wallSeg;
    let partial: Partial<LampInstance>;
    if (seg) {
      const { along, up } = canvasToWall(cx, cy, seg);
      if (type === 'lamp_position') partial = unprojectLampMove(lamp, seg, along, up, wallIndex(this.surface) ?? undefined);
      else {
        const w = fromWall(along, up, toWall(lamp.aimx, lamp.aimy, lamp.aimz, seg).depth, seg);
        partial = { aimx: r6(w.x), aimy: r6(w.y), aimz: r6(w.z) };
      }
    } else if (type === 'lamp_position') {
      partial = moveLampWithAim(lamp, cx, cy);
    } else {
      partial = { aimx: r6(cx), aimy: r6(cy) };
    }
    this.endPointPick(true);
    this.actions.updateLamp(lamp.id, partial);
  }
  snappedPointer = (event: MouseEvent): Vertex => {
    const canvas = this.canvas!;
    const p = canvas.pointerToRoom(event);
    return [canvas.snapValue(p[0], event.altKey), canvas.snapValue(p[1], event.altKey)];
  };
  placeAt = async (event: MouseEvent) => {
    if (!this.canvas) return;
    const [x, y] = this.snappedPointer(event);
    try {
      if (this.onLamps) {
        // A new lamp copies the selected (or last placed) one, so a row of the same fixture is just clicks
        const like = this.selectedLampId ?? this.scene().lamps.at(-1)?.id;
        const id = await this.actions.addLamp(x, y, like);
        this.selectLamp(id);
        this.onItemSelected?.(id);
      } else if (this.onZones) {
        this.selectZone(null);
        this.selectedZoneId = await this.actions.addZone('point', { x, y, aim_x: x, aim_y: y });
        this.onItemSelected?.(this.selectedZoneId);
      }
    } catch (e) {
      console.error('Failed to place:', e);
    }
  };
  copySelectedZone = async () => {
    const z = this.selectedZone;
    if (!z) return;
    try {
      const id = await this.actions.copyZone(z.id, this.snapStep * 2, this.snapStep * 2);
      this.selectZone(null);
      this.selectedZoneId = id;
      this.onItemSelected?.(id);
    } catch (e) {
      console.error('Failed to copy zone:', e);
    }
  };
  deleteSelectedZone = () => {
    const id = this.selectedZone?.id;
    if (!id) return;
    this.selectZone(null);
    this.actions.removeZone(id);
  };
  /**
   * Draw a zone's outline on the surface showing (volumes on the floor only).
   * With a plane on this surface (or a volume) of that kind selected, the
   * drawing becomes its outline; otherwise it adds a new zone.
   */
  startZoneDraw = (kind: 'plane' | 'volume', shape: DrawShape = 'polygon') => {
    if (!this.canvas && this.onNeedCanvas) {
      this.withCanvas(() => this.startZoneDraw(kind, shape));
      return;
    }
    if (this.drawing) {
      this.canvas?.cancelDraw();
      if (this.drawKind === kind) return;
    }
    if (kind === 'volume' && this.surface !== 'floor') return;
    this.endTool();
    this.setPlacing(false);
    const z = this.selectedZone;
    const editable = z && (z.id === this.selectedWallPlane?.id || z.id === this.selectedFootprint?.id);
    const redraw = z?.type === kind && editable ? z.id : null;
    if (!redraw) this.selectZone(null);
    this.redrawZoneId = redraw;
    this.drawKind = kind;
    this.drawShape = shape;
    this.canvas?.startDraw(shape);
  };

  // --- Markers (lamps and calc points)

  moveMarker = (m: Marker, dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return;
    const seg = this.wallSeg;
    if (seg && this.onLamps) {
      // On a wall's canvas (seen from inside) a drag of +dx is -dx along the wall
      const lamp = this.scene().lamps.find((l) => l.id === m.id);
      const w = wallIndex(this.surface);
      if (!lamp || w === null) return;
      const at = toWall(lamp.x, lamp.y, lamp.z, seg);
      this.actions.updateLamp(m.id, unprojectLampMove(lamp, seg, at.along - dx, at.up + dy, w));
      return;
    }
    if (this.onLamps) {
      // The aim point goes with the lamp, so its tilt and orientation are kept
      const lamp = this.scene().lamps.find((l) => l.id === m.id);
      if (lamp) this.actions.updateLamp(m.id, moveLampWithAim(lamp, r6(m.x + dx), r6(m.y + dy)));
      return;
    }
    // A calc point as a lamp: its aim point goes with it
    const z = this.userZones.find((p) => p.id === m.id && p.type === 'point');
    if (!z) return;
    if (seg) {
      // On a wall's canvas: along and up, at the point's depth from that wall
      const at = pointPlacement(z);
      const w = toWall(at.x, at.y, at.z, seg);
      const p = fromWall(w.along - dx, w.up + dy, w.depth, seg);
      this.actions.updateZone(m.id, movePointWithAim(z, p.x, p.y, Math.max(0, p.z)));
    } else this.actions.updateZone(m.id, movePointWithAim(z, m.x + dx, m.y + dy));
  };
  aimMarker = (m: Marker, dx: number, dy: number) => {
    const ax = r6(m.ax + dx), ay = r6(m.ay + dy);
    if (this.onLamps) this.actions.updateLamp(m.id, { aimx: ax, aimy: ay });
    else this.aimPointAt(m.id, ax, ay);
  };
  /** A calc point aimed at (ax, ay), its aim height kept; not onto the point itself (it would have no direction). */
  private aimPointAt(id: string, ax: number, ay: number) {
    const z = this.userZones.find((p) => p.id === id && p.type === 'point');
    if (!z) return;
    const p = pointPlacement(z);
    if (Math.abs(ax - p.x) < 1e-9 && Math.abs(ay - p.y) < 1e-9 && Math.abs(p.aimz - p.z) < 1e-9) return;
    this.actions.updateZone(id, { aim_x: ax, aim_y: ay });
  }
  onMarkerPointerDown = (event: PointerEvent, id: string, part: 'body' | 'aim') => {
    const canvas = this.canvas;
    if (this.placing || this.pointPick || this.drawing || event.button !== 0 || !canvas || canvas.isSpaceHeld()) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.onLamps && event.shiftKey) {
      this.toggleLamp(id);
      if (this.selectedLampIds.includes(id)) this.onItemSelected?.(id);
      return;
    }
    if (this.onLamps) {
      if (!this.selectedLampIds.includes(id)) this.selectLamp(id);
    } else this.selectZone(id);
    this.onItemSelected?.(id);
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    const group = this.onLamps ? [...this.selectedLampIds] : [id];
    // Without Aim armed a press on the aim point is a press on its lamp: it moves both
    const aiming = this.activeTool === 'aim';
    const kind = !aiming ? 'body' : !this.onWall && part === 'body' ? 'aimAt' : part;
    if (this.activeTool === 'move' || this.activeTool === 'aim') this.#toolGesture = true;
    this.markerDrag = { id, part: kind, start: canvas.pointerToRoom(event), dx: 0, dy: 0, target: null, group: kind === 'aim' ? [id] : group };
  };
  /** Drag a marker or its aim point; the dragged point lands on the grid (Alt: free). */
  onMarkerDragMove = (event: PointerEvent): boolean => {
    const drag = this.markerDrag;
    const canvas = this.canvas;
    if (!drag || !canvas) return false;
    const m = this.markers.find((x) => x.id === drag.id);
    if (!m) return false;
    if (drag.part === 'aimAt') {
      this.markerDrag = { ...drag, target: this.snappedPointer(event) };
      return true;
    }
    const p = canvas.pointerToRoom(event);
    const [ox, oy] = drag.part === 'aim' ? [m.ax, m.ay] : [m.x, m.y];
    const nx = canvas.snapValue(ox + p[0] - drag.start[0], event.altKey);
    const ny = canvas.snapValue(oy + p[1] - drag.start[1], event.altKey);
    this.markerDrag = { ...drag, dx: nx - ox, dy: ny - oy };
    return true;
  };
  /** A structure being dragged in a wall view, by (dx, dy) on its canvas. */
  wallShapeDrag = $state<{ id: string; start: Vertex; dx: number; dy: number } | null>(null);
  onWallShapeDown = (id: string, event: PointerEvent) => {
    const canvas = this.canvas;
    const shape = this.wallView?.shapes.find((s) => s.id === id);
    if (!canvas || !this.onObstacles || !shape || (shape.opacity ?? 1) < WALL_DRAGGABLE_OPACITY || event.button !== 0 || canvas.isSpaceHeld()) return;
    this.selectObstacle(id);
    (event.currentTarget as Element | null)?.setPointerCapture?.(event.pointerId);
    this.wallShapeDrag = { id, start: canvas.pointerToRoom(event), dx: 0, dy: 0 };
  };
  private onWallShapeDragMove = (event: PointerEvent): boolean => {
    const drag = this.wallShapeDrag;
    const canvas = this.canvas;
    if (!drag || !canvas) return false;
    const p = canvas.pointerToRoom(event);
    this.wallShapeDrag = { ...drag, dx: canvas.snapValue(p[0] - drag.start[0], event.altKey), dy: canvas.snapValue(p[1] - drag.start[1], event.altKey) };
    return true;
  };
  private endWallShapeDrag = () => {
    const d = this.wallShapeDrag;
    this.wallShapeDrag = null;
    const seg = this.wallSeg;
    if (!d || !seg || (d.dx === 0 && d.dy === 0)) return;
    const o = this.scene().objects.find((x) => x.id === d.id);
    if (!o) return;
    this.actions.updateObstacle(d.id, unprojectStructureMove(o, seg, -d.dx, d.dy));
  };
  endMarkerDrag = () => {
    const d = this.markerDrag;
    this.markerDrag = null;
    if (!d) return;
    if (d.part === 'aimAt') {
      // Every selected lamp (or the calc point) points at where the drag ended (one undo step)
      if (!d.target) return;
      const [ax, ay] = [r6(d.target[0]), r6(d.target[1])];
      for (const id of d.group) {
        if (this.onLamps) this.actions.updateLamp(id, { aimx: ax, aimy: ay });
        else this.aimPointAt(id, ax, ay);
      }
      return;
    }
    if (d.dx === 0 && d.dy === 0) return;
    const m = this.markers.find((x) => x.id === d.id);
    if (!m) return;
    if (d.part === 'aim') this.aimMarker(m, d.dx, d.dy);
    else for (const g of this.markers) if (d.group.includes(g.id)) this.moveMarker(g, d.dx, d.dy);
  };
  onCustomClick = (event: MouseEvent) => {
    if (this.pointPick) this.pickAt(event);
    else if ((this.onLamps || this.onZones) && this.placing) this.placeAt(event);
  };
  onCustomMove = (event: PointerEvent) => {
    if (this.pointPick || ((this.onLamps || this.onZones) && this.placing)) {
      if (this.canvas) this.placeCursor = this.snappedPointer(event);
    }
  };
  onCustomLeave = () => {
    this.placeCursor = null;
  };

  // --- Ceiling

  private clearCeilingState() {
    this.selectedCeilingId = null;
    this.ceilingDrag = null;
    this.gridDrag = null;
  }

  selectCeilingItem = (id: string | null) => {
    if (this.drawing) return;
    if (this.dirty) this.revertDraft();
    this.selectedCeilingId = id;
    this.selectedIndex = -1;
    this.shapeMode = 'select';
    if (id && this.activeTool === 'grid') this.endTool();
    const it = id ? this.ceiling.items.find((i) => i.id === id) : null;
    const keep = it?.kind === 'keep' && this.ceilingItemShown(it) && !this.onWall ? it : null;
    this.draft = keep ? clone(keep.vertices) : [];
    this.draftYaw = keep ? (keep.yaw ?? 0) : 0;
  };

  /** The keep-out area a drawing replaces the outline of (null: it adds one). */
  redrawKeepOutId: string | null = null;
  /**
   * Draw a keep-out area as a rectangle or polygon: a new one, or (`redraw`,
   * the keep-out editor's Redraw footprint) a new outline for that one. Again,
   * or Escape, cancels.
   */
  startKeepOutDraw = (shape: DrawShape = 'polygon', redraw: string | null = null) => {
    if (this.drawing) {
      const same = this.redrawKeepOutId === redraw && this.drawShape === shape;
      this.canvas?.cancelDraw();
      if (same) return;
    }
    if (!redraw && this.ceilingFull) return;
    this.withCanvas(() => {
      this.endTool();
      if (redraw) {
        if (this.selectedCeilingId !== redraw) this.selectCeilingItem(redraw);
        if (!this.editableKeepOut) return;
      } else this.selectCeilingItem(null);
      this.redrawKeepOutId = redraw;
      this.drawShape = shape;
      this.canvas?.startDraw(shape);
    });
  };
  /** A keep-out drawing ended: the new area (selected) or the new outline, if it lies in the room. */
  private endKeepOutDraw(committed: boolean) {
    const redraw = this.redrawKeepOutId;
    this.redrawKeepOutId = null;
    if (!committed || this.draft.length < 3) return;
    const outline = this.scene().vertices;
    const next = normalizeCCW(this.draft);
    this.draftYaw = 0;
    if (redraw) {
      const k = this.ceiling.items.find((i) => i.id === redraw);
      if (k?.kind !== 'keep' || !keepOutEditAllowed(k.vertices, next, outline)) {
        this.revertDraft();
        return;
      }
      this.actions.updateCeilingItem(redraw, { vertices: next, yaw: 0 });
      return;
    }
    const id = polygonInRoom(next, outline) ? this.actions.addCeilingItem('keep', next) : null;
    if (!id) {
      this.draft = [];
      return;
    }
    this.selectCeilingItem(id);
    this.onItemSelected?.(id);
  }
  /** An item picked on the 2D plan: select it and bring its row into view. */
  clickCeilingItem = (id: string) => {
    if (this.drawing) return;
    this.selectCeilingItem(id);
    this.onItemSelected?.(id);
  };
  /** The layout holds as many items as a saved file may: Add and Copy stop. */
  get ceilingFull(): boolean {
    return this.ceiling.items.length >= MAX_CEILING_ITEMS;
  }
  /** Add to ceiling: one item in the middle of the room, selected (null when the layout is full). */
  addCeilingItem = (kind: CeilingKind): string | null => {
    if (this.ceilingFull) return null;
    const id = this.actions.addCeilingItem(kind);
    if (id) this.selectCeilingItem(id);
    return id;
  };
  copySelectedCeilingItem = () => {
    const it = this.selectedCeilingItem;
    if (!it || this.drawing || this.ceilingFull) return;
    const id = this.actions.copyCeilingItem(it.id);
    if (!id) return;
    this.selectCeilingItem(id);
    this.onItemSelected?.(id);
  };
  deleteSelectedCeilingItem = () => {
    const id = this.selectedCeilingItem?.id;
    if (!id || this.drawing) return;
    this.selectCeilingItem(null);
    this.actions.removeCeilingItem(id);
  };
  /** Where a detector, vent or sensor is drawn, including a drag in flight. */
  ceilingItemAt = (it: CeilingPointItem): Vertex => (this.ceilingDrag?.id === it.id ? this.ceilingDrag.at : [it.x, it.y]);

  /** A press on an item: select it; a detector, vent or sensor also starts a drag. */
  onCeilingItemPointerDown = (event: PointerEvent, id: string) => {
    const canvas = this.canvas;
    if (this.drawing || event.button !== 0 || !canvas || canvas.isSpaceHeld()) return;
    event.preventDefault();
    event.stopPropagation();
    this.clickCeilingItem(id);
    const it = this.ceiling.items.find((i) => i.id === id);
    if (!it) return;
    // A keep-out area is now the canvas's shape: a drag from this press moves it
    if (it.kind === 'keep') {
      canvas.startBodyDrag?.(event);
      return;
    }
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    this.ceilingDrag = { id, start: canvas.pointerToRoom(event), from: [it.x, it.y], at: [it.x, it.y] };
  };
  /** Drag an item (to the middle of a tile while the tiles show; Alt: free; never out of the room) or the grid. */
  onCeilingDragMove = (event: PointerEvent): boolean => {
    const canvas = this.canvas;
    const gd = this.gridDrag;
    if (gd && canvas) {
      const p = canvas.pointerToRoom(event);
      const step = this.snapStep;
      const snap = (v: number) => (event.altKey ? roundToUnit(v, this.scene().units) : r6(Math.round(v / step) * step));
      this.gridDrag = { ...gd, offset: [snap(gd.from[0] + p[0] - gd.start[0]), snap(gd.from[1] + p[1] - gd.start[1])] };
      return true;
    }
    const d = this.ceilingDrag;
    if (!d || !canvas) return false;
    const p = canvas.pointerToRoom(event);
    const raw: Vertex = [d.from[0] + p[0] - d.start[0], d.from[1] + p[1] - d.start[1]];
    const target: Vertex = this.tilesActive && !event.altKey
      ? snapToTileCentre(raw[0], raw[1], this.ceilingGrid)
      : [canvas.snapValue(raw[0], event.altKey), canvas.snapValue(raw[1], event.altKey)];
    if (pointMoveAllowed(d.from, target, this.scene().vertices)) this.ceilingDrag = { ...d, at: target };
    return true;
  };
  endCeilingDrag = () => {
    const gd = this.gridDrag;
    this.gridDrag = null;
    if (gd && (gd.offset[0] !== gd.from[0] || gd.offset[1] !== gd.from[1])) this.actions.updateCeiling({ offset: gd.offset });
    const d = this.ceilingDrag;
    this.ceilingDrag = null;
    if (!d || (d.at[0] === d.from[0] && d.at[1] === d.from[1])) return;
    this.actions.updateCeilingItem(d.id, { x: r6(d.at[0]), y: r6(d.at[1]) });
  };
  /** Move grid: a drag on empty space shifts the grid. */
  private startGridDrag = (event: PointerEvent): boolean => {
    if (this.activeTool !== 'grid' || !this.tilesActive || this.selectedCeilingId || this.drawing || !this.canvas) return false;
    const off = this.ceiling.offset;
    this.gridDrag = { start: this.canvas.pointerToRoom(event), from: [off[0], off[1]], offset: [off[0], off[1]] };
    return true;
  };
  private onCeilingKey = (event: KeyboardEvent) => {
    const it = this.selectedCeilingItem;
    if (!it || this.drawing) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.selectedIndex >= 0) return; // the canvas removes a corner
      event.preventDefault();
      this.deleteSelectedCeilingItem();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      this.copySelectedCeilingItem();
    } else if (event.key.startsWith('Arrow')) {
      event.preventDefault();
      const st = this.snapStep;
      const dx = event.key === 'ArrowLeft' ? -st : event.key === 'ArrowRight' ? st : 0;
      const dy = event.key === 'ArrowUp' ? st : event.key === 'ArrowDown' ? -st : 0;
      if (it.kind === 'keep') {
        if (this.editableKeepOut) this.canvas?.nudge(dx, dy);
      } else if (pointMoveAllowed([it.x, it.y], [it.x + dx, it.y + dy], this.scene().vertices)) {
        this.actions.updateCeilingItem(it.id, { x: r6(it.x + dx), y: r6(it.y + dy) });
      }
    }
  };

  // --- Outline: draw tool and corner table

  // Drawing a new outline clears the corners at once: cancelling before three
  // corners restores them, and undo covers the rest.
  requestNewOutline = () => {
    if (this.drawing) return;
    this.startDraw();
  };
  startDraw = () => {
    this.withCanvas(() => {
      this.endTool();
      this.planSelected = false;
      this.canvas?.startDraw();
    });
  };
  cancelDraw = () => {
    this.canvas?.cancelDraw();
  };
  setVertexCoord = (index: number, axis: 0 | 1, value: number) => {
    const next = clone(this.draft);
    next[index][axis] = this.onObstacles ? value : Math.max(0, value);
    this.draft = next;
    this.commitDraft(true);
  };
  removeVertex = (index: number) => {
    this.withCanvas(() => this.canvas?.removeVertex(index));
  };
  addVertex = () => {
    if (this.draft.length < 2) return;
    // Split the longest wall at its midpoint
    const edgeLengths = this.edgeLengths;
    let longest = 0;
    for (let i = 1; i < edgeLengths.length; i++) if (edgeLengths[i] > edgeLengths[longest]) longest = i;
    const [mx, my] = this.midpoints[longest];
    const next = clone(this.draft);
    next.splice(longest + 1, 0, [mx, my]);
    this.draft = next;
    this.selectedIndex = longest + 1;
    this.commitDraft(true);
  };

  // --- Reference image

  changePdfPage = async (page: number) => {
    if (!this.pdfFile) return;
    // Another page opens the import window; the picker moves once it is applied
    await this.openImport(this.pdfFile, page);
  };

  // --- The floor plan import window: Upload and Adjust image… open it on an
  // image; Create room applies the placement and the outline as one undo step.
  importSession = $state<FloorplanImportSession | null>(null);

  /** Upload floor plan file: the window opens on its first step, no file chosen yet. */
  startImport = () => {
    if (this.drawing) this.cancelDraw();
    this.imageError = null;
    this.importSession = {
      src: '', mime: '', widthPx: 0, heightPx: 0, fileName: null, pdf: null, imageId: null, initial: null,
      opacity: this.scene().floorplan?.opacity ?? 1,
    };
  };

  openImport = async (file: File, page = 1) => {
    if (!isSupportedFloorPlanFile(file)) {
      this.imageError = 'Unsupported file type. Use PNG, JPEG, SVG or PDF.';
      return;
    }
    if (this.drawing) this.cancelDraw();
    this.decoding = true;
    this.imageError = null;
    try {
      const decoded: DecodedFloorPlan = await decodeFloorPlanFile(file, { page });
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const current = this.scene().floorplan;
      // Another page of the same size starts from the current calibration
      const same = isPdf && current && this.pdfFile === file && current.widthPx === decoded.widthPx && current.heightPx === decoded.heightPx;
      this.importSession = {
        src: decoded.src, mime: decoded.mime, widthPx: decoded.widthPx, heightPx: decoded.heightPx,
        fileName: file.name,
        pdf: isPdf ? { file, page, pageCount: decoded.pageCount ?? 1 } : null,
        imageId: null,
        initial: same ? current : null,
        opacity: this.importSession?.opacity ?? current?.opacity ?? 1,
      };
    } catch (e) {
      this.imageError = e instanceof FloorPlanDecodeError ? e.message : 'Could not read this file.';
    } finally {
      this.decoding = false;
    }
  };

  /** Adjust image…: reopen the window on the current image, its rotation, origin and scale filled in. */
  adjustImage = () => {
    const { floorplan, image } = this.scene();
    if (!floorplan || !image) return;
    if (this.drawing) this.cancelDraw();
    this.importSession = {
      src: image.src, mime: image.mime, widthPx: floorplan.widthPx, heightPx: floorplan.heightPx,
      fileName: this.imageFileName, pdf: null, imageId: image.id, initial: floorplan, opacity: floorplan.opacity,
    };
  };

  closeImport = () => {
    this.importSession = null;
    this.imageError = null;
  };

  /** The window's opacity slider: kept on the session, applied with Create room. */
  setImportOpacity = (value: number) => {
    if (this.importSession) this.importSession.opacity = Math.min(1, Math.max(0.1, value));
  };

  /** Create room: the image placed by the frame and (unless kept) the outline, in one undo step. */
  applyImport = async (result: { frame: ImportFrame; outlineMeters: Vertex[] | null; walls?: WallMeters[]; opacity?: number }) => {
    const s = this.importSession;
    if (!s || !s.src) return;
    let placement = placementFromFrame(result.frame, s.imageId ?? crypto.randomUUID(), result.opacity ?? s.opacity ?? s.initial?.opacity ?? DEFAULT_FLOORPLAN_OPACITY);
    let vertices: Vertex[] | null = null;
    let walls: WallMeters[] = [];
    if (result.outlineMeters && result.outlineMeters.length >= 3) {
      let ring = normalizeCCW(result.outlineMeters);
      // The room lives at x, y >= 0: an outline reaching below the origin moves up, its image with it
      const dx = Math.max(0, -Math.min(...ring.map((p) => p[0])));
      const dy = Math.max(0, -Math.min(...ring.map((p) => p[1])));
      if (dx || dy) {
        ring = ring.map(([x, y]) => [x + dx, y + dy] as Vertex);
        placement = { ...placement, offsetX: placement.offsetX + dx, offsetY: placement.offsetY + dy };
      }
      walls = (result.walls ?? []).map((w) => ({ a: [w.a[0] + dx, w.a[1] + dy], b: [w.b[0] + dx, w.b[1] + dy], thickness: w.thickness }));
      const units = this.scene().units;
      const k = this.k;
      vertices = ring.map(([x, y]) => [Math.max(0, roundToUnit(x * k, units)), Math.max(0, roundToUnit(y * k, units))] as Vertex);
    }
    this.dirty = false;
    this.selectedIndex = -1;
    this.planSelected = false;
    // One synchronous task: the history records both edits as one step
    if (s.imageId) this.actions.setPlacement(placement);
    else this.actions.setPlacement(placement, { id: placement.imageId, mime: s.mime, src: s.src });
    if (vertices) this.actions.setOutline(vertices);
    // Interior walls become structures, floor to ceiling, in the same step
    if (walls.length) {
      const scene = this.scene();
      const base = defaultObject(scene.room, scene.units);
      const names = wallNames(scene.objects, walls.length);
      walls.forEach((w, i) => {
        this.actions.addObstacle(wallObject(w, this.k, scene.roomZ, names[i], base)).catch((e) => console.error('Failed to add wall:', e));
      });
    }
    if (!s.imageId) {
      this.imageFileName = s.fileName;
      this.pdfFile = s.pdf?.file ?? null;
      this.pdfPageCount = s.pdf && s.pdf.pageCount > 1 ? s.pdf.pageCount : 0;
      this.pdfPage = s.pdf?.page ?? 1;
    }
    this.importSession = null;
    await tick();
    this.canvas?.fitView();
  };

  removeImage = () => {
    this.planSelected = false;
    this.imageFileName = null;
    this.imageError = null;
    this.pdfFile = null;
    this.pdfPageCount = 0;
    this.actions.setPlacement(null);
  };

  setOffset = (axis: 'offsetX' | 'offsetY', displayValue: number) => {
    const floorplan = this.scene().floorplan;
    if (floorplan) this.actions.setPlacement({ ...floorplan, [axis]: displayValue / this.k });
  };

  onPlanPointerDown = (event: PointerEvent) => {
    // Another tool takes the press as a canvas press
    if (this.activeTool) return;
    const placement = this.placement;
    if (!placement || !this.planInteractive || event.button !== 0 || this.canvas?.isSpaceHeld()) return;
    // Inside the room its box takes the press (moves the room), unless the image is selected
    if (!this.planSelected && this.transformable && this.outlineEditable && this.canvas) {
      const [x, y] = this.canvas.pointerToRoom(event);
      if (pointInPolygon(this.draft, x, y)) return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.selectedIndex = -1;
    if (!this.planSelected) {
      this.planSelected = true;
      return;
    }
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    this.imageDrag = { startPointer: this.canvas!.pointerToRoom(event), startPlacement: { ...placement } };
  };

  onHostMove = (event: PointerEvent): boolean => {
    const canvas = this.canvas;
    if (this.marquee && canvas) {
      this.marquee = { ...this.marquee, b: canvas.pointerToRoom(event) };
      return true;
    }
    if (this.onMarkerDragMove(event)) return true;
    if (this.onWallShapeDragMove(event)) return true;
    if (this.onCeilingDragMove(event)) return true;
    const drag = this.imageDrag;
    if (!drag || !canvas) return false;
    const k = this.k;
    const p = canvas.pointerToRoom(event);
    const dx = (p[0] - drag.startPointer[0]) / k;
    const dy = (p[1] - drag.startPointer[1]) / k;
    // The plan's corner may sit at a negative offset, so snap without the >= 0 clamp
    const snapOffset = (meters: number) => canvas.snapValue(meters * k, event.altKey) / k;
    this.dragPlacement = {
      ...drag.startPlacement,
      offsetX: snapOffset(drag.startPlacement.offsetX + dx),
      offsetY: snapOffset(drag.startPlacement.offsetY + dy),
    };
    return true;
  };

  onHostPointerUp = () => {
    this.endMarquee();
    this.endMarkerDrag();
    this.endWallShapeDrag();
    this.endCeilingDrag();
    const moved = this.dragPlacement;
    this.imageDrag = null;
    if (moved) this.actions.setPlacement(moved);
    this.dragPlacement = null;
    this.endToolGesture();
  };

  /** A second finger landed mid-drag: drop the drag in flight without applying it. */
  cancelHostDrag = () => {
    this.marquee = null;
    this.markerDrag = null;
    this.wallShapeDrag = null;
    this.ceilingDrag = null;
    this.gridDrag = null;
    this.imageDrag = null;
    this.dragPlacement = null;
    this.endToolGesture();
  };

  handleUnitsChange = (event: Event) => this.setUnits((event.target as HTMLSelectElement).value as LengthUnit);

  /** Switch the project's units (the units selects; the floor plan import's scale units). */
  setUnits = async (next: LengthUnit) => {
    const units = this.scene().units;
    if (next === units) return;
    const factor = lengthFactor(units, next);
    if (this.drawing) this.cancelDraw();
    // The stored scene converts itself; an unsaved local edit follows along
    if (this.dirty) this.draft = this.draft.map(([x, y]) => [roundToUnit(x * factor, next), roundToUnit(y * factor, next)] as Vertex);
    // Keep the same area on screen rather than refitting: with no outline yet the
    // fit falls back to a one-unit square, a sudden zoom to one inch
    this.canvas?.scaleView(factor);
    await this.actions.changeUnits(next);
  };

  fmt = (v: number): string => displayDimension(v, this.scene().precision);
}
