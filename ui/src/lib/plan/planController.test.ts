import { describe, test, expect, vi } from 'vitest';
import { tick } from 'svelte';
import { PlanController, intoFirstQuadrant } from './planController.svelte';
import { resizeByHandle, rotateByDrag } from './shapeTransform';
import type { PlanActions, PlanScene } from './planActions';
import { DEFAULT_CEILING_LAYOUT } from '$lib/ceiling/ceilingLayout';
import { defaultProject, type CalcZone, type LampInstance, type SceneObject } from '$lib/types/project';
import { outlineSize, polygonArea, type Vertex } from '$lib/utils/roomGeometry';
import { get } from 'svelte/store';
import { pickMode } from '$lib/stores/pickMode';
import { clipboard, clearClipboard } from './clipboard';

// The harness defaults: a 6 x 4 m room with a single lamp and a single box obstacle.
const rect: Vertex[] = [[0, 0], [6, 0], [6, 4], [0, 4]];
const lamp = { id: 'lamp-1', name: 'Lamp 1', lamp_type: 'krcl_222', preset_id: 'beacon', scaling_factor: 1, enabled: true, x: 2, y: 2, z: 2.5, aimx: 2, aimy: 2, aimz: 0 } as LampInstance;
const box = { id: 'object-1', name: 'Desk', type: 'box', x: 1, y: 1, z: 0, width: 1, length: 1, height: 0.8, rotation: 0, enabled: true, reflectance: 0.5, transmittance: 0 } as unknown as SceneObject;

function makeScene(over: Partial<PlanScene> = {}): PlanScene {
  return {
    vertices: rect,
    units: 'meters',
    precision: 1,
    lamps: [lamp],
    objects: [box],
    zones: [],
    floorplan: null,
    image: null,
    roomZ: 2.7,
    fixtures: [],
    room: defaultProject().room,
    hidden: { lamps: new Set(), zones: new Set(), objects: new Set() },
    ceiling: DEFAULT_CEILING_LAYOUT,
    ...over,
  };
}

function makeActions(): PlanActions {
  return {
    setOutline: vi.fn(),
    setPlacement: vi.fn(),
    addObstacle: vi.fn(async () => 'object-2'),
    updateObstacle: vi.fn(),
    removeObstacle: vi.fn(),
    addLamp: vi.fn(async () => 'lamp-2'),
    addNewLamp: vi.fn(async () => 'lamp-2'),
    copyLamps: vi.fn(async () => ['lamp-2']),
    updateLamp: vi.fn(),
    removeLamp: vi.fn(),
    addZone: vi.fn(async () => 'zone-1'),
    updateZone: vi.fn(),
    removeZone: vi.fn(),
    copyZone: vi.fn(async () => 'zone-2'),
    changeUnits: vi.fn(),
    updateRoom: vi.fn(),
    setHidden: vi.fn(),
    updateCeiling: vi.fn(),
    addCeilingItem: vi.fn(() => 'ceiling-1'),
    updateCeilingItem: vi.fn(),
    removeCeilingItem: vi.fn(),
    copyCeilingItem: vi.fn(() => 'ceiling-2'),
    pasteLamps: vi.fn(async () => ['lamp-9']),
    pasteZone: vi.fn(async () => 'zone-9'),
    pasteCeilingItem: vi.fn(() => 'ceiling-9'),
  };
}

function make(over: Partial<PlanScene> = {}) {
  const actions = makeActions();
  const scene = makeScene(over);
  const ctl = new PlanController({ actions, scene: () => scene });
  return { ctl, actions };
}

/** Dispatch a keydown at `target` (or the document body) and hand it to the controller. */
function press(ctl: PlanController, key: string, target: HTMLElement = document.body, init: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  const handler = (e: Event) => ctl.onWindowKey(e as KeyboardEvent);
  target.addEventListener('keydown', handler);
  target.dispatchEvent(ev);
  target.removeEventListener('keydown', handler);
}

describe('PlanController', () => {
  test('commitDraft applies a valid outline with one setOutline call', () => {
    const { ctl, actions } = make();
    ctl.draft = [[0, 0], [8, 0], [8, 4], [0, 4]];
    ctl.commitDraft();
    expect(actions.setOutline).toHaveBeenCalledTimes(1);
    expect(actions.setOutline).toHaveBeenCalledWith([[0, 0], [8, 0], [8, 4], [0, 4]]);
    expect(ctl.dirty).toBe(false);
  });

  test('an invalid (self-crossing) outline is held back: dirty while editing vertices, snapped back from the box', () => {
    const { ctl, actions } = make();
    ctl.draft = [[0, 0], [6, 4], [6, 0], [0, 4]];
    ctl.commitDraft();
    expect(actions.setOutline).not.toHaveBeenCalled();
    expect(ctl.dirty).toBe(false);
    expect(ctl.draft).toEqual(rect);
    ctl.editCorners();
    ctl.draft = [[0, 0], [6, 4], [6, 0], [0, 4]];
    ctl.commitDraft();
    expect(actions.setOutline).not.toHaveBeenCalled();
    expect(ctl.dirty).toBe(true);
  });

  test('requestLeave proceeds at once when clean, and waits when dirty', () => {
    const { ctl } = make();
    const first = vi.fn();
    ctl.requestLeave(first);
    expect(first).toHaveBeenCalledTimes(1);
    expect(ctl.pendingLeave).toBeNull();

    ctl.editCorners();
    ctl.draft = [[0, 0], [6, 4], [6, 0], [0, 4]];
    ctl.commitDraft();
    const second = vi.fn();
    ctl.requestLeave(second);
    expect(second).not.toHaveBeenCalled();
    expect(ctl.pendingLeave).toBe(second);
  });

  test('resolveLeave keep-saved reverts the draft and proceeds; stay keeps it', () => {
    const { ctl } = make();
    const crossed: Vertex[] = [[0, 0], [6, 4], [6, 0], [0, 4]];
    ctl.editCorners();
    ctl.draft = crossed;
    ctl.commitDraft();

    const proceed = vi.fn();
    ctl.requestLeave(proceed);
    ctl.resolveLeave('stay');
    expect(proceed).not.toHaveBeenCalled();
    expect(ctl.pendingLeave).toBeNull();
    expect(ctl.dirty).toBe(true);
    expect(ctl.draft).toEqual(crossed);

    ctl.requestLeave(proceed);
    ctl.resolveLeave('keep-saved');
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(ctl.dirty).toBe(false);
    expect(ctl.draft).toEqual(rect);
  });

  test('setContext clears the selections of other contexts', () => {
    const { ctl } = make();
    ctl.setContext('obstacles');
    expect(ctl.context).toBe('obstacles');
    ctl.selectObstacle('object-1');
    expect(ctl.selectedId).toBe('object-1');
    ctl.setContext('lamps');
    expect(ctl.context).toBe('lamps');
    expect(ctl.selectedId).toBeNull();
    ctl.selectedLampIds = ['lamp-1'];
    ctl.setContext('view');
    expect(ctl.selectedLampIds).toEqual([]);
    expect(ctl.draft).toEqual([]);
  });

  test('ignores shortcut keys typed into a field', () => {
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    expect(ctl.activeTool).toBeNull();
    for (const tag of ['input', 'select', 'textarea'] as const) {
      const field = document.createElement(tag);
      document.body.appendChild(field);
      press(ctl, 'Delete', field);
      press(ctl, 'ArrowLeft', field);
      press(ctl, 'a', field);
      field.remove();
    }
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const inner = document.createElement('span');
    editable.appendChild(inner);
    document.body.appendChild(editable);
    press(ctl, 'Delete', inner);
    press(ctl, 'ArrowLeft', inner);
    press(ctl, 'a', inner);
    editable.remove();
    expect(actions.removeLamp).not.toHaveBeenCalled();
    expect(actions.updateLamp).not.toHaveBeenCalled();
    expect(ctl.activeTool).toBeNull();
    // The same keys outside a field do act
    press(ctl, 'a');
    expect(ctl.activeTool).toBe('aim');
    press(ctl, 'ArrowLeft');
    expect(actions.updateLamp).toHaveBeenCalledTimes(1);
    press(ctl, 'Delete');
    expect(actions.removeLamp).toHaveBeenCalledWith('lamp-1');
  });

  test('shortcut keys act only on the current context', () => {
    const { ctl, actions } = make();
    ctl.setContext('obstacles');
    ctl.selectedLampIds = ['lamp-1'];
    press(ctl, 'Delete');
    press(ctl, 'ArrowLeft');
    press(ctl, 'd', document.body, { ctrlKey: true });
    expect(actions.removeLamp).not.toHaveBeenCalled();
    expect(actions.updateLamp).not.toHaveBeenCalled();
    expect(actions.copyLamps).not.toHaveBeenCalled();
    // Non-editing contexts take no shortcuts at all
    ctl.setContext('ceiling');
    ctl.selectedLampIds = ['lamp-1'];
    press(ctl, 'Delete');
    expect(actions.removeLamp).not.toHaveBeenCalled();
    expect(actions.removeObstacle).not.toHaveBeenCalled();
  });
});

describe('a new scene (project opened or New)', () => {
  test('resetForNewScene drops an invalid draft, selection, prompts and hover, shows the new outline and asks for a fit', () => {
    const actions = makeActions();
    let scene = makeScene();
    const ctl = new PlanController({ actions, scene: () => scene });
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    ctl.setContext('outline');
    ctl.draft = [[0, 0], [6, 4], [6, 0], [0, 4]];
    ctl.dirty = true;
    ctl.pendingLeave = () => {};
    ctl.hoverItem('lamps', 'lamp-1', true);
    const fits = ctl.fitRequest;
    const tri: Vertex[] = [[0, 0], [10, 0], [10, 8]];
    scene = makeScene({ vertices: tri });
    ctl.resetForNewScene();
    expect(ctl.draft).toEqual(tri);
    expect(ctl.dirty).toBe(false);
    expect(ctl.pendingLeave).toBeNull();
    expect(ctl.selectedLampIds).toEqual([]);
    expect(ctl.selectedId).toBeNull();
    expect(ctl.selectedZoneId).toBeNull();
    expect(ctl.hoveredItem).toBeNull();
    expect(ctl.fitRequest).toBe(fits + 1);
  });

  test('resetForNewScene clears a selection held in another context', () => {
    const { ctl } = make();
    ctl.setContext('obstacles');
    ctl.selectObstacle('object-1');
    expect(ctl.selectedId).toBe('object-1');
    ctl.resetForNewScene();
    expect(ctl.selectedId).toBeNull();
    expect(ctl.draft).toEqual([]);
  });
});

describe('row hover', () => {
  test('hovering a row sets the hovered item; leaving it clears it; another row leaving does not', () => {
    const { ctl } = make();
    ctl.hoverItem('zones', 'zone-1', true);
    expect(ctl.hoveredItem).toEqual({ kind: 'zones', id: 'zone-1' });
    ctl.hoverItem('lamps', 'lamp-1', false);
    expect(ctl.hoveredItem).toEqual({ kind: 'zones', id: 'zone-1' });
    ctl.hoverItem('zones', 'zone-1', false);
    expect(ctl.hoveredItem).toBeNull();
  });

  test('switching context clears the hover (the row is gone without a mouseleave)', () => {
    const { ctl } = make();
    ctl.hoverItem('objects', 'object-1', true);
    ctl.setContext('lamps');
    expect(ctl.hoveredItem).toBeNull();
  });
});

describe('flows that need the 2D canvas', () => {
  function fakeCanvas() {
    return { startDraw: vi.fn(), cancelDraw: vi.fn(), focus: vi.fn(), removeVertex: vi.fn() } as any;
  }

  test('with the canvas away, a flow asks for it and runs once it is there', async () => {
    const flows: [string, (c: PlanController) => void, string][] = [
      ['Draw new outline', (c) => c.requestNewOutline(), 'startDraw'],
      ['structure draw', (c) => c.startObstacleDraw(), 'startDraw'],
      ['zone draw', (c) => c.startZoneDraw('plane'), 'startDraw'],
      ['placing', (c) => c.setPlacing(true), 'focus'],
      ['remove corner', (c) => c.removeVertex(1), 'removeVertex'],
    ];
    for (const [name, run, method] of flows) {
      const { ctl } = make();
      const onNeedCanvas = vi.fn();
      ctl.onNeedCanvas = onNeedCanvas;
      run(ctl);
      expect(onNeedCanvas, name).toHaveBeenCalledTimes(1);
      const canvas = fakeCanvas();
      ctl.canvas = canvas;
      await tick();
      expect(canvas[method], name).toHaveBeenCalledTimes(1);
      // It runs once, not again on a later canvas
      const again = fakeCanvas();
      ctl.canvas = null;
      ctl.canvas = again;
      await tick();
      expect(again[method], name).not.toHaveBeenCalled();
    }
  });

  test('with the canvas there, a flow runs at once without asking', () => {
    const { ctl } = make();
    const onNeedCanvas = vi.fn();
    ctl.onNeedCanvas = onNeedCanvas;
    const canvas = fakeCanvas();
    ctl.canvas = canvas;
    ctl.requestNewOutline();
    expect(canvas.startDraw).toHaveBeenCalledTimes(1);
    expect(onNeedCanvas).not.toHaveBeenCalled();
  });

  test('a request whose canvas never came is dropped, not run much later', async () => {
    const { ctl } = make();
    ctl.onNeedCanvas = vi.fn();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    ctl.requestNewOutline();
    now.mockReturnValue(5000);
    const canvas = fakeCanvas();
    ctl.canvas = canvas;
    await tick();
    expect(canvas.startDraw).not.toHaveBeenCalled();
    now.mockRestore();
  });

  describe('surfaces', () => {
    test('] steps plan view -> wall:0 and wraps; there is no ceiling view', () => {
      const { ctl } = make();
      expect(ctl.surface).toBe('floor');
      expect(ctl.surfaces).toEqual(['floor', 'wall:0', 'wall:1', 'wall:2', 'wall:3']);
      press(ctl, ']');
      expect(ctl.surface).toBe('wall:0');
      for (let i = 0; i < 4; i++) press(ctl, ']');
      expect(ctl.surface).toBe('floor');
    });

    test('the ceiling shows on the plan view outside the ceiling designer', () => {
      const { ctl } = make();
      ctl.setSurface('wall:1');
      ctl.setSurface('ceiling');
      expect(ctl.surface).toBe('floor');
      ctl.surface = 'ceiling';
      expect(ctl.surface).toBe('floor');
    });

    test('[ from floor goes to the last wall', () => {
      const { ctl } = make();
      press(ctl, '[');
      expect(ctl.surface).toBe('wall:3');
    });

    test('surface keys are ignored while typing', () => {
      const { ctl } = make();
      const input = document.createElement('input');
      document.body.appendChild(input);
      press(ctl, ']', input);
      input.remove();
      expect(ctl.surface).toBe('floor');
    });

    test('selecting a wall plane switches the surface to its wall', () => {
      const zone = { id: 'z1', type: 'plane', name: 'Wall plane', surface: 'wall:2', isStandard: false } as unknown as CalcZone;
      const { ctl } = make({ zones: [zone] });
      ctl.selectZone('z1');
      expect(ctl.surface).toBe('wall:2');
      expect(ctl.selectedZoneId).toBe('z1');
    });

    test('changing surface clears the selection', () => {
      const { ctl } = make();
      ctl.selectedZoneId = 'z1';
      ctl.setSurface('wall:0');
      expect(ctl.selectedZoneId).toBeNull();
    });

    test('ceiling context sets the ceiling surface and leaving returns to floor', () => {
      const { ctl } = make();
      ctl.setContext('ceiling');
      expect(ctl.surface).toBe('ceiling');
      ctl.setContext('zones');
      expect(ctl.surface).toBe('floor');
    });

    test('leaving the ceiling context keeps a surface the user picked', () => {
      const { ctl } = make();
      ctl.setContext('ceiling');
      ctl.setSurface('wall:1');
      ctl.setContext('zones');
      expect(ctl.surface).toBe('wall:1');
    });

    test('surface falls back to floor when its wall disappears', () => {
      const scene = makeScene();
      const ctl = new PlanController({ actions: makeActions(), scene: () => scene });
      ctl.setSurface('wall:3');
      expect(ctl.surface).toBe('wall:3');
      expect(ctl.wallSeg).not.toBeNull();
      scene.vertices = [[0, 0], [6, 0], [3, 4]];
      expect(ctl.surface).toBe('floor');
      expect(ctl.wallSeg).toBeNull();
    });
  });

  describe('keys on a wall', () => {
    test('floor shortcuts do nothing while a wall shows: a selected lamp is not nudged, copied or deleted', () => {
      const { ctl, actions } = make();
      ctl.setContext('lamps');
      // Control: on the floor, an arrow nudges the selected lamp
      ctl.selectLamp('lamp-1');
      press(ctl, 'ArrowLeft');
      expect(actions.updateLamp).toHaveBeenCalledTimes(1);
      vi.mocked(actions.updateLamp).mockClear();
      ctl.setSurface('wall:0');
      ctl.selectLamp('lamp-1');
      press(ctl, 'ArrowLeft');
      press(ctl, 'Delete');
      press(ctl, 'd', document.body, { ctrlKey: true });
      expect(actions.updateLamp).not.toHaveBeenCalled();
      expect(actions.removeLamp).not.toHaveBeenCalled();
      expect(actions.copyLamps).not.toHaveBeenCalled();
      // [ and ] still step surfaces
      press(ctl, ']');
      expect(ctl.surface).toBe('wall:1');
    });

    test('a selected structure is not nudged or deleted on a wall', () => {
      const { ctl, actions } = make();
      ctl.setContext('obstacles');
      ctl.setSurface('wall:0');
      ctl.selectObstacle('object-1');
      press(ctl, 'ArrowUp');
      press(ctl, 'Delete');
      expect(actions.updateObstacle).not.toHaveBeenCalled();
      expect(actions.removeObstacle).not.toHaveBeenCalled();
    });
  });
});

describe('planes on surfaces', () => {
  const fakeCanvas = () => ({ startDraw: vi.fn(), cancelDraw: vi.fn(), focus: vi.fn(), isDragging: () => false }) as any;
  // Wall 1 of the 6 x 4 room runs (6, 0) -> (6, 4): length 4. Seen from inside, canvas x = 4 - along.
  const wholeWall = { id: 'zw', type: 'plane', name: 'Wall plane', surface: 'wall:1', fit_room: true, normal_offset: 0, flip: false, isStandard: false } as unknown as CalcZone;
  const drawn = { ...wholeWall, fit_room: false, wall_vertices: [[0.5, 0.5], [2, 0.5], [2, 2]] } as unknown as CalcZone;
  const asSet = (vs: number[][]) => new Set(vs.map(([a, b]) => `${Math.round(a * 1e6) / 1e6},${Math.round(b * 1e6) / 1e6}`));

  test('drawing on wall:1 sets wall_vertices in wall coordinates and clears fit_room', async () => {
    const { ctl, actions } = make({ zones: [wholeWall] });
    ctl.setContext('zones');
    ctl.selectZone('zw');
    expect(ctl.surface).toBe('wall:1');
    ctl.canvas = fakeCanvas();
    ctl.startZoneDraw('plane');
    expect(ctl.canvas!.startDraw).toHaveBeenCalled();
    // Canvas corners (x, up); along = 4 - x
    ctl.draft = [[1, 0.5], [3, 0.5], [3, 2]];
    await ctl.onDrawEnd(true);
    expect(actions.addZone).not.toHaveBeenCalled();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    const [id, partial] = vi.mocked(actions.updateZone).mock.calls[0];
    expect(id).toBe('zw');
    expect(partial.fit_room).toBe(false);
    expect(asSet(partial.wall_vertices!)).toEqual(asSet([[3, 0.5], [1, 0.5], [1, 2]]));
    expect(partial).not.toHaveProperty('vertices');
  });

  test('drawing on a wall with no plane selected adds a plane on that wall', async () => {
    const { ctl, actions } = make();
    ctl.setContext('zones');
    ctl.setSurface('wall:1');
    ctl.canvas = fakeCanvas();
    ctl.startZoneDraw('plane');
    ctl.draft = [[1, 0.5], [3, 0.5], [3, 2]];
    await ctl.onDrawEnd(true);
    const [kind, geometry] = vi.mocked(actions.addZone).mock.calls[0];
    expect(kind).toBe('plane');
    expect(geometry).toMatchObject({ surface: 'wall:1', fit_room: false, normal_offset: 0, flip: false });
    expect(asSet(geometry.wall_vertices!)).toEqual(asSet([[3, 0.5], [1, 0.5], [1, 2]]));
  });

  test('a ceiling plane selected opens on the plan view, and a redraw keeps it on the ceiling', async () => {
    const ceilPlane = { id: 'zc', type: 'plane', name: 'C', surface: 'ceiling', height: 2.7, direction: -1, fit_room: false, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
    const { ctl, actions } = make({ zones: [ceilPlane] });
    ctl.setContext('zones');
    ctl.setSurface('wall:0');
    ctl.selectZone('zc');
    expect(ctl.surface).toBe('floor');
    expect(ctl.selectedFootprint?.id).toBe('zc');
    ctl.canvas = fakeCanvas();
    ctl.startZoneDraw('plane');
    ctl.draft = [[1, 1], [3, 1], [2, 3]];
    await ctl.onDrawEnd(true);
    expect(actions.addZone).not.toHaveBeenCalled();
    const [id, partial] = vi.mocked(actions.updateZone).mock.calls[0];
    expect(id).toBe('zc');
    expect(partial).not.toHaveProperty('surface');
    expect(partial).not.toHaveProperty('height');
  });

  test("dragging a wall plane's corner on its wall updates wall_vertices", () => {
    const { ctl, actions } = make({ zones: [drawn] });
    ctl.setContext('zones');
    ctl.selectZone('zw');
    expect(ctl.surface).toBe('wall:1');
    // The stored outline, on the mirrored canvas
    expect(asSet(ctl.draft)).toEqual(asSet([[3.5, 0.5], [2, 0.5], [2, 2]]));
    expect(asSet(ctl.source)).toEqual(asSet(ctl.draft));
    ctl.draft = ctl.draft.map(([x, y]) => (x === 3.5 ? [3, y] : [x, y]));
    ctl.commitDraft();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    const [id, partial] = vi.mocked(actions.updateZone).mock.calls[0];
    expect(id).toBe('zw');
    expect(asSet(partial.wall_vertices!)).toEqual(asSet([[1, 0.5], [2, 0.5], [2, 2]]));
    expect(partial.fit_room).toBe(false);
  });

  test("a whole-wall plane's draft is the wall face", () => {
    const { ctl } = make({ zones: [wholeWall] });
    ctl.setContext('zones');
    ctl.selectZone('zw');
    expect(asSet(ctl.draft)).toEqual(asSet([[0, 0], [4, 0], [4, 2.7], [0, 2.7]]));
  });

  test('the floor view lists wall planes as lines along their wall', () => {
    const { ctl } = make({ zones: [drawn] });
    ctl.setContext('zones');
    expect(ctl.wallPlaneLines).toHaveLength(1);
    const l = ctl.wallPlaneLines[0];
    expect([l.x1, l.y1, l.x2, l.y2].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([6, 0.5, 6, 2]);
  });

  test('the plan view shows the floor and ceiling planes; a wall only its own', () => {
    const floorPlane = { id: 'zf', type: 'plane', name: 'F', surface: 'floor', height: 1, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
    const ceilPlane = { id: 'zc', type: 'plane', name: 'C', surface: 'ceiling', height: 2.7, direction: -1, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
    const { ctl } = make({ zones: [floorPlane, ceilPlane, drawn] });
    ctl.setContext('zones');
    expect(ctl.surfaceZones.map((z) => z.id)).toEqual(['zf', 'zc']);
    ctl.setSurface('wall:1');
    expect(ctl.wallView!.planes.map((p) => p.id)).toEqual(['zw']);
  });

  test('drawing on the floor adds a plane at eye height', async () => {
    const { ctl, actions } = make();
    ctl.setContext('zones');
    ctl.canvas = fakeCanvas();
    ctl.startZoneDraw('plane');
    ctl.draft = [[1, 1], [3, 1], [2, 3]];
    await ctl.onDrawEnd(true);
    const [, geometry] = vi.mocked(actions.addZone).mock.calls[0];
    expect(geometry).toMatchObject({ surface: 'floor', height: 1.8, fit_room: false });
  });

  test('Edit vertices is offered for a selected plane or volume whose outline the canvas shows', () => {
    const floorPlane = { id: 'zf', type: 'plane', name: 'F', surface: 'floor', height: 1, fit_room: false, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
    const ceilPlane = { ...floorPlane, id: 'zc', surface: 'ceiling', height: 2.7, direction: -1 } as unknown as CalcZone;
    const vol = { id: 'zv', type: 'volume', name: 'V', fit_room: false, x_min: 1, x_max: 3, y_min: 1, y_max: 3, z_min: 0, z_max: 2, isStandard: false } as unknown as CalcZone;
    const pt = { id: 'zp', type: 'point', name: 'P', x: 1, y: 1, z: 1, isStandard: false } as unknown as CalcZone;
    const { ctl } = make({ zones: [floorPlane, ceilPlane, vol, pt, drawn] });
    ctl.setContext('zones');
    expect(ctl.zoneCornersEditable).toBe(false);
    for (const id of ['zf', 'zc', 'zv', 'zw']) {
      ctl.selectZone(id);
      expect(ctl.zoneCornersEditable).toBe(true);
    }
    expect(ctl.surface).toBe('wall:1');
    ctl.selectZone('zp');
    expect(ctl.zoneCornersEditable).toBe(false);
  });

  test('a zone is selected in select mode; Edit vertices stays on through edits until Esc; a zone with no outline has no box', () => {
    const floorPlane = { id: 'zf', type: 'plane', name: 'F', surface: 'floor', height: 1, fit_room: false, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
    const pt = { id: 'zp', type: 'point', name: 'P', x: 1, y: 1, z: 1, isStandard: false } as unknown as CalcZone;
    const { ctl, actions } = make({ zones: [floorPlane, pt] });
    ctl.setContext('zones');
    ctl.canvas = fakeCanvas();
    ctl.selectZone('zf');
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.transformable).toBe(true);
    ctl.editZoneCorners('zf');
    expect(ctl.shapeMode).toBe('corners');
    expect(ctl.transformable).toBe(false);
    ctl.draft = [[0, 0], [3, 0], [3, 2], [0, 2]];
    ctl.onCanvasEdit();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(vi.mocked(actions.updateZone).mock.calls[0][1]).toMatchObject({ fit_room: false });
    expect(ctl.shapeMode).toBe('corners');
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.selectedZoneId).toBe('zf');
    ctl.editZoneCorners('zf');
    ctl.selectZone('zp');
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.transformable).toBe(false);
  });

  test('a zone turned by the box keeps no yaw: its corners take the turn', () => {
    const floorPlane = { id: 'zf', type: 'plane', name: 'F', surface: 'floor', height: 1, fit_room: false, x1: 1, x2: 5, y1: 1, y2: 3, isStandard: false } as unknown as CalcZone;
    const { ctl, actions } = make({ zones: [floorPlane] });
    ctl.setContext('zones');
    ctl.canvas = fakeCanvas();
    ctl.selectZone('zf');
    ctl.rotateSelected90();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(ctl.draftYaw).toBe(0);
  });

  test('an orphaned wall plane is drawn on no wall and opens on Floor', () => {
    const orphan = { ...drawn, wall_orphan: true } as CalcZone;
    const { ctl } = make({ zones: [orphan] });
    ctl.setContext('zones');
    expect(ctl.wallPlaneLines).toEqual([]);
    ctl.setSurface('wall:1');
    expect(ctl.wallView!.planes).toEqual([]);
    ctl.selectZone('zw');
    expect(ctl.surface).toBe('floor');
    expect(ctl.selectedWallPlane).toBeNull();
  });

  test('Delete and Ctrl+D act on a plane selected on its wall; arrows do nothing', async () => {
    const { ctl, actions } = make({ zones: [drawn] });
    ctl.setContext('zones');
    ctl.canvas = { ...fakeCanvas(), nudge: vi.fn() };
    ctl.selectZone('zw');
    expect(ctl.onWall).toBe(true);
    press(ctl, 'ArrowLeft');
    expect(actions.updateZone).not.toHaveBeenCalled();
    expect(ctl.canvas!.nudge).not.toHaveBeenCalled();
    press(ctl, 'd', document.body, { ctrlKey: true });
    await tick();
    expect(actions.copyZone).toHaveBeenCalledWith('zw', expect.any(Number), expect.any(Number));
    ctl.selectZone('zw');
    press(ctl, 'Delete');
    expect(actions.removeZone).toHaveBeenCalledWith('zw');
  });

  test('on a wall, Delete does nothing without a plane of that wall selected', () => {
    const { ctl, actions } = make({ zones: [drawn] });
    ctl.setContext('zones');
    ctl.selectZone('zw');
    // Another wall: the selection is dropped, and nothing is deleted
    ctl.setSurface('wall:0');
    press(ctl, 'Delete');
    press(ctl, 'd', document.body, { ctrlKey: true });
    expect(actions.removeZone).not.toHaveBeenCalled();
    expect(actions.copyZone).not.toHaveBeenCalled();
    // Lamps context on the plane's wall: still inert
    ctl.setContext('lamps');
    ctl.setSurface('wall:1');
    ctl.selectLamp('lamp-1');
    press(ctl, 'Delete');
    expect(actions.removeLamp).not.toHaveBeenCalled();
  });
});

describe('editing in a wall view', () => {
  const canvas = () => ({ pointerToRoom: (e: any) => [e.clientX, e.clientY], snapValue: (v: number) => v, isSpaceHeld: () => false }) as any;
  const ptr = (x: number, y: number) => ({ button: 0, shiftKey: false, altKey: false, clientX: x, clientY: y, pointerId: 1, currentTarget: {}, preventDefault() {}, stopPropagation() {} }) as any;

  test('dragging a projected lamp on wall:0 in Lamps context calls updateLamp with the unprojected move', () => {
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.setSurface('wall:0');
    ctl.canvas = canvas();
    // lamp at along 2, up 2.5: canvas (6 - 2, 2.5) = (4, 2.5)
    ctl.onMarkerPointerDown(ptr(4, 2.5), 'lamp-1', 'body');
    // dragging right on the canvas is toward the wall's first vertex: along decreases
    ctl.onMarkerDragMove(ptr(5, 2));
    ctl.endMarkerDrag();
    expect(actions.updateLamp).toHaveBeenCalledTimes(1);
    const [id, move] = vi.mocked(actions.updateLamp).mock.calls[0];
    expect(id).toBe('lamp-1');
    expect(move.x).toBeCloseTo(1);
    expect(move.y).toBeCloseTo(2);
    expect(move.z).toBeCloseTo(2);
    // Its aim point goes with it
    expect(move.aimx).toBeCloseTo(1);
    expect(move.aimy).toBeCloseTo(2);
    expect(move.aimz).toBeCloseTo(-0.5);
  });

  test('a lamp has no aim handle in a wall view', () => {
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.setSurface('wall:0');
    ctl.canvas = canvas();
    ctl.activeTool = 'aim';
    ctl.onMarkerPointerDown(ptr(4, 2.5), 'lamp-1', 'body');
    ctl.onMarkerDragMove(ptr(5, 2.5));
    ctl.endMarkerDrag();
    expect(vi.mocked(actions.updateLamp).mock.calls[0][1]).toHaveProperty('x');
  });

  test('dragging a structure near the wall calls updateObstacle with the unprojected move', () => {
    const { ctl, actions } = make({ objects: [{ ...box, shape: 'box', yaw: 0 } as unknown as SceneObject] });
    ctl.setContext('obstacles');
    ctl.setSurface('wall:0');
    ctl.canvas = canvas();
    ctl.onWallShapeDown('object-1', ptr(1, 0.4));
    ctl.onHostMove(ptr(0.5, 0.9));
    ctl.onHostPointerUp();
    expect(actions.updateObstacle).toHaveBeenCalledTimes(1);
    const [id, move] = vi.mocked(actions.updateObstacle).mock.calls[0];
    expect(id).toBe('object-1');
    // left on the canvas is away from the first vertex: along increases
    expect(move.x).toBeCloseTo(1.5);
    expect(move.y).toBeCloseTo(1);
    expect(move.z).toBeCloseTo(0.5);
  });

  test('on wall:1 in Obstacles, onWallShapeDown leaves the draft empty', () => {
    const near = { ...box, shape: 'box', yaw: 0, x: 5.6, y: 2 } as unknown as SceneObject;
    const { ctl } = make({ objects: [near] });
    ctl.setContext('obstacles');
    ctl.setSurface('wall:1');
    ctl.canvas = canvas();
    ctl.onWallShapeDown('object-1', ptr(2, 0.4));
    expect(ctl.selectedId).toBe('object-1');
    expect(ctl.draft).toEqual([]);
    // Picked from its row too
    ctl.selectObstacle(null);
    ctl.selectObstacle('object-1');
    expect(ctl.draft).toEqual([]);
  });

  test('a ceiling keep-out picked while a wall shows puts no floor polygon on the wall canvas', () => {
    const { ctl } = make({ ceiling: { ...DEFAULT_CEILING_LAYOUT, items: [{ id: 'k1', kind: 'keep', name: 'Keep', vertices: [[1, 1], [2, 1], [2, 2]] }] } as any });
    ctl.setContext('ceiling');
    ctl.setSurface('wall:0');
    ctl.selectCeilingItem('k1');
    expect(ctl.draft).toEqual([]);
  });

  test('a structure far from the wall is not draggable', () => {
    const far = { ...box, shape: 'box', yaw: 0, id: 'object-9', y: 3.6 } as unknown as SceneObject;
    const { ctl, actions } = make({ objects: [far] });
    ctl.setContext('obstacles');
    ctl.setSurface('wall:0');
    ctl.canvas = canvas();
    expect(ctl.wallView!.shapes[0].inert).toBe(true);
    ctl.onWallShapeDown('object-9', ptr(1, 0.4));
    ctl.onHostMove(ptr(0.5, 0.9));
    ctl.onHostPointerUp();
    expect(actions.updateObstacle).not.toHaveBeenCalled();
  });
});

describe('picking from a view in the summary', () => {
  const plane = { id: 'zf', type: 'plane', name: 'Floor plane', ref_surface: 'xy', surface: 'floor', height: 1, x1: 0, x2: 6, y1: 0, y2: 4, isStandard: false } as unknown as CalcZone;
  function setup() {
    const r = make({ zones: [plane] });
    r.ctl.setContext('view');
    return r;
  }

  test('a click selects what is under it; again steps to the next thing there, then lets go', () => {
    const { ctl, actions } = setup();
    const hits = [{ type: 'zone' as const, id: 'zf' }, { type: 'lamp' as const, id: 'lamp-1' }];
    ctl.viewPick(hits);
    expect(ctl.viewSelection).toEqual({ type: 'lamp', id: 'lamp-1' });
    expect(ctl.selectedLampIds).toEqual(['lamp-1']);
    ctl.viewPick(hits);
    expect(ctl.viewSelection).toEqual({ type: 'zone', id: 'zf' });
    expect(ctl.selectedLampIds).toEqual([]);
    ctl.viewPick(hits);
    expect(ctl.viewSelection).toBeNull();
    // Selecting changes nothing in the project
    expect(actions.updateLamp).not.toHaveBeenCalled();
    expect(actions.updateZone).not.toHaveBeenCalled();
  });

  test('the pointer lights what the next click would select, with its place among what lies there', () => {
    const { ctl } = setup();
    const hits = [{ type: 'zone' as const, id: 'zf' }, { type: 'lamp' as const, id: 'lamp-1' }];
    ctl.setViewHover(hits);
    expect(ctl.viewHover).toEqual({ hit: { type: 'lamp', id: 'lamp-1' }, index: 0, count: 2 });
    expect(ctl.hoveredItem).toEqual({ kind: 'lamps', id: 'lamp-1' });
    ctl.viewPick(hits);
    expect(ctl.viewHover).toEqual({ hit: { type: 'zone', id: 'zf' }, index: 1, count: 2 });
    ctl.setViewHover([]);
    expect(ctl.viewHover).toBeNull();
    expect(ctl.hoveredItem).toBeNull();
  });

  test('a click on empty space, Escape, or leaving the summary lets go', () => {
    const { ctl } = setup();
    const hits = [{ type: 'lamp' as const, id: 'lamp-1' }];
    ctl.viewPick(hits);
    ctl.viewPick([]);
    expect(ctl.viewSelection).toBeNull();
    ctl.viewPick(hits);
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.viewSelection).toBeNull();
    expect(ctl.onEscapeKey()).toBe(false);
    ctl.viewPick(hits);
    ctl.setContext('zones');
    expect(ctl.selectedLampIds).toEqual([]);
  });

  test('outside the summary a view pick does nothing', () => {
    const { ctl } = make();
    ctl.setContext('lamps');
    ctl.viewPick([{ type: 'lamp', id: 'lamp-1' }]);
    expect(ctl.selectedLampIds).toEqual([]);
    expect(ctl.viewHitsAt(2, 2, 0.2)).toEqual([]);
  });

  test('on a 2D wall view: the lamp where it is drawn on that wall', () => {
    const { ctl } = setup();
    ctl.setSurface('wall:0');
    // wall:0 runs (0,0) to (6,0): the lamp at (2, 2, 2.5) is drawn at canvas (6 - 2, 2.5)
    expect(ctl.viewHitsAt(4, 2.5, 0.1)).toEqual([{ type: 'lamp', id: 'lamp-1' }]);
    expect(ctl.viewHitsAt(1, 1, 0.1)).toEqual([]);
  });

  test('on the 2D floor view: a lamp within reach, and the zones whose outline holds the point', () => {
    const { ctl } = setup();
    // The lamp is at (2, 2); the plane covers the room
    expect(ctl.viewHitsAt(2.05, 2, 0.1)).toEqual([{ type: 'lamp', id: 'lamp-1' }, { type: 'zone', id: 'zf' }]);
    expect(ctl.viewHitsAt(5, 1, 0.1)).toEqual([{ type: 'zone', id: 'zf' }]);
    expect(ctl.viewHitsAt(7, 1, 0.1)).toEqual([]);
  });
});

describe('Place and Aim on the plan', () => {
  const canvas = () => ({ pointerToRoom: (e: any) => [e.clientX, e.clientY], snapValue: (v: number) => v, isSpaceHeld: () => false, focus() {} }) as any;
  const click = (x: number, y: number) => ({ button: 0, altKey: false, clientX: x, clientY: y }) as any;
  const point = { id: 'p1', type: 'point', name: 'Point', x: 3, y: 1.2, z: 1, aim_x: 3, aim_y: 1.2, aim_z: 2, isStandard: false } as unknown as CalcZone;
  function setup() {
    const r = make({ zones: [point] });
    r.ctl.setContext('zones');
    r.ctl.selectZone('p1');
    r.ctl.canvas = canvas();
    return r;
  }

  test('on the floor a click sets x and y and keeps z, the aim point going with it', () => {
    const { ctl, actions } = setup();
    ctl.syncPointPick({ type: 'point_position' });
    expect(ctl.pointPick).toBe('point_position');
    expect(ctl.tool).toBe('custom');
    ctl.onCustomClick(click(4.5, 2.25));
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 4.5, y: 2.25, z: 1, aim_x: 4.5, aim_y: 2.25, aim_z: 2 });
    expect(ctl.pointPick).toBeNull();
    expect(ctl.tool).toBe('edit');
  });

  test('Aim on the floor sets aim_x and aim_y and keeps aim_z', () => {
    const { ctl, actions } = setup();
    ctl.syncPointPick({ type: 'aim_point' });
    ctl.onCustomClick(click(1, 3));
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { aim_x: 1, aim_y: 3 });
  });

  test('on wall:0 a click sets the position from (along, up) at the current depth', () => {
    const { ctl, actions } = setup();
    ctl.setSurface('wall:0');
    ctl.selectZone('p1');
    ctl.canvas = canvas();
    ctl.syncPointPick({ type: 'point_position' });
    // canvas x = length - along: (4, 1.5) is along 2, up 1.5; depth from the wall is y = 1.2
    ctl.onCustomClick(click(4, 1.5));
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 2, y: 1.2, z: 1.5, aim_x: 2, aim_y: 1.2, aim_z: 2.5 });
  });

  test('on wall:1 the mirrored canvas gives the right world point, and Aim keeps its own depth', () => {
    const { ctl, actions } = setup();
    ctl.setSurface('wall:1');
    ctl.selectZone('p1');
    ctl.canvas = canvas();
    ctl.syncPointPick({ type: 'point_position' });
    // wall:1 runs (6,0) to (6,4); canvas (1.5, 2) is along 4 - 1.5 = 2.5, up 2; depth is 6 - 3 = 3
    ctl.onCustomClick(click(1.5, 2));
    expect(actions.updateZone).toHaveBeenLastCalledWith('p1', { x: 3, y: 2.5, z: 2, aim_x: 3, aim_y: 2.5, aim_z: 3 });
    ctl.syncPointPick({ type: 'aim_point' });
    ctl.onCustomClick(click(3, 0.5));
    expect(actions.updateZone).toHaveBeenLastCalledWith('p1', { aim_x: 3, aim_y: 1, aim_z: 0.5 });
  });

  test('Escape cancels the pick and the request, without an update', () => {
    const { ctl, actions } = setup();
    pickMode.set({ type: 'point_position' });
    ctl.syncPointPick(get(pickMode));
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.pointPick).toBeNull();
    expect(get(pickMode)).toBeNull();
    expect(actions.updateZone).not.toHaveBeenCalled();
  });

  describe('a lamp Position or Aim pick from the lamp editor', () => {
    // The harness lamp stands at (2, 2, 2.5), aimed straight down at (2, 2, 0)
    function lampSetup(over: Partial<LampInstance> = {}) {
      const r = make({ lamps: [{ ...lamp, ...over }] });
      r.ctl.canvas = canvas();
      return r;
    }

    test('on the floor a click moves x and y, keeps z, the aim point going with it, in one update', () => {
      const { ctl, actions } = lampSetup({ aimx: 3, aimy: 2.5 });
      ctl.syncPointPick({ type: 'lamp_position', lampId: 'lamp-1' });
      expect(ctl.pointPick).toBe('lamp_position');
      expect(ctl.tool).toBe('custom');
      ctl.onCustomClick(click(4, 1));
      expect(actions.updateLamp).toHaveBeenCalledTimes(1);
      expect(actions.updateLamp).toHaveBeenCalledWith('lamp-1', { x: 4, y: 1, z: lamp.z, aimx: 5, aimy: 1.5, aimz: 0 });
      expect(ctl.pointPick).toBeNull();
      expect(ctl.tool).toBe('edit');
    });

    test('Aim on the floor sets aimx and aimy and keeps aimz', () => {
      const { ctl, actions } = lampSetup();
      ctl.syncPointPick({ type: 'lamp_aim', lampId: 'lamp-1' });
      ctl.onCustomClick(click(5, 3));
      expect(actions.updateLamp).toHaveBeenCalledWith('lamp-1', { aimx: 5, aimy: 3 });
    });

    test('on wall:0 a click sets (along, up) at the lamp\'s depth; Aim keeps its own depth', () => {
      const { ctl, actions } = lampSetup();
      ctl.setSurface('wall:0');
      ctl.canvas = canvas();
      ctl.syncPointPick({ type: 'lamp_position', lampId: 'lamp-1' });
      // canvas (3, 2) is along 3, up 2; the lamp is 2 in from the wall; its aim point goes with it
      ctl.onCustomClick(click(3, 2));
      expect(actions.updateLamp).toHaveBeenLastCalledWith('lamp-1', { x: 3, y: 2, z: 2, aimx: 3, aimy: 2, aimz: -0.5 });
      ctl.syncPointPick({ type: 'lamp_aim', lampId: 'lamp-1' });
      // canvas (1, 0.5) is along 5, up 0.5; the aim point is 2 in from the wall
      ctl.onCustomClick(click(1, 0.5));
      expect(actions.updateLamp).toHaveBeenLastCalledWith('lamp-1', { aimx: 5, aimy: 2, aimz: 0.5 });
    });

    test('a lamp stuck to the wall showing stays on it, clamped to its length', () => {
      const { ctl, actions } = lampSetup({ y: 0.25, aimy: 0.25, stick_wall: true, wall_index: 0, wall_t: 2, wall_offset: 0.25 });
      ctl.setSurface('wall:0');
      ctl.canvas = canvas();
      ctl.syncPointPick({ type: 'lamp_position', lampId: 'lamp-1' });
      // canvas x -1 is along 7, past the wall's end at 6
      ctl.onCustomClick(click(-1, 2));
      expect(actions.updateLamp).toHaveBeenCalledWith('lamp-1', expect.objectContaining({ x: 6, y: 0.25, z: 2, stick_wall: true, wall_t: expect.any(Number) }));
    });

    test('without a lamp id it picks for the selected lamp; with neither nothing changes', () => {
      const { ctl, actions } = lampSetup();
      ctl.syncPointPick({ type: 'lamp_aim' });
      ctl.onCustomClick(click(1, 1));
      expect(actions.updateLamp).not.toHaveBeenCalled();
      ctl.setContext('lamps');
      ctl.selectLamp('lamp-1');
      ctl.syncPointPick({ type: 'lamp_aim' });
      ctl.onCustomClick(click(1, 1));
      expect(actions.updateLamp).toHaveBeenCalledWith('lamp-1', { aimx: 1, aimy: 1 });
    });

    test('Escape cancels the pick and the request, without an update', () => {
      const { ctl, actions } = lampSetup();
      pickMode.set({ type: 'lamp_position', lampId: 'lamp-1' });
      ctl.syncPointPick(get(pickMode));
      expect(ctl.onEscapeKey()).toBe(true);
      expect(ctl.pointPick).toBeNull();
      expect(get(pickMode)).toBeNull();
      expect(actions.updateLamp).not.toHaveBeenCalled();
    });
  });

  test('other pick types, or none, end it; the ghost follows the pointer', () => {
    const { ctl } = setup();
    ctl.syncPointPick({ type: 'point_position' });
    ctl.onCustomMove({ clientX: 2, clientY: 3, altKey: false } as any);
    expect(ctl.placeCursor).toEqual([2, 3]);
    ctl.syncPointPick({ type: 'direction' });
    expect(ctl.pointPick).toBeNull();
    expect(ctl.placeCursor).toBeNull();
  });
});

describe('one-shot edit-strip tools', () => {
  const canvas = () => ({ pointerToRoom: (e: any) => [e.clientX, e.clientY], snapValue: (v: number) => v, isSpaceHeld: () => false, focus() {}, startDraw: vi.fn(), cancelDraw: vi.fn() }) as any;
  const ptr = (x: number, y: number) => ({ button: 0, shiftKey: false, altKey: false, clientX: x, clientY: y, pointerId: 1, currentTarget: {}, preventDefault() {}, stopPropagation() {} }) as any;
  const placement = { imageId: 'img', widthPx: 100, heightPx: 50, scale: 0.01, offsetX: 0, offsetY: 0, opacity: 0.5 };
  const image = { src: 'data:image/png;base64,AAAA', mime: 'image/png', widthPx: 100, heightPx: 50 } as any;

  test('no Move image tool: a selected image is dragged by pressing on it (Adjust image… places it)', () => {
    const { ctl, actions } = make({ floorplan: placement, image });
    ctl.canvas = canvas();
    expect(ctl.onBackgroundDragStart(ptr(5, 5))).toBe(false);
    ctl.planSelected = true;
    ctl.onPlanPointerDown(ptr(0.5, 0.2));
    ctl.onHostMove(ptr(1.5, 0.2));
    ctl.onHostPointerUp();
    expect(actions.setPlacement).toHaveBeenCalledTimes(1);
    expect(vi.mocked(actions.setPlacement).mock.calls[0][0]!.offsetX).toBeCloseTo(1);
  });

  test('Draw has the crosshair cursor while drawing; switching context drops a tool', () => {
    const { ctl } = make();
    ctl.drawing = true;
    expect(ctl.toolCursor).toBe('crosshair');
    ctl.drawing = false;
    ctl.setContext('lamps');
    // Nothing selected: nothing to aim
    ctl.toggleTool('aim');
    expect(ctl.activeTool).toBeNull();
    ctl.selectLamp('lamp-1');
    ctl.toggleTool('aim');
    expect(ctl.toolCursor).toBe('crosshair');
    ctl.setContext('obstacles');
    expect(ctl.activeTool).toBeNull();
  });
});

describe('the room outline on Floorplan: transform mode unless Edit vertices', () => {
  const canvas = () => ({ pointerToRoom: (e: any) => [e.clientX, e.clientY], snapValue: (v: number) => v, isSpaceHeld: () => false, isDragging: () => false, focus() {}, startDraw: vi.fn(), cancelDraw: vi.fn(), fitView: vi.fn() }) as any;
  const lastOutline = (actions: PlanActions) => vi.mocked(actions.setOutline).mock.calls.at(-1)![0] as Vertex[];
  const bbox = (vs: Vertex[]) => ({ x0: Math.min(...vs.map((p) => p[0])), x1: Math.max(...vs.map((p) => p[0])), y0: Math.min(...vs.map((p) => p[1])), y1: Math.max(...vs.map((p) => p[1])) });

  test('the outline is in its box by default; Edit vertices, Esc and the editor toggle switch modes', () => {
    const { ctl } = make();
    ctl.canvas = canvas();
    expect(ctl.onOutline).toBe(true);
    expect(ctl.outlineEditable).toBe(true);
    expect(ctl.shapeSelected).toBe(true);
    expect(ctl.transformable).toBe(true);
    ctl.editCorners();
    expect(ctl.shapeMode).toBe('corners');
    expect(ctl.transformable).toBe(false);
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.transformable).toBe(true);
    // The Floorplan part's Edit vertices is a toggle
    ctl.editOutlineCorners();
    expect(ctl.shapeMode).toBe('corners');
    ctl.editOutlineCorners();
    expect(ctl.shapeMode).toBe('select');
    // Another context drops corner editing
    ctl.editCorners();
    ctl.setContext('lamps');
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.shapeSelected).toBe(false);
  });

  test('no box while drawing, with no outline, or on a wall', () => {
    const { ctl } = make();
    ctl.drawing = true;
    expect(ctl.transformable).toBe(false);
    ctl.drawing = false;
    ctl.setSurface('wall:0');
    expect(ctl.outlineEditable).toBe(false);
    expect(ctl.transformable).toBe(false);
    const empty = make({ vertices: [] }).ctl;
    expect(empty.outlineEditable).toBe(false);
    expect(empty.transformable).toBe(false);
  });

  test('a move commits once as the new outline; the room keeps its height', () => {
    const { ctl, actions } = make();
    ctl.draft = rect.map(([x, y]) => [x + 1, y + 0.5] as Vertex);
    ctl.onCanvasEdit();
    expect(actions.setOutline).toHaveBeenCalledTimes(1);
    const b = bbox(lastOutline(actions));
    expect(b).toEqual({ x0: 1, x1: 7, y0: 0.5, y1: 4.5 });
    expect(actions.updateRoom).not.toHaveBeenCalled();
    expect(actions.updateObstacle).not.toHaveBeenCalled();
    expect(actions.updateLamp).not.toHaveBeenCalled();
  });

  test('a corner handle with Shift scales both sides about the opposite corner (W and L follow)', () => {
    const { ctl, actions } = make();
    // The top-right handle dragged to (9, 5): 1.5x wide; Shift keeps the 6 x 4 ratio
    ctl.draft = resizeByHandle(ctl.draft, 0, { sx: 1, sy: 1 }, [9, 5], { keepRatio: true });
    ctl.onCanvasEdit();
    expect(bbox(lastOutline(actions))).toEqual({ x0: 0, x1: 9, y0: 0, y1: 6 });
    // Without Shift only the dragged sides move
    const free = make();
    free.ctl.draft = resizeByHandle(free.ctl.draft, 0, { sx: 1, sy: 0 }, [8, 2]);
    free.ctl.onCanvasEdit();
    expect(bbox(lastOutline(free.actions))).toEqual({ x0: 0, x1: 8, y0: 0, y1: 4 });
  });

  test('a rotate drag snaps to 15° (Alt frees it) about the centre; the box is upright again after it', () => {
    const { ctl, actions } = make({ vertices: [[2, 2], [8, 2], [8, 6], [2, 6]] });
    // From straight above the centre (5, 4), turned a little past a quarter turn counter-clockwise
    const r = rotateByDrag(ctl.draft, 0, [5, 10], [-1, 4.3]);
    expect(r.yaw).toBe(90);
    ctl.draft = r.vertices;
    ctl.draftYaw = r.yaw;
    ctl.onCanvasEdit();
    expect(bbox(lastOutline(actions))).toEqual({ x0: 3, x1: 7, y0: 1, y1: 7 });
    expect(ctl.draftYaw).toBe(0);
    expect(rotateByDrag(rect, 0, [3, 10], [-1, 4.3], true).yaw).not.toBe(90);
  });

  test('Rotate 90° turns the room; a turn that crosses the axes moves it back to x, y >= 0', () => {
    const { ctl, actions } = make();
    ctl.rotateSelected90();
    expect(actions.setOutline).toHaveBeenCalledTimes(1);
    // 6 x 4 about (3, 2) reaches x = 1..5, y = -1..5: moved up by 1
    expect(bbox(lastOutline(actions))).toEqual({ x0: 1, x1: 5, y0: 0, y1: 6 });
    expect(lastOutline(actions).every(([x, y]) => x >= 0 && y >= 0)).toBe(true);
    // The shift back to y >= 0 only moves it: 4 wide, 6 long, the same area
    expect(outlineSize(lastOutline(actions))).toEqual({ x: 4, y: 6 });
    expect(polygonArea(lastOutline(actions))).toBeCloseTo(24, 9);
  });

  test('intoFirstQuadrant moves a polygon just enough, and leaves one already there alone', () => {
    const vs: Vertex[] = [[-1, 2], [3, -0.5], [4, 4]];
    expect(intoFirstQuadrant(vs)).toEqual([[0, 2.5], [4, 0], [5, 4.5]]);
    expect(intoFirstQuadrant(rect)).toBe(rect);
  });

  test('a corner typed in the table stays on screen when invalid, even in the box', () => {
    const { ctl, actions } = make();
    ctl.setVertexCoord(1, 1, 6);
    expect(ctl.dirty).toBe(true);
    expect(actions.setOutline).not.toHaveBeenCalled();
  });

  test('a press on the floor plan image inside the room moves the room, not the image', () => {
    const placement = { imageId: 'img', widthPx: 100, heightPx: 50, scale: 0.05, offsetX: 0, offsetY: 0, opacity: 0.5 };
    const image = { src: 'data:image/png;base64,AAAA', mime: 'image/png', id: 'img' } as any;
    const { ctl } = make({ floorplan: placement, image });
    ctl.canvas = canvas();
    const ev = (x: number, y: number) => ({ button: 0, clientX: x, clientY: y, pointerId: 1, currentTarget: {}, preventDefault: vi.fn(), stopPropagation: vi.fn() }) as any;
    const inside = ev(2, 1);
    ctl.onPlanPointerDown(inside);
    expect(inside.stopPropagation).not.toHaveBeenCalled();
    expect(ctl.planSelected).toBe(false);
    // In Edit vertices the image takes the press
    ctl.editCorners();
    ctl.onPlanPointerDown(ev(2, 1));
    expect(ctl.planSelected).toBe(true);
  });
});

describe('structure footprint: Draw footprint and Edit vertices', () => {
  // A fake canvas that tracks drawing the way PlanCanvas does
  function drawCanvas(ctl: PlanController) {
    let before: Vertex[] = [];
    return {
      startDraw: vi.fn(() => { before = ctl.draft; ctl.draft = []; ctl.drawing = true; }),
      cancelDraw: vi.fn(() => { if (!ctl.drawing) return; ctl.draft = before; ctl.drawing = false; ctl.onDrawEnd(false); }),
      focus: vi.fn(),
      isDragging: () => false,
    } as any;
  }

  test('Draw footprint redraws this structure: footprint and yaw from the drawing, bottom and top kept', async () => {
    const { ctl, actions } = make();
    ctl.setContext('obstacles');
    ctl.canvas = drawCanvas(ctl);
    ctl.startObstacleRedraw('object-1');
    expect(ctl.selectedId).toBe('object-1');
    expect(ctl.drawing).toBe(true);
    expect(ctl.redrawObstacleId).toBe('object-1');
    ctl.draft = [[1, 1], [4, 1], [4, 3], [2, 3]];
    ctl.drawing = false;
    await ctl.onDrawEnd(true);
    expect(actions.addObstacle).not.toHaveBeenCalled();
    expect(actions.updateObstacle).toHaveBeenCalledTimes(1);
    const [id, partial] = vi.mocked(actions.updateObstacle).mock.calls[0];
    expect(id).toBe('object-1');
    expect(partial).toMatchObject({ shape: 'extrusion', yaw: 0 });
    expect(partial).not.toHaveProperty('z');
    expect(partial).not.toHaveProperty('height');
    expect((partial as { vertices: Vertex[] }).vertices).toHaveLength(4);
    expect(ctl.redrawObstacleId).toBeNull();
    expect(ctl.selectedId).toBe('object-1');
  });

  test('Draw footprint again, or Escape, cancels and leaves the structure as it was', () => {
    const { ctl, actions } = make();
    ctl.setContext('obstacles');
    ctl.canvas = drawCanvas(ctl);
    ctl.startObstacleRedraw('object-1');
    ctl.startObstacleRedraw('object-1');
    expect(ctl.drawing).toBe(false);
    expect(ctl.redrawObstacleId).toBeNull();
    ctl.startObstacleRedraw('object-1');
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.drawing).toBe(false);
    expect(ctl.redrawObstacleId).toBeNull();
    expect(ctl.draft.length).toBeGreaterThanOrEqual(3);
    expect(actions.updateObstacle).not.toHaveBeenCalled();
  });

  test('Draw footprint with the 2D view away asks for it first', () => {
    const { ctl } = make();
    ctl.setContext('obstacles');
    const onNeedCanvas = vi.fn();
    ctl.onNeedCanvas = onNeedCanvas;
    ctl.startObstacleRedraw('object-1');
    expect(onNeedCanvas).toHaveBeenCalledTimes(1);
  });

  test('Edit vertices toggles the selected structure between select and corners; deselecting goes back to select', () => {
    const { ctl, actions } = make();
    ctl.setContext('obstacles');
    ctl.canvas = drawCanvas(ctl);
    expect(ctl.structureCornersEditable).toBe(false);
    expect(ctl.shapeSelected).toBe(false);
    ctl.editStructureCorners('object-1');
    expect(ctl.selectedId).toBe('object-1');
    expect(ctl.shapeMode).toBe('corners');
    expect(ctl.activeTool).toBeNull();
    ctl.draft = [[1, 1], [2.5, 1], [2, 2], [1, 2]];
    ctl.onCanvasEdit();
    expect(actions.updateObstacle).toHaveBeenCalledTimes(1);
    // Corner edits keep the mode
    expect(ctl.shapeMode).toBe('corners');
    // Again goes back to select mode, still selected
    ctl.editStructureCorners('object-1');
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.selectedId).toBe('object-1');
    ctl.editStructureCorners('object-1');
    ctl.selectObstacle(null);
    expect(ctl.shapeMode).toBe('select');
  });

  test('a structure moved, resized or turned keeps its own frame: footprintUpdate with the box yaw', () => {
    const turned = { id: 'object-1', name: 'Desk', shape: 'box', x: 2, y: 2, z: 0.2, width: 2, length: 1, height: 0.8, yaw: 30, pitch: 0, roll: 0, enabled: true, reflectance: 0.5, transmittance: 0 } as unknown as SceneObject;
    const { ctl, actions } = make({ objects: [turned] });
    ctl.setContext('obstacles');
    ctl.canvas = drawCanvas(ctl);
    ctl.selectObstacle('object-1');
    expect(ctl.draftYaw).toBe(30);
    expect(ctl.transformable).toBe(true);
    // Rotate 90°: one update, a quarter more, still a box of the same size
    ctl.rotateSelected90();
    expect(actions.updateObstacle).toHaveBeenCalledTimes(1);
    const [, partial] = vi.mocked(actions.updateObstacle).mock.calls[0];
    expect(partial).toMatchObject({ yaw: 120, width: 2, length: 1 });
    expect(partial).not.toHaveProperty('shape');
    expect(partial).not.toHaveProperty('z');
    expect(partial).not.toHaveProperty('height');
  });

  test('a double press on the body (onBodyDoubleClick) edits the corners; Esc goes back, still selected; Esc again deselects', () => {
    const { ctl } = make();
    ctl.setContext('obstacles');
    ctl.canvas = drawCanvas(ctl);
    ctl.clickObstacle('object-1');
    ctl.editCorners();
    expect(ctl.shapeMode).toBe('corners');
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.shapeMode).toBe('select');
    expect(ctl.selectedId).toBe('object-1');
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.selectedId).toBeNull();
    // Nothing selected: nothing to edit
    ctl.editCorners();
    expect(ctl.shapeMode).toBe('select');
  });

  test('Rectangle and Polygon draw a new structure, selected in select mode; again cancels', async () => {
    const { ctl, actions } = make();
    ctl.setContext('obstacles');
    const canvas = drawCanvas(ctl);
    ctl.canvas = canvas;
    ctl.startShapeDraw('rect');
    expect(canvas.startDraw).toHaveBeenLastCalledWith('rect');
    expect(ctl.drawShape).toBe('rect');
    ctl.startShapeDraw('rect');
    expect(ctl.drawing).toBe(false);
    ctl.startShapeDraw('polygon');
    expect(canvas.startDraw).toHaveBeenLastCalledWith('polygon');
    ctl.draft = [[1, 1], [3, 1], [3, 2], [1, 2]];
    ctl.drawing = false;
    await ctl.onDrawEnd(true);
    expect(actions.addObstacle).toHaveBeenCalledTimes(1);
    expect(ctl.selectedId).toBe('object-2');
    expect(ctl.shapeMode).toBe('select');
  });
});

describe('keep-out areas, PowerPoint style', () => {
  const keep = { id: 'ceiling-1', kind: 'keep', name: 'Keep-out area 1', vertices: [[1, 1], [2, 1], [2, 2], [1, 2]], yaw: 0 } as const;
  function drawCanvas(ctl: PlanController) {
    let before: Vertex[] = [];
    return {
      startDraw: vi.fn(() => { before = ctl.draft; ctl.draft = []; ctl.drawing = true; }),
      cancelDraw: vi.fn(() => { if (!ctl.drawing) return; ctl.draft = before; ctl.drawing = false; ctl.onDrawEnd(false); }),
      focus: vi.fn(),
      isDragging: () => false,
    } as any;
  }
  function makeCeiling() {
    const made = make({ ceiling: { ...DEFAULT_CEILING_LAYOUT, items: [{ ...keep, vertices: keep.vertices.map((v) => [...v] as Vertex) }] } });
    made.ctl.setContext('ceiling');
    made.ctl.canvas = drawCanvas(made.ctl);
    return made;
  }

  test('a selected keep-out area has a box; Rotate 90° turns it about its centre and stores the yaw', () => {
    const { ctl, actions } = makeCeiling();
    ctl.selectCeilingItem('ceiling-1');
    expect(ctl.transformable).toBe(true);
    ctl.rotateSelected90();
    expect(actions.updateCeilingItem).toHaveBeenCalledTimes(1);
    expect(vi.mocked(actions.updateCeilingItem).mock.calls[0][1]).toMatchObject({ yaw: 90 });
    ctl.editKeepOutCorners('ceiling-1');
    expect(ctl.shapeMode).toBe('corners');
    ctl.endCorners();
    expect(ctl.shapeMode).toBe('select');
  });

  test('Polygon adds a keep-out area in one step (inside the room only); Redraw footprint replaces its outline', async () => {
    const { ctl, actions } = makeCeiling();
    ctl.startShapeDraw('polygon');
    expect(ctl.drawing).toBe(true);
    ctl.draft = [[3, 1], [4, 1], [4, 2], [3, 2]];
    ctl.drawing = false;
    await ctl.onDrawEnd(true);
    expect(actions.addCeilingItem).toHaveBeenCalledWith('keep', [[3, 1], [4, 1], [4, 2], [3, 2]]);
    // Outside the room: nothing is added
    ctl.startShapeDraw('rect');
    ctl.draft = [[5, 1], [8, 1], [8, 2], [5, 2]];
    ctl.drawing = false;
    await ctl.onDrawEnd(true);
    expect(actions.addCeilingItem).toHaveBeenCalledTimes(1);
    // Redraw
    ctl.startKeepOutDraw('polygon', 'ceiling-1');
    expect(ctl.selectedCeilingId).toBe('ceiling-1');
    expect(ctl.redrawKeepOutId).toBe('ceiling-1');
    ctl.draft = [[1, 1], [3, 1], [1, 3]];
    ctl.drawing = false;
    await ctl.onDrawEnd(true);
    expect(actions.updateCeilingItem).toHaveBeenCalledWith('ceiling-1', { vertices: [[1, 1], [3, 1], [1, 3]], yaw: 0 });
  });

  test('Escape cancels a keep-out drawing', () => {
    const { ctl } = makeCeiling();
    ctl.startShapeDraw('rect');
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.drawing).toBe(false);
  });
});

describe('Ctrl+C / Ctrl+V', () => {
  const field = (tag: 'input' | 'textarea') => {
    const el = document.createElement(tag);
    document.body.appendChild(el);
    return el;
  };

  test('Ctrl+C stores a snapshot of the selected lamps; Ctrl+V pastes it, selects the copy and offsets each paste further', async () => {
    clearClipboard();
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    press(ctl, 'c', document.body, { ctrlKey: true });
    expect(get(clipboard)?.content).toMatchObject({ kind: 'lamps', lamps: [{ id: 'lamp-1' }] });
    press(ctl, 'v', document.body, { ctrlKey: true });
    await tick();
    expect(actions.pasteLamps).toHaveBeenCalledTimes(1);
    const first = (actions.pasteLamps as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(first[0][0].id).toBe('lamp-1');
    expect(ctl.selectedLampIds).toEqual(['lamp-9']);
    press(ctl, 'v', document.body, { ctrlKey: true });
    await tick();
    const second = (actions.pasteLamps as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(second[1]).toBeCloseTo(first[1] * 2, 9);
  });

  test('the clipboard holds data, so the original can be deleted before pasting', async () => {
    clearClipboard();
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    press(ctl, 'c', document.body, { ctrlKey: true });
    ctl.deleteSelectedLamps();
    press(ctl, 'v', document.body, { metaKey: true });
    await tick();
    expect(actions.pasteLamps).toHaveBeenCalledWith([expect.objectContaining({ id: 'lamp-1', x: 2 })], expect.any(Number), expect.any(Number));
  });

  test('a structure, a zone and a ceiling item each paste through their own path', async () => {
    clearClipboard();
    const { ctl, actions } = make({ zones: [{ id: 'z1', name: 'Z', type: 'point', x: 1, y: 1, z: 1 } as unknown as CalcZone] });
    ctl.setContext('obstacles');
    ctl.selectObstacle('object-1');
    press(ctl, 'c', document.body, { ctrlKey: true });
    press(ctl, 'v', document.body, { ctrlKey: true });
    await tick();
    expect(actions.addObstacle).toHaveBeenCalledTimes(1);
    ctl.setContext('zones');
    ctl.selectZone('z1');
    press(ctl, 'c', document.body, { ctrlKey: true });
    press(ctl, 'v', document.body, { ctrlKey: true });
    await tick();
    expect(actions.pasteZone).toHaveBeenCalledTimes(1);
    expect(ctl.selectedZoneId).toBe('zone-9');
  });

  test('pasting from another stage switches to the item\'s stage', async () => {
    clearClipboard();
    const { ctl, actions } = make();
    const seen: string[] = [];
    ctl.onNeedContext = (c) => seen.push(c);
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    press(ctl, 'c', document.body, { ctrlKey: true });
    ctl.setContext('obstacles');
    press(ctl, 'v', document.body, { ctrlKey: true });
    await tick();
    expect(seen).toEqual(['lamps']);
    expect(ctl.context).toBe('lamps');
    expect(actions.pasteLamps).toHaveBeenCalled();
  });

  test('nothing selected: Ctrl+C stores nothing and leaves the key alone; nothing copied: Ctrl+V does nothing', () => {
    clearClipboard();
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    const ev = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    ctl.onWindowKey(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(get(clipboard)).toBeNull();
    press(ctl, 'v', document.body, { ctrlKey: true });
    expect(actions.pasteLamps).not.toHaveBeenCalled();
  });

  test('in a text field the browser keeps its own copy and paste', () => {
    clearClipboard();
    const { ctl, actions } = make();
    ctl.setContext('lamps');
    ctl.selectedLampIds = ['lamp-1'];
    for (const tag of ['input', 'textarea'] as const) {
      const el = field(tag);
      const ev = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'target', { value: el });
      ctl.onWindowKey(ev);
      expect(ev.defaultPrevented).toBe(false);
      el.remove();
    }
    expect(get(clipboard)).toBeNull();
    // With something on the clipboard, Ctrl+V in a field does not paste either
    press(ctl, 'c', document.body, { ctrlKey: true });
    const el = field('input');
    const ev = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'target', { value: el });
    ctl.onWindowKey(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(actions.pasteLamps).not.toHaveBeenCalled();
    el.remove();
  });
});

describe('a calc point moves and aims as a lamp', () => {
  const canvas = () => ({ pointerToRoom: (e: any) => [e.clientX, e.clientY], snapValue: (v: number) => v, isSpaceHeld: () => false, focus() {}, nudge: vi.fn() }) as any;
  const ptr = (x: number, y: number) => ({ button: 0, shiftKey: false, altKey: false, clientX: x, clientY: y, pointerId: 1, currentTarget: {}, preventDefault() {}, stopPropagation() {} }) as any;
  const point = { id: 'p1', type: 'point', name: 'Point', x: 2, y: 1, z: 1.2, aim_x: 4, aim_y: 3, aim_z: 1.2, isStandard: false } as unknown as CalcZone;
  const plane = { id: 'zf', type: 'plane', name: 'F', surface: 'floor', height: 1, fit_room: false, x1: 0, x2: 2, y1: 0, y2: 2, isStandard: false } as unknown as CalcZone;
  function setup() {
    const r = make({ zones: [point, plane] });
    r.ctl.setContext('zones');
    r.ctl.canvas = canvas();
    r.ctl.selectZone('p1');
    return r;
  }

  test('dragging the point moves it and its aim target together: its direction is kept (one update)', () => {
    const { ctl, actions } = setup();
    ctl.onMarkerPointerDown(ptr(2, 1), 'p1', 'body');
    ctl.onHostMove(ptr(3, 1.5));
    // The preview carries the aim dot along
    expect(ctl.markerView(ctl.markers[0])).toEqual({ x: 3, y: 1.5, ax: 5, ay: 3.5 });
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 3, y: 1.5, z: 1.2, aim_x: 5, aim_y: 3.5, aim_z: 1.2 });
  });

  test('without Aim armed, a drag from the aim dot moves the point as a drag from the point does', () => {
    const { ctl, actions } = setup();
    ctl.onMarkerPointerDown(ptr(4, 3), 'p1', 'aim');
    ctl.onHostMove(ptr(5, 2));
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 3, y: 0, z: 1.2, aim_x: 5, aim_y: 2, aim_z: 1.2 });
  });

  test('Aim armed: dragging the aim dot aims it (aim height kept)', () => {
    const { ctl, actions } = setup();
    ctl.toggleTool('aim');
    ctl.onMarkerPointerDown(ptr(4, 3), 'p1', 'aim');
    ctl.onHostMove(ptr(5, 2));
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { aim_x: 5, aim_y: 2 });
  });

  test('Move armed: a drag anywhere moves the selected point, then the tool is off', () => {
    const { ctl, actions } = setup();
    ctl.toggleTool('move');
    expect(ctl.toolCursor).toBe('move');
    expect(ctl.onBackgroundDragStart(ptr(5, 3))).toBe(true);
    ctl.onHostMove(ptr(4, 3.5));
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 1, y: 1.5, z: 1.2, aim_x: 3, aim_y: 3.5, aim_z: 1.2 });
    expect(ctl.activeTool).toBeNull();
  });

  test('Aim on: the point aims where each drag ends, from anywhere or from the point itself, and Aim stays on', () => {
    const { ctl, actions } = setup();
    ctl.toggleTool('aim');
    expect(ctl.toolCursor).toBe('crosshair');
    expect(ctl.onBackgroundDragStart(ptr(1, 1))).toBe(true);
    ctl.onHostMove(ptr(0.5, 3.5));
    expect(ctl.markerView(ctl.markers[0])).toEqual({ x: 2, y: 1, ax: 0.5, ay: 3.5 });
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenLastCalledWith('p1', { aim_x: 0.5, aim_y: 3.5 });
    expect(ctl.activeTool).toBe('aim');
    ctl.onMarkerPointerDown(ptr(2, 1), 'p1', 'body');
    ctl.onHostMove(ptr(6, 1));
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenLastCalledWith('p1', { aim_x: 6, aim_y: 1 });
    expect(actions.updateZone).toHaveBeenCalledTimes(2);
    expect(ctl.activeTool).toBe('aim');
    // Escape, Aim again or Move goes back to moving
    expect(ctl.onEscapeKey()).toBe(true);
    expect(ctl.activeTool).toBeNull();
    expect(ctl.selectedPoint?.id).toBe('p1');
  });

  test('Aim on: each plain click anywhere aims the point there', () => {
    const { ctl, actions } = setup();
    ctl.toggleTool('aim');
    expect(ctl.onBackgroundDragStart(ptr(5, 3.5))).toBe(true);
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenCalledTimes(1);
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { aim_x: 5, aim_y: 3.5 });
    expect(ctl.activeTool).toBe('aim');
    expect(ctl.onBackgroundDragStart(ptr(1, 2))).toBe(true);
    ctl.onHostPointerUp();
    expect(actions.updateZone).toHaveBeenLastCalledWith('p1', { aim_x: 1, aim_y: 2 });
  });

  test('aiming a point at itself (same height) is refused', () => {
    const { ctl, actions } = setup();
    ctl.toggleTool('aim');
    ctl.onMarkerPointerDown(ptr(4, 3), 'p1', 'aim');
    ctl.onHostMove(ptr(2, 1));
    ctl.onHostPointerUp();
    expect(actions.updateZone).not.toHaveBeenCalled();
  });

  test('M and A arm Move and Aim; arrows nudge the point, its aim going with it', () => {
    const { ctl, actions } = setup();
    press(ctl, 'm');
    expect(ctl.activeTool).toBe('move');
    press(ctl, 'a');
    expect(ctl.activeTool).toBe('aim');
    ctl.endTool();
    press(ctl, 'ArrowRight');
    expect(actions.updateZone).toHaveBeenCalledWith('p1', { x: 2.1, y: 1, z: 1.2, aim_x: 4.1, aim_y: 3, aim_z: 1.2 });
  });

  test('selecting a plane drops an armed Move or Aim', () => {
    const { ctl } = setup();
    ctl.toggleTool('move');
    ctl.selectZone('zf');
    expect(ctl.activeTool).toBeNull();
    expect(ctl.selectedPoint).toBeNull();
  });

  test('a point never aimed reads as aimed straight up: its aim dot sits on it', () => {
    const { ctl } = make({ zones: [{ id: 'p2', type: 'point', name: 'Q', x: 1, y: 2, z: 1, isStandard: false } as unknown as CalcZone] });
    ctl.setContext('zones');
    expect(ctl.markers[0]).toMatchObject({ x: 1, y: 2, ax: 1, ay: 2 });
  });

  test('on a wall view the point is a marker in front of it; a drag slides it along and up at its depth, its aim going with it', () => {
    const { ctl, actions } = setup();
    ctl.setSurface('wall:0');
    ctl.selectZone('p1');
    ctl.canvas = canvas();
    // wall:0 runs (0,0) to (6,0): canvas x = 6 - along, y = up; the point is along 2, up 1.2, depth 1
    expect(ctl.markers).toEqual([expect.objectContaining({ id: 'p1', x: 4, y: 1.2, ax: 4, ay: 1.2 })]);
    ctl.onMarkerPointerDown(ptr(4, 1.2), 'p1', 'body');
    ctl.onHostMove(ptr(3, 2));
    ctl.onHostPointerUp();
    const [id, partial] = vi.mocked(actions.updateZone).mock.calls[0] as [string, Partial<CalcZone>];
    expect(id).toBe('p1');
    expect(partial.x).toBeCloseTo(3, 9);
    expect(partial.y).toBeCloseTo(1, 9);
    expect(partial.z).toBeCloseTo(2, 9);
    expect(partial.aim_x).toBeCloseTo(5, 9);
    expect(partial.aim_y).toBeCloseTo(3, 9);
    expect(partial.aim_z).toBeCloseTo(2, 9);
  });
});
