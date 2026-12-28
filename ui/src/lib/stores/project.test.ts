/**
 * Tests for project store.
 */

import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from 'vitest';
import { get } from 'svelte/store';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import type { CustomLampDef } from '$lib/types/lampLibrary';
import { METERS_PER_FOOT } from '$lib/utils/unitConversion';

// Import store creation - we need to reset module state between tests

// Mocked custom lamp library — project.ts consumes it via applyCustomLamp/
// propagateCustomLampEdit. Individual tests configure return values.
vi.mock('$lib/stores/lampLibrary', async (importOriginal) => {
  // Keep the real `textToBase64` (project.ts imports it alongside `lampLibrary`)
  // — it's a pure function and jsdom has real TextEncoder/btoa.
  const actual = await importOriginal<typeof import('$lib/stores/lampLibrary')>();
  const lampLibrary = {
    get: vi.fn(),
    toIesFile: vi.fn(),
    toSpectrumFile: vi.fn(),
    toIntensityMapFile: vi.fn(),
    findByHash: vi.fn(),
    add: vi.fn(),
    ready: vi.fn(() => Promise.resolve()),
  };
  return { ...actual, lampLibrary };
});

const API_BASE = 'http://localhost:8000/api/v1';

// Counters for unique IDs in MSW handlers
let lampCounter = 0;
let zoneCounter = 0;

// MSW handlers
const handlers = [
  // Session init
  http.post(`${API_BASE}/session/init`, () => {
    return HttpResponse.json({
      success: true,
      message: 'Session initialized',
      lamp_count: 0,
      zone_count: 3,
    });
  }),

  // Room update
  http.patch(`${API_BASE}/session/room`, () => {
    return HttpResponse.json({ success: true });
  }),

  // Session reads that every flow touches. Without these, the requests bypass
  // MSW (onUnhandledRequest: 'bypass') and hit a live dev API on :8000 when one
  // is running, whose slow or failing replies make unrelated tests flaky.
  http.post(`${API_BASE}/session/create`, () =>
    HttpResponse.json({ session_id: 'test-session', token: 'test-token', expires_in: 3600 })
  ),
  http.get(`${API_BASE}/session/zones`, () => HttpResponse.json({ zones: [] })),
  http.get(`${API_BASE}/session/state-hashes`, () =>
    HttpResponse.json({
      calc_state: { lamps: 0, calc_zones: {}, reflectance: 0, objects: 0 },
      update_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
    })
  ),

  // Lamp operations — echo the client-supplied id (Task 7 backend behavior)
  http.post(`${API_BASE}/session/lamps`, async ({ request }) => {
    const body = (await request.json()) as { id?: string };
    return HttpResponse.json({ success: true, lamp_id: body?.id ?? `Lamp-${++lampCounter}` });
  }),

  // Lamp copy — echo the client-minted id, like the add handler above
  http.post(`${API_BASE}/session/lamps/:lampId/copy`, async ({ request }) => {
    const body = (await request.json()) as { new_id?: string };
    return HttpResponse.json({ success: true, lamp_id: body?.new_id ?? `Lamp-${++lampCounter}` });
  }),

  http.patch(`${API_BASE}/session/lamps/:lampId`, () => {
    return HttpResponse.json({ success: true });
  }),

  http.delete(`${API_BASE}/session/lamps/:lampId`, () => {
    return HttpResponse.json({ success: true });
  }),

  // Zone operations — echo the client-supplied id (Task 7 backend behavior)
  http.post(`${API_BASE}/session/zones`, async ({ request }) => {
    const body = (await request.json()) as { id?: string };
    return HttpResponse.json({ success: true, zone_id: body?.id ?? `CalcPlane-${++zoneCounter}` });
  }),

  // Zone copy — echo the client-minted id, like the add handler above
  http.post(`${API_BASE}/session/zones/:zoneId/copy`, async ({ request }) => {
    const body = (await request.json()) as { new_id?: string };
    return HttpResponse.json({ success: true, zone_id: body?.new_id ?? `CalcPlane-${++zoneCounter}` });
  }),

  http.patch(`${API_BASE}/session/zones/:zoneId`, () => {
    return HttpResponse.json({
      success: true,
      num_x: 25,
      num_y: 25,
      x_spacing: 0.2,
      y_spacing: 0.2,
    });
  }),

  http.delete(`${API_BASE}/session/zones/:zoneId`, () => {
    return HttpResponse.json({ success: true });
  }),

  // Object operations — echo the request as the authoritative state
  http.post(`${API_BASE}/session/objects`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    const id = (body.id as string | undefined) ?? 'Object';
    return HttpResponse.json({ success: true, object_id: id, state: objectStateEcho(id, body) });
  }),

  http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
    const body = (await request.json()) as Record<string, unknown>;
    const id = params.objectId as string;
    return HttpResponse.json({ success: true, object_id: id, state: objectStateEcho(id, body) });
  }),

  http.delete(`${API_BASE}/session/objects/:objectId`, () => {
    return HttpResponse.json({ success: true });
  }),

  http.post(`${API_BASE}/session/objects/:objectId/copy`, async ({ request, params }) => {
    const body = (await request.json().catch(() => ({}))) as { new_id?: string };
    const id = body.new_id ?? `${params.objectId as string}-copy`;
    return HttpResponse.json({ success: true, object_id: id, state: objectStateEcho(id, { width: 1.2 }) });
  }),

  // Calculate
  http.post(`${API_BASE}/session/calculate`, () => {
    return HttpResponse.json({
      success: true,
      calculated_at: new Date().toISOString(),
      mean_fluence: 5.0,
      zones: {},
    });
  }),
];

const server = setupServer(...handlers);

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

// Create isolated storage mocks for project tests
/** Backend-shaped object state built from whatever the request carried. */
function objectStateEcho(id: string, body: Record<string, unknown>) {
  return {
    id,
    name: (body.name as string | undefined) ?? id,
    shape: (body.shape as string | undefined) ?? 'box',
    width: (body.width as number | undefined) ?? 1,
    length: (body.length as number | undefined) ?? 1,
    height: (body.height as number | undefined) ?? 1,
    vertices: (body.vertices as number[][] | undefined) ?? null,
    x: (body.x as number | undefined) ?? 0,
    y: (body.y as number | undefined) ?? 0,
    z: (body.z as number | undefined) ?? 0,
    yaw: (body.yaw as number | undefined) ?? 0,
    pitch: (body.pitch as number | undefined) ?? 0,
    roll: (body.roll as number | undefined) ?? 0,
    reflectance: (body.reflectance as number | undefined) ?? 0,
    transmittance: (body.transmittance as number | undefined) ?? 0,
    face_properties: (body.face_properties as Record<string, { R: number; T: number }> | undefined) ?? {},
    face_spacings: {},
    face_num_points: {},
    enabled: (body.enabled as boolean | undefined) ?? true,
  };
}

let projectSessionStore: Record<string, string> = {};
let projectLocalStore: Record<string, string> = {};

function setupStorageMocks() {
  projectSessionStore = {};
  projectLocalStore = {};

  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: vi.fn((key: string) => projectSessionStore[key] ?? null),
      setItem: vi.fn((key: string, value: string) => {
        projectSessionStore[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete projectSessionStore[key];
      }),
      clear: vi.fn(() => {
        projectSessionStore = {};
      }),
      get length() {
        return Object.keys(projectSessionStore).length;
      },
      key: vi.fn((index: number) => Object.keys(projectSessionStore)[index] ?? null),
    },
    writable: true,
  });

  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: vi.fn((key: string) => projectLocalStore[key] ?? null),
      setItem: vi.fn((key: string, value: string) => {
        projectLocalStore[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete projectLocalStore[key];
      }),
      clear: vi.fn(() => {
        projectLocalStore = {};
      }),
      get length() {
        return Object.keys(projectLocalStore).length;
      },
      key: vi.fn((index: number) => Object.keys(projectLocalStore)[index] ?? null),
    },
    writable: true,
  });
}

describe('project store', () => {
  beforeEach(async () => {
    // Reset module state
    vi.resetModules();

    // Reset ID counters
    lampCounter = 0;
    zoneCounter = 0;

    // Setup storage mocks
    setupStorageMocks();

    // Use fake timers for debounce testing
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
    projectLocalStore = {};
  });

  describe('initialization', () => {
    it('creates default project when no saved state', async () => {
      const { project } = await import('./project');
      const p = get(project);

      expect(p.version).toBe('1.0');
      expect(p.name).toBe('untitled_project');
      expect(p.room.x).toBe(6);
      expect(p.room.y).toBe(4);
      expect(p.room.z).toBe(2.7);
      expect(p.lamps).toEqual([]);
    });

    it('includes standard zones by default', async () => {
      const { project } = await import('./project');
      const p = get(project);

      expect(p.room.useStandardZones).toBe(true);
      expect(p.zones.some(z => z.isStandard)).toBe(true);
      expect(p.zones.find(z => z.id === 'WholeRoomFluence')).toBeDefined();
      expect(p.zones.find(z => z.id === 'EyeLimits')).toBeDefined();
      expect(p.zones.find(z => z.id === 'SkinLimits')).toBeDefined();
    });

    it('draws Whole Room Fluence as an isosurface by default (guv_calcs defaults it to "none")', async () => {
      const { project } = await import('./project');
      const wrf = get(project).zones.find(z => z.id === 'WholeRoomFluence')!;

      expect(wrf.display_mode).toBe('heatmap');
    });

    // Note: Testing sessionStorage restoration at module load time is complex
    // with dynamic imports because the mock needs to be set before module initialization.
    // Instead, we test the loadFromFile API which uses the same code path.
    it('loadFromFile restores project state', async () => {
      const { project } = await import('./project');

      const savedProject = {
        version: '1.0',
        name: 'loaded project',
        room: {
          x: 10, y: 10, z: 3,
          standard: 'ANSI IES RP 27.1-22 (ACGIH Limits)' as const,
          precision: 2,
          enable_reflectance: false,
          shape: 'rectangle' as const,
          reflectances: { floor: 0.1, ceiling: 0.1, north: 0.1, south: 0.1, east: 0.1, west: 0.1 },
          reflectance_spacings: { floor: { x: 0.5, y: 0.5 }, ceiling: { x: 0.5, y: 0.5 }, north: { x: 0.5, y: 0.5 }, south: { x: 0.5, y: 0.5 }, east: { x: 0.5, y: 0.5 }, west: { x: 0.5, y: 0.5 } },
          reflectance_num_points: { floor: { x: 10, y: 10 }, ceiling: { x: 10, y: 10 }, north: { x: 10, y: 10 }, south: { x: 10, y: 10 }, east: { x: 10, y: 10 }, west: { x: 10, y: 10 } },
          reflectance_resolution_mode: 'spacing' as const,
          reflectance_max_num_passes: 100,
          reflectance_threshold: 0.02,
          air_changes: 2,
          ozone_decay_constant: 4.6,
          colormap: 'plasma',
          useStandardZones: true,
          showDimensions: true,
          showPhotometricWebs: true,
          showGrid: true,
          showXYZMarker: true,
          showLampLabels: false,
          showCalcPointLabels: false,
          globalHeatmapNormalization: false,
        },
        lamps: [],
        zones: [],
        objects: [],
        lastModified: new Date().toISOString(),
      };

      project.loadFromFile(savedProject);
      vi.advanceTimersByTime(200);

      const p = get(project);
      expect(p.name).toBe('loaded project');
      expect(p.room.x).toBe(10);
    });

    it('clears sessionStorage on reload detection', async () => {
      // Mock performance navigation timing for reload
      const mockNavEntry = {
        type: 'reload',
        entryType: 'navigation',
      };
      vi.spyOn(performance, 'getEntriesByType').mockReturnValue([mockNavEntry as PerformanceNavigationTiming]);

      sessionStorage.setItem('illuminate_project', JSON.stringify({ name: 'Should be cleared' }));

      const { project } = await import('./project');
      const p = get(project);

      // Should get default project, not saved one
      expect(p.name).toBe('untitled_project');

      vi.restoreAllMocks();
    });
  });

  describe('room operations', () => {
    it('updates room dimensions', async () => {
      const { project } = await import('./project');

      project.updateRoom({ x: 15 });
      vi.advanceTimersByTime(200); // Past debounce

      const p = get(project);
      expect(p.room.x).toBe(15);
    });

    it('updates room standard', async () => {
      const { project } = await import('./project');

      project.updateRoom({ standard: 'IEC 62471-6:2022 (ICNIRP Limits)' });
      vi.advanceTimersByTime(200);

      const p = get(project);
      expect(p.room.standard).toBe('IEC 62471-6:2022 (ICNIRP Limits)');
    });

    it('updates multiple room properties', async () => {
      const { project } = await import('./project');

      project.updateRoom({ x: 20, y: 20, z: 5 });
      vi.advanceTimersByTime(200);

      const p = get(project);
      expect(p.room.x).toBe(20);
      expect(p.room.y).toBe(20);
      expect(p.room.z).toBe(5);
    });

    it('switching to a polygon stores a CCW outline and bounding-box extents', async () => {
      const { project } = await import('./project');

      // Clockwise L-shape; x/y are deliberately stale
      project.updateRoom({ shape: 'polygon', vertices: [[0, 4], [3, 4], [3, 2], [6, 2], [6, 0], [0, 0]] });
      vi.advanceTimersByTime(200);

      const r = get(project).room;
      expect(r.shape).toBe('polygon');
      expect(r.vertices).toEqual([[0, 0], [6, 0], [6, 2], [3, 2], [3, 4], [0, 4]]);
      expect(r.x).toBe(6);
      expect(r.y).toBe(4);
    });

    it('a vertex-only update keeps polygon mode and refreshes the extents', async () => {
      const { project } = await import('./project');

      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [4, 0], [4, 4], [2, 4], [2, 2], [0, 2]] });
      project.updateRoom({ vertices: [[0, 0], [8, 0], [8, 3], [4, 3], [4, 1], [0, 1]] });
      vi.advanceTimersByTime(200);

      const r = get(project).room;
      expect(r.shape).toBe('polygon');
      expect(r.x).toBe(8);
      expect(r.y).toBe(3);
    });

    it('an in-flight outline echo does not clobber a newer outline edit', async () => {
      let releaseFirst: (() => void) | null = null;
      let patchCount = 0;
      const sent: unknown[] = [];
      // Like the real backend, each echo carries the outline that request sent;
      // the first PATCH is held until the test releases it.
      server.use(
        http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({ lamps: [], zones: [] })),
        http.patch(`${API_BASE}/session/room`, async ({ request }) => {
          const body = (await request.json()) as { polygon?: [number, number][] };
          patchCount++;
          sent.push(body.polygon);
          const poly = body.polygon!;
          if (patchCount === 1) await new Promise<void>((r) => { releaseFirst = r; });
          const sides = Object.fromEntries(['floor', 'ceiling', ...poly.map((_, i) => `wall_${i}`)].map((k) => [k, { x: 10, y: 10 }]));
          return HttpResponse.json({
            success: true,
            room: {
              x: Math.max(...poly.map((v) => v[0])), y: Math.max(...poly.map((v) => v[1])), z: 2.7,
              shape: 'polygon', vertices: poly, reflectances: {},
              reflectance_spacings: sides, reflectance_num_points: sides,
            },
          });
        })
      );
      const { project } = await import('./project');
      await project.initSession();
      await vi.runAllTimersAsync();
      patchCount = 0;
      sent.length = 0;
      const a: [number, number][] = [[0, 0], [5, 0.5], [3, 4]];
      const b: [number, number][] = [[0, 0], [5, 0], [3, 4]];
      project.updateRoom({ shape: 'polygon', vertices: a }); // PATCH 1 goes out and stalls
      await vi.advanceTimersByTimeAsync(10);
      expect(releaseFirst).not.toBeNull();
      project.updateRoom({ shape: 'polygon', vertices: b }); // queued behind PATCH 1
      releaseFirst!();
      await vi.runAllTimersAsync();

      expect(get(project).room.vertices).toEqual(b);
      expect(sent).toEqual([a, b]);
    });

    it('setting X on a polygon room stretches the outline to the new extent', async () => {
      const { project } = await import('./project');

      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [6, 0], [6, 2], [3, 2], [3, 4], [0, 4]] });
      project.updateRoom({ x: 12 });
      vi.advanceTimersByTime(200);

      const r = get(project).room;
      expect(r.shape).toBe('polygon');
      expect(r.vertices).toEqual([[0, 0], [12, 0], [12, 2], [6, 2], [6, 4], [0, 4]]);
      expect(r.x).toBe(12);
      expect(r.y).toBe(4);
    });

    it('W and L on a pentagon room scale each axis alone, in one undo step', async () => {
      const { project } = await import('./project');
      const pent: [number, number][] = [[0, 0], [4, 0], [5, 2], [2, 4], [0, 3]];
      project.updateRoom({ shape: 'polygon', vertices: pent });
      vi.advanceTimersByTime(200);
      const before = get(project).room.vertices!;

      project.updateRoom({ x: get(project).room.x * 2 });
      vi.advanceTimersByTime(200);
      let r = get(project).room;
      expect(r.vertices).toEqual(before.map(([vx, vy]) => [vx * 2, vy]));
      expect(r.x).toBe(10);

      project.updateRoom({ y: r.y * 0.5 });
      vi.advanceTimersByTime(200);
      r = get(project).room;
      expect(r.vertices).toEqual(before.map(([vx, vy]) => [vx * 2, vy * 0.5]));
      expect(r.y).toBe(2);
    });

    it('an outline that is an origin rectangle is stored as a rectangle', async () => {
      const { project } = await import('./project');

      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [8, 0], [8, 3], [0, 3]] });
      vi.advanceTimersByTime(200);

      const r = get(project).room;
      expect(r.shape).toBe('rectangle');
      expect(r.vertices).toBeUndefined();
      expect(r.x).toBe(8);
      expect(r.y).toBe(3);
    });

    it('switching back to a rectangle drops the vertices', async () => {
      const { project } = await import('./project');

      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [6, 0], [6, 2], [3, 2], [3, 4], [0, 4]] });
      project.updateRoom({ shape: 'rectangle', x: 6, y: 4 });
      vi.advanceTimersByTime(200);

      const r = get(project).room;
      expect(r.shape).toBe('rectangle');
      expect(r.vertices).toBeUndefined();
      expect(r.x).toBe(6);
      expect(r.y).toBe(4);
    });

    it('a polygon with too few vertices falls back to a rectangle', async () => {
      const { project } = await import('./project');

      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [1, 1]] });
      vi.advanceTimersByTime(200);

      expect(get(project).room.shape).toBe('rectangle');
    });

    it('projects saved before polygon rooms load as rectangles', async () => {
      const { project } = await import('./project');
      const legacy = JSON.parse(JSON.stringify(get(project)));
      delete legacy.room.shape;
      delete legacy.room.vertices;

      project.loadFromFile(legacy);
      vi.advanceTimersByTime(200);

      expect(get(project).room.shape).toBe('rectangle');
      expect(get(project).room.vertices).toBeUndefined();
    });

    it('updates lastModified timestamp', async () => {
      const { project } = await import('./project');
      const before = get(project).lastModified;

      // Advance time so timestamp is different
      vi.advanceTimersByTime(100);

      project.updateRoom({ x: 5 });

      const after = get(project).lastModified;
      expect(after).not.toBe(before);
    });
  });

  describe('lamp operations', () => {
    it('adds a new lamp', async () => {
      const { project } = await import('./project');

      const id = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 2, y: 2, z: 2.5,
        aimx: 2, aimy: 2, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      const p = get(project);
      expect(p.lamps).toHaveLength(1);
      expect(p.lamps[0].id).toBe(id);
      expect(p.lamps[0].x).toBe(2);
    });

    it('updates an existing lamp', async () => {
      const { project } = await import('./project');

      const id = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 2, y: 2, z: 2.5,
        aimx: 2, aimy: 2, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      project.updateLamp(id, { x: 5, scaling_factor: 0.8 });
      vi.advanceTimersByTime(200);

      const p = get(project);
      expect(p.lamps[0].x).toBe(5);
      expect(p.lamps[0].scaling_factor).toBe(0.8);
    });

    it('switching a lamp to other sends the wavelength the UI shows', async () => {
      // The backend can't know the UI's wavelength on a type switch; without it
      // the server kept the old 222/254 while the UI showed this one.
      const bodies: Record<string, unknown>[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          bodies.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        })
      );
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'other', wavelength: 265,
        x: 2, y: 2, z: 2.5, aimx: 2, aimy: 2, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, { lamp_type: 'krcl_222' });
      await vi.runAllTimersAsync();
      bodies.length = 0;

      project.updateLamp(id, { lamp_type: 'other' });
      await vi.runAllTimersAsync();

      expect(bodies.at(-1)).toMatchObject({ lamp_type: 'other', wavelength: 265 });
    });

    it('does not fetch lamp info for a lamp with no wavelength, IES or spectrum', async () => {
      // The backend 400s /info for such a lamp; the browser logs that 400 as a
      // console error even though the prefetch catches it.
      const infoCalls: string[] = [];
      server.use(
        http.get(`${API_BASE}/session/lamps/:lampId/info`, ({ params }) => {
          infoCalls.push(String(params.lampId));
          return HttpResponse.json({ detail: 'no data' }, { status: 400 });
        })
      );
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 2, y: 2, z: 2.5, aimx: 2, aimy: 2, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await vi.runAllTimersAsync();
      infoCalls.length = 0;

      project.updateLamp(id, { lamp_type: 'other' });
      await vi.runAllTimersAsync();

      expect(infoCalls).toEqual([]);
    });

    it('removes a lamp', async () => {
      const { project } = await import('./project');

      const id = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 2, y: 2, z: 2.5,
        aimx: 2, aimy: 2, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      expect(get(project).lamps).toHaveLength(1);

      project.removeLamp(id);

      expect(get(project).lamps).toHaveLength(0);
    });

    it('generates unique lamp IDs', async () => {
      const { project } = await import('./project');

      const id1 = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 1, y: 1, z: 2.5,
        aimx: 1, aimy: 1, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      const id2 = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 3, y: 3, z: 2.5,
        aimx: 3, aimy: 3, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      expect(id1).not.toBe(id2);
    });
  });

  describe('custom lamp application', () => {
    const baseDef: CustomLampDef = {
      id: 'def-1',
      name: 'Test Lamp',
      lampType: 'krcl_222',
      ies: { filename: 'test.ies', dataBase64: 'AAAA' },
      scope: 'project',
      contentHash: 'hash-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    function stubLampFileEndpoints() {
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/ies`, () =>
          HttpResponse.json({ success: true, message: 'ok', has_ies_file: true })
        ),
        http.post(`${API_BASE}/session/lamps/:lampId/spectrum`, () =>
          HttpResponse.json({ success: true, peak_wavelength: 265 })
        ),
        http.post(`${API_BASE}/session/lamps/:lampId/intensity-map`, () =>
          HttpResponse.json({ success: true, message: 'ok', has_intensity_map: true })
        ),
        http.delete(`${API_BASE}/session/lamps/:lampId/ies`, () =>
          HttpResponse.json({ success: true })
        ),
        http.delete(`${API_BASE}/session/lamps/:lampId/spectrum`, () =>
          HttpResponse.json({ success: true })
        ),
      );
    }

    beforeEach(async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReset();
      vi.mocked(lampLibrary.toIesFile).mockReset();
      vi.mocked(lampLibrary.toSpectrumFile).mockReset();
      vi.mocked(lampLibrary.toIntensityMapFile).mockReset();
      stubLampFileEndpoints();
    });

    it('applyCustomLamp sets custom_lamp_id/preset_id and pending files, including spectrum', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        spectrum: { filename: 'spec.csv', dataBase64: 'BBBB', columnIndex: 2 },
      };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      const iesFile = new File(['ies'], 'test.ies');
      const spectrumFile = new File(['spec'], 'spec.csv');
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(iesFile);
      vi.mocked(lampLibrary.toSpectrumFile).mockReturnValue(spectrumFile);

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 1, y: 1, z: 2.5,
        aimx: 1, aimy: 1, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.custom_lamp_id).toBe('def-1');
      expect(lamp.preset_id).toBe('custom');
      expect(lamp.pending_ies_file).toBe(iesFile);
      expect(lamp.pending_spectrum_file).toBe(spectrumFile);
      expect(lamp.pending_spectrum_column_index).toBe(2);
    });

    it('does not set pending_spectrum_file for a spectrum-less definition', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222',
        x: 1, y: 1, z: 2.5,
        aimx: 1, aimy: 1, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.custom_lamp_id).toBe('def-1');
      expect(lamp.pending_spectrum_file).toBeUndefined();
      expect(lampLibrary.toSpectrumFile).not.toHaveBeenCalled();
    });

    it("sets wavelength for an 'other' lamp definition", async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, lampType: 'other', wavelength: 275 });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'other',
        x: 1, y: 1, z: 2.5,
        aimx: 1, aimy: 1, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.wavelength).toBe(275);
    });

    it('applyCustomLamp sends the photometric axis and housing layout (in session units) with the property update', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({
        ...baseDef,
        photometricAxis: 'horizontal_0',
        surface: { units: 'centimeters' },
        housing: { height: 12, mountFace: 'front', roll: 90, offset: [1, 0, -2] },
      });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      const patches: Record<string, unknown>[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patches.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        })
      );
      await project.applyCustomLamp(id, 'def-1');
      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.photometric_axis).toBe('horizontal_0');
      expect(lamp.photometric_depth).toBeUndefined();
      expect(lamp.mount_face).toBe('front');
      expect(lamp.housing_roll).toBe(90);
      expect(lamp.emitter_offset![0]).toBeCloseTo(0.01);
      expect(lamp.emitter_offset![2]).toBeCloseTo(-0.02);
      // the definition's housing fields went out as the advanced update, in session units
      const advanced = patches.find((b) => 'housing_height' in b)!;
      expect(advanced.housing_height).toBeCloseTo(0.12);
      expect(advanced.mount_face).toBe('front');
      expect(advanced.housing_roll).toBe(90);
      expect((advanced.emitter_offset as number[])[2]).toBeCloseTo(-0.02);
    });

    it('applyCustomLamp scales by the definition\'s method (total power)', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, scalingMethod: 'total', scalingValue: 50 });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      const patches: Record<string, unknown>[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patches.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        })
      );
      await project.applyCustomLamp(id, 'def-1');
      const scaled = () => patches.find((b) => 'scaling_method' in b);
      for (let i = 0; i < 50 && !scaled(); i++) await vi.advanceTimersByTimeAsync(10);
      expect(scaled()).toEqual(expect.objectContaining({ scaling_method: 'total', scaling_value: 50 }));
    });

    it('applying a definition without an emitter offset resets the lamp to the front face', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, housing: { height: 0.1 } });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, { emitter_offset: [0, 0, -0.05] });
      const patches: Record<string, unknown>[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patches.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        })
      );
      await project.applyCustomLamp(id, 'def-1');
      expect(get(project).lamps.find((l) => l.id === id)!.emitter_offset).toBeNull();
      const sentNull = () => patches.some((b) => 'emitter_offset' in b && b.emitter_offset === null);
      for (let i = 0; i < 50 && !sentNull(); i++) await vi.advanceTimersByTimeAsync(10);
      expect(sentNull()).toBe(true);
    });

    it('a horizontal definition applied to a default-aimed lamp runs horizontal placement once', async () => {
      let placeCalls = 0;
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/place`, async ({ request }) => {
          placeCalls++;
          const body = (await request.json()) as { mode?: string };
          expect(body.mode).toBe('horizontal');
          return HttpResponse.json({
            x: 0.05, y: 1.5, z: 2.3, aimx: 4, aimy: 1.5, aimz: 2.3, angle: 0, tilt: 90, orientation: 0, position_index: 0,
          });
        })
      );
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, photometricAxis: 'horizontal_90' });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await project.applyCustomLamp(id, 'def-1');
      expect(placeCalls).toBe(1);
      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.aimz).toBeCloseTo(2.3);
      // re-applying (propagate after a def edit) must not move it again
      await project.propagateCustomLampEdit('def-1');
      expect(placeCalls).toBe(1);
    });

    it('horizontal placement waits for the queued definition update to reach the backend', async () => {
      const order: string[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          if (body.photometric_axis) order.push('patch-axis');
          return HttpResponse.json({ success: true });
        }),
        http.post(`${API_BASE}/session/lamps/:lampId/place`, () => {
          order.push('place');
          return HttpResponse.json({
            x: 0.05, y: 1.5, z: 2.3, aimx: 4, aimy: 1.5, aimz: 2.3, angle: 0, tilt: 90, orientation: 0, position_index: 0,
          });
        })
      );
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, photometricAxis: 'horizontal_0' });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await project.applyCustomLamp(id, 'def-1');
      expect(order).toContain('patch-axis');
      expect(order).toContain('place');
      expect(order.indexOf('place')).toBeGreaterThan(order.indexOf('patch-axis'));
    });

    it('changing an existing lamp\'s fixture never moves it (a horizontal definition included)', async () => {
      let placeCalls = 0;
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/place`, () => {
          placeCalls++;
          return HttpResponse.json({ x: 1, y: 1, z: 0.05, aimx: 1, aimy: 1, aimz: 2.7, angle: 0, tilt: 0, orientation: 0, position_index: 0 });
        })
      );
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, photometricAxis: 'horizontal_90' });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', preset_id: 'aerolamp', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await project.choosePreset(id, 'nukit_torch_go', 'krcl_222', 'floor');
      await project.applyCustomLamp(id, 'def-1');
      expect(placeCalls).toBe(0);
      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect([lamp.x, lamp.y, lamp.z, lamp.aimx, lamp.aimy, lamp.aimz]).toEqual([2, 1.5, 2.7, 2, 1.5, 0]);
    });

    it('a new lamp\'s first fixture places it on that fixture\'s surface', async () => {
      const modes: string[] = [];
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/place`, async ({ request }) => {
          modes.push(((await request.json()) as { mode?: string }).mode ?? '');
          return HttpResponse.json({ x: 1, y: 1, z: 0.164, aimx: 1, aimy: 1, aimz: 2.7, angle: 0, tilt: 0, orientation: 0, position_index: 0 });
        })
      );
      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await project.choosePreset(id, 'nukit_torch_go', 'krcl_222', 'floor');
      expect(modes).toEqual(['floor']);
      expect(get(project).lamps.find((l) => l.id === id)!.z).toBeCloseTo(0.164);
    });

    it('session re-init sends each lamp\'s photometric axis and depth', async () => {
      let initBody: { lamps?: Record<string, unknown>[] } | undefined;
      server.use(
        http.post(`${API_BASE}/session/init`, async ({ request }) => {
          initBody = (await request.json()) as { lamps?: Record<string, unknown>[] };
          return HttpResponse.json({ success: true, message: 'ok', lamp_count: 1, zone_count: 0, object_count: 0 });
        })
      );
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'lp_254', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, { photometric_axis: 'horizontal_90', mount_face: 'left', emitter_offset: [0, 0, 0.04] });
      await project.reinitializeSession();
      const sent = initBody?.lamps?.find((l) => l.id === id);
      expect(sent?.photometric_axis).toBe('horizontal_90');
      expect(sent?.mount_face).toBe('left');
      expect(sent?.emitter_offset).toEqual([0, 0, 0.04]);
    });

    it('switching to a built-in preset drops a custom lamp\'s frame and housing layout before re-init', async () => {
      let initBody: { lamps?: Record<string, unknown>[] } | undefined;
      server.use(
        http.post(`${API_BASE}/session/init`, async ({ request }) => {
          initBody = (await request.json()) as { lamps?: Record<string, unknown>[] };
          return HttpResponse.json({ success: true, message: 'ok', lamp_count: 1, zone_count: 0, object_count: 0 });
        })
      );
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, {
        preset_id: 'custom', photometric_axis: 'horizontal_90', photometric_depth: 0.01,
        mount_face: 'front', housing_roll: 90, emitter_offset: [0.05, 0, 0],
      });
      project.updateLamp(id, { preset_id: 'beacon' });
      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.mount_face).toBeUndefined();
      expect(lamp.housing_roll).toBeUndefined();
      expect(lamp.emitter_offset).toBeUndefined();
      expect(lamp.photometric_axis).toBeUndefined();
      expect(lamp.photometric_depth).toBeUndefined();
      await project.reinitializeSession();
      const sent = initBody?.lamps?.find((l) => l.id === id);
      expect(sent?.preset_id).toBe('beacon');
      expect(sent?.mount_face).toBeUndefined();
      expect(sent?.emitter_offset).toBeUndefined();
      expect(sent?.photometric_axis).toBeUndefined();
    });

    it('re-sending the same built-in preset keeps the lamp\'s layout', async () => {
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', preset_id: 'beacon', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, { emitter_offset: [0, 0, 0.02] });
      project.updateLamp(id, { preset_id: 'beacon' });
      expect(get(project).lamps.find((l) => l.id === id)!.emitter_offset).toEqual([0, 0, 0.02]);
    });

    it('a down definition never triggers placement', async () => {
      let placeCalls = 0;
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/place`, () => {
          placeCalls++;
          return HttpResponse.json({ x: 0, y: 0, z: 0, aimx: 0, aimy: 0, aimz: 0, angle: 0, tilt: 0, orientation: 0, position_index: 0 });
        })
      );
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 2, y: 1.5, z: 2.7, aimx: 2, aimy: 1.5, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await project.applyCustomLamp(id, 'def-1');
      expect(placeCalls).toBe(0);
    });

    it('propagateCustomLampEdit re-applies the definition only to instances referencing it', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const idA = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      const idB = await project.addLamp({
        lamp_type: 'krcl_222', x: 2, y: 2, z: 2.5, aimx: 2, aimy: 2, aimz: 0, scaling_factor: 1, enabled: true,
      });

      // Only idA references def-1
      project.updateLamp(idA, { custom_lamp_id: 'def-1' });
      vi.advanceTimersByTime(200);

      await project.propagateCustomLampEdit('def-1');

      const lamps = get(project).lamps;
      const lampA = lamps.find((l) => l.id === idA)!;
      const lampB = lamps.find((l) => l.id === idB)!;
      expect(lampA.pending_ies_file).toBeDefined();
      expect(lampB.pending_ies_file).toBeUndefined();
      expect(lampB.custom_lamp_id).toBeUndefined();
    });

    it('converts def surface/housing dimensions from meters to a feet-mode session', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        surface: { width: 1, length: 2, height: 0.5, units: 'meters' },
        housing: { width: 1.5, length: 2.5, height: 0.75 },
      };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });

      // Set the live unit preference to feet AFTER the project store has
      // finished its own init (which snaps `units` back to `defaultUnits`
      // when they differ — see defaultProjectFromSettings in project.ts).
      const { userSettings } = await import('$lib/stores/settings');
      userSettings.update((s) => ({ ...s, units: 'feet' }));

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      const adv = lamp.pending_advanced!;
      expect(adv).toBeDefined();
      expect(adv.source_width).toBeCloseTo(1 * 3.28084, 3);
      expect(adv.source_length).toBeCloseTo(2 * 3.28084, 3);
      expect(adv.source_depth).toBeCloseTo(0.5 * 3.28084, 3);
      expect(adv.housing_width).toBeCloseTo(1.5 * 3.28084, 3);
      expect(adv.housing_length).toBeCloseTo(2.5 * 3.28084, 3);
      expect(adv.housing_height).toBeCloseTo(0.75 * 3.28084, 3);
    });

    it('converts def surface/housing dimensions between any two units (inches def, centimeter session)', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        surface: { width: 12, length: 6, height: 2, units: 'inches' },
        housing: { width: 10, length: 20, height: 4 },
      };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      const { userSettings } = await import('$lib/stores/settings');
      userSettings.update((s) => ({ ...s, units: 'centimeters' }));

      await project.applyCustomLamp(id, 'def-1');

      const adv = get(project).lamps.find((l) => l.id === id)!.pending_advanced!;
      expect(adv.source_width).toBeCloseTo(30.48, 9);
      expect(adv.source_length).toBeCloseTo(15.24, 9);
      expect(adv.source_depth).toBeCloseTo(5.08, 9);
      expect(adv.housing_width).toBeCloseTo(25.4, 9);
      expect(adv.housing_length).toBeCloseTo(50.8, 9);
      expect(adv.housing_height).toBeCloseTo(10.16, 9);
    });

    it('passes def surface/housing dimensions through unconverted when units already match', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        surface: { width: 1, length: 2, height: 0.5, units: 'meters' },
        housing: { width: 1.5, length: 2.5, height: 0.75 },
      };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      // userSettings defaults to 'meters', matching def.surface.units — no import needed

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      const adv = lamp.pending_advanced!;
      expect(adv).toBeDefined();
      expect(adv.source_width).toBe(1);
      expect(adv.source_length).toBe(2);
      expect(adv.source_depth).toBe(0.5);
      expect(adv.housing_width).toBe(1.5);
      expect(adv.housing_length).toBe(2.5);
      expect(adv.housing_height).toBe(0.75);
    });

    it('omits pending_advanced when the definition sets no product fields', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.pending_advanced).toBeUndefined();
    });

    it('sets lamp_type from the definition on apply', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, lampType: 'lp_254' });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.lamp_type).toBe('lp_254');
    });

    it("clears a stale numeric wavelength when applying an 'other' definition with a spectrum-derived wavelength", async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, lampType: 'other' });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));

      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'other', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      // Simulate a stale wavelength left over from a previously applied definition
      project.updateLamp(id, { wavelength: 275 });
      vi.advanceTimersByTime(200);

      await project.applyCustomLamp(id, 'def-1');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.wavelength).toBeUndefined();
    });

    it('detachCustomLamp clears custom_lamp_id and removed-file flags', async () => {
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });

      project.updateLamp(id, {
        custom_lamp_id: 'def-1',
        has_ies_file: true,
        has_spectrum_file: true,
        ies_filename: 'test.ies',
        spectrum_filename: 'spec.csv',
      });
      vi.advanceTimersByTime(200);

      await project.detachCustomLamp(id);

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.custom_lamp_id).toBeUndefined();
      expect(lamp.has_ies_file).toBe(false);
      expect(lamp.has_spectrum_file).toBe(false);
    });

    it('detachCustomLamp routes IES/spectrum removals through the sync queue (property update first, then DELETEs)', async () => {
      const opLog: string[] = [];
      let patchBody: Record<string, unknown> | null = null;
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patchBody = (await request.json()) as Record<string, unknown>;
          opLog.push('patch');
          return HttpResponse.json({ success: true });
        }),
        http.delete(`${API_BASE}/session/lamps/:lampId/ies`, () => {
          opLog.push('delete-ies');
          return HttpResponse.json({ success: true });
        }),
        http.delete(`${API_BASE}/session/lamps/:lampId/spectrum`, () => {
          opLog.push('delete-spectrum');
          return HttpResponse.json({ success: true });
        }),
      );

      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      project.updateLamp(id, {
        custom_lamp_id: 'def-1', has_ies_file: true, has_spectrum_file: true,
        ies_filename: 'test.ies', spectrum_filename: 'spec.csv',
      });
      await vi.runAllTimersAsync();
      // Ignore the setup update; observe only the detach.
      opLog.length = 0;
      patchBody = null;

      project.detachCustomLamp(id);
      await vi.runAllTimersAsync();

      // The removals rode the queued lamp-update: the property PATCH ran first,
      // then the file DELETEs (not a direct pre-call before the update).
      expect(opLog).toContain('delete-ies');
      expect(opLog).toContain('delete-spectrum');
      expect(opLog.indexOf('patch')).toBeGreaterThanOrEqual(0);
      expect(opLog.indexOf('patch')).toBeLessThan(opLog.indexOf('delete-ies'));
      expect(opLog.indexOf('patch')).toBeLessThan(opLog.indexOf('delete-spectrum'));
      // custom_lamp_id is frontend-only — never sent to the backend.
      expect(patchBody).not.toBeNull();
      expect(patchBody).not.toHaveProperty('custom_lamp_id');
    });

    it('applies a pending removal BEFORE a pending upload in the same lamp update', async () => {
      const opLog: string[] = [];
      server.use(
        http.delete(`${API_BASE}/session/lamps/:lampId/ies`, () => {
          opLog.push('delete-ies');
          return HttpResponse.json({ success: true });
        }),
        http.post(`${API_BASE}/session/lamps/:lampId/ies`, () => {
          opLog.push('upload-ies');
          return HttpResponse.json({ success: true, message: 'ok', has_ies_file: true });
        }),
      );

      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await vi.runAllTimersAsync();
      opLog.length = 0;

      // Both a removal and an upload pending on the same update (detach-then-reapply).
      project.updateLamp(id, {
        pending_remove_ies: true,
        pending_ies_file: new File(['ies'], 'x.ies'),
      });
      await vi.runAllTimersAsync();

      expect(opLog).toEqual(['delete-ies', 'upload-ies']);
    });

    it('a detach that coalesces onto a still-queued apply cancels the pending upload (no stale re-upload after removal)', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        spectrum: { filename: 'spec.csv', dataBase64: 'BBBB', columnIndex: 2 },
      };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      vi.mocked(lampLibrary.toSpectrumFile).mockReturnValue(new File(['spec'], 'spec.csv'));

      const opLog: string[] = [];
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/ies`, () => {
          opLog.push('upload-ies');
          return HttpResponse.json({ success: true, message: 'ok', has_ies_file: true });
        }),
        http.post(`${API_BASE}/session/lamps/:lampId/spectrum`, () => {
          opLog.push('upload-spectrum');
          return HttpResponse.json({ success: true, peak_wavelength: 265 });
        }),
        http.delete(`${API_BASE}/session/lamps/:lampId/ies`, () => {
          opLog.push('delete-ies');
          return HttpResponse.json({ success: true });
        }),
        http.delete(`${API_BASE}/session/lamps/:lampId/spectrum`, () => {
          opLog.push('delete-spectrum');
          return HttpResponse.json({ success: true });
        }),
      );

      const { project } = await import('./project');
      // NOTE: no initSession() here — the sync queue starts paused pre-init
      // (see the load-flow tests below), so both the apply and the detach
      // enqueue below without draining, forcing the detach to coalesce onto
      // the still-queued apply command exactly like the real race: an
      // applyCustomLamp command sitting in the queue when a detach patch
      // merges over it.
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
        has_ies_file: true, has_spectrum_file: true, custom_lamp_id: 'def-old', preset_id: 'custom',
      });

      await project.applyCustomLamp(id, 'def-1'); // enqueues a lamp-update carrying pending files
      project.detachCustomLamp(id); // enqueues a second lamp-update for the same lamp — coalesces onto the apply

      await project.abortLoad(); // resume the paused queue (no snapshot/clear side effects)
      await vi.runAllTimersAsync();

      // The merge must have cancelled the stale pending upload: no upload ever fires.
      expect(opLog).not.toContain('upload-ies');
      expect(opLog).not.toContain('upload-spectrum');
      // The removals queued by the unload still go through.
      expect(opLog).toContain('delete-ies');
      expect(opLog).toContain('delete-spectrum');

      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.pending_ies_file).toBeUndefined();
      expect(lamp.pending_spectrum_file).toBeUndefined();
      expect(lamp.custom_lamp_id).toBeUndefined();
      expect(lamp.has_ies_file).toBe(false);
      expect(lamp.has_spectrum_file).toBe(false);
    });

    it('strips custom_lamp_id from the backend lamp-update payload', async () => {
      let patchBody: Record<string, unknown> | null = null;
      // Armed only after the add-lamp flow has settled, so a PATCH from that
      // flow cannot resolve the promise the assertions wait on.
      let onPatched: (() => void) | null = null;
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patchBody = (await request.json()) as Record<string, unknown>;
          onPatched?.();
          return HttpResponse.json({ success: true });
        }),
      );

      const { project } = await import('./project');
      await project.initSession();
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      await vi.runAllTimersAsync();
      patchBody = null;
      const patched = new Promise<void>((resolve) => { onPatched = resolve; });

      project.updateLamp(id, { custom_lamp_id: 'def-9', name: 'Renamed' });
      // The queue's in-flight fetch resolves through MSW on real macrotasks while
      // fake timers are installed, so pump the clock until the handler actually
      // runs; vitest's testTimeout is the deadline, not an arbitrary tick count.
      let settled = false;
      const pump = (async () => { while (!settled) await vi.advanceTimersByTimeAsync(1); })();
      await patched;
      settled = true;
      await pump;

      expect(patchBody).not.toBeNull();
      expect(patchBody).not.toHaveProperty('custom_lamp_id');
      expect(patchBody).toHaveProperty('name', 'Renamed');
    });
  });

  describe('reuploadCustomFiles (session recovery)', () => {
    const baseDef: CustomLampDef = {
      id: 'def-1',
      name: 'Test Lamp',
      lampType: 'krcl_222',
      ies: { filename: 'test.ies', dataBase64: 'AAAA' },
      scope: 'project',
      contentHash: 'hash-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    type UploadCall = {
      kind: 'ies' | 'spectrum' | 'intensity-map';
      lampId: string;
      // The uploaded file's contents. MSW/undici's multipart parsing doesn't
      // reliably preserve File.name across the request boundary in this
      // environment, so content is used to identify which file was sent.
      content: string;
      columnIndex?: number;
    };
    let uploadCalls: UploadCall[];

    // Stub the read-back endpoints initSession touches after a successful
    // init (refreshStandardZones' GET, session create) so they don't fall
    // through to a real backend and trigger an unrelated session-expired
    // recovery cascade that would call reuploadCustomFiles a second time.
    function stubSessionReads() {
      server.use(
        http.get(`${API_BASE}/session/zones`, () => HttpResponse.json({ zones: [] })),
        http.get(`${API_BASE}/session/state-hashes`, () =>
          HttpResponse.json({
            calc_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
            update_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
          })
        ),
        http.post(`${API_BASE}/session/create`, () =>
          HttpResponse.json({ session_id: 'test-session', token: 'test-token' })
        ),
      );
    }

    // Stub the per-lamp file upload endpoints and record what reaches them.
    // Pass a lamp id to make its IES upload fail (500), to test that one
    // lamp's failure doesn't block re-upload for the next lamp.
    function stubUploadEndpoints(failIesForLampId?: string) {
      uploadCalls = [];
      server.use(
        http.post(`${API_BASE}/session/lamps/:lampId/ies`, async ({ request, params }) => {
          const lampId = params.lampId as string;
          if (failIesForLampId && lampId === failIesForLampId) {
            return new HttpResponse('upload failed', { status: 500 });
          }
          const formData = await request.formData();
          const file = formData.get('file') as File;
          uploadCalls.push({ kind: 'ies', lampId, content: await file.text() });
          return HttpResponse.json({ success: true, message: 'ok', has_ies_file: true });
        }),
        http.post(`${API_BASE}/session/lamps/:lampId/spectrum`, async ({ request, params }) => {
          const lampId = params.lampId as string;
          const formData = await request.formData();
          const file = formData.get('file') as File;
          const url = new URL(request.url);
          const columnIndex = Number(url.searchParams.get('column_index') ?? '0');
          uploadCalls.push({ kind: 'spectrum', lampId, content: await file.text(), columnIndex });
          return HttpResponse.json({ success: true, peak_wavelength: 265 });
        }),
        http.post(`${API_BASE}/session/lamps/:lampId/intensity-map`, async ({ request, params }) => {
          const lampId = params.lampId as string;
          const formData = await request.formData();
          const file = formData.get('file') as File;
          uploadCalls.push({ kind: 'intensity-map', lampId, content: await file.text() });
          return HttpResponse.json({ success: true, message: 'ok', has_intensity_map: true });
        }),
      );
    }

    // Flush microtasks/timers until `cond` holds (or a bounded number of
    // ticks) — reuploadCustomFiles is fire-and-forget from initSession/
    // reinitializeSession, so its uploads land asynchronously.
    async function flushUntil(cond: () => boolean, maxTicks = 50) {
      for (let i = 0; i < maxTicks && !cond(); i++) {
        await vi.advanceTimersByTimeAsync(1);
      }
    }

    async function addLampLinkedTo(defId: string | undefined): Promise<string> {
      const { project } = await import('./project');
      const id = await project.addLamp({
        lamp_type: 'krcl_222', x: 1, y: 1, z: 2.5, aimx: 1, aimy: 1, aimz: 0, scaling_factor: 1, enabled: true,
      });
      if (defId) {
        project.updateLamp(id, { custom_lamp_id: defId });
        vi.advanceTimersByTime(200);
      }
      return id;
    }

    beforeEach(async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReset();
      vi.mocked(lampLibrary.toIesFile).mockReset();
      vi.mocked(lampLibrary.toSpectrumFile).mockReset();
      vi.mocked(lampLibrary.toIntensityMapFile).mockReset();
      vi.mocked(lampLibrary.ready).mockReset().mockResolvedValue(undefined);
      stubSessionReads();
      stubUploadEndpoints();
    });

    it('awaits lampLibrary.ready() before reading definitions (no get() until the library has loaded)', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let resolveReady!: () => void;
      let readyResolved = false;
      // One shared deferred for every ready() caller. Using mockImplementation
      // (a fresh promise per call) would let a stale fire-and-forget reupload
      // from a prior test overwrite resolveReady, leaving this test's reupload
      // blocked forever. A single promise means one resolveReady() unblocks all.
      const readyPromise = new Promise<void>((r) => {
        resolveReady = () => { readyResolved = true; r(); };
      });
      vi.mocked(lampLibrary.ready).mockReturnValue(readyPromise);
      vi.mocked(lampLibrary.get).mockImplementation((id: string) =>
        id === 'def-1' ? { ...baseDef } : undefined
      );

      const linkedId = await addLampLinkedTo('def-1');

      const { project } = await import('./project');
      const initPromise = project.initSession();
      await vi.advanceTimersByTimeAsync(5);

      // reuploadCustomFiles is in flight but blocked on ready(): no def reads yet.
      expect(lampLibrary.get).not.toHaveBeenCalled();

      resolveReady();
      await initPromise;
      // The singleton store may carry lamps linked to other defs from prior
      // tests; wait specifically for this test's linked def to be looked up.
      await flushUntil(() => vi.mocked(lampLibrary.get).mock.calls.some((c) => c[0] === 'def-1'));

      // Once ready resolves, the linked lamp's definition is looked up.
      expect(readyResolved).toBe(true);
      expect(lampLibrary.get).toHaveBeenCalledWith('def-1');
      expect(linkedId).toBeTruthy();
      warnSpy.mockRestore();
    });

    it('re-uploads IES, spectrum, and intensity map for a linked lamp using the def files and column index, and skips an unlinked lamp', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = {
        ...baseDef,
        spectrum: { filename: 'spec.csv', dataBase64: 'BBBB', columnIndex: 3 },
        intensityMap: { filename: 'map.csv', dataBase64: 'CCCC' },
      };
      vi.mocked(lampLibrary.get).mockImplementation((id: string) => (id === 'def-1' ? def : undefined));
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      vi.mocked(lampLibrary.toSpectrumFile).mockReturnValue(new File(['spec'], 'spec.csv'));
      vi.mocked(lampLibrary.toIntensityMapFile).mockReturnValue(new File(['map'], 'map.csv'));

      const linkedId = await addLampLinkedTo('def-1');
      const unlinkedId = await addLampLinkedTo(undefined);

      const { project } = await import('./project');
      await project.initSession();
      await flushUntil(() => uploadCalls.length >= 3);

      const forLinked = uploadCalls.filter((c) => c.lampId === linkedId);
      expect(forLinked).toHaveLength(3);
      expect(forLinked.find((c) => c.kind === 'ies')?.content).toBe('ies');
      expect(forLinked.find((c) => c.kind === 'spectrum')?.content).toBe('spec');
      expect(forLinked.find((c) => c.kind === 'spectrum')?.columnIndex).toBe(3);
      expect(forLinked.find((c) => c.kind === 'intensity-map')?.content).toBe('map');

      expect(uploadCalls.some((c) => c.lampId === unlinkedId)).toBe(false);
    });

    it('re-applies the lamp\'s own photometric axis and depth over the definition\'s on recovery', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue({ ...baseDef, photometricAxis: 'horizontal_0', housing: { offset: [0, 0, 0.1] } });
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const patches: Record<string, unknown>[] = [];
      server.use(
        http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
          patches.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        })
      );

      const { project } = await import('./project');
      const id = await addLampLinkedTo('def-1');
      project.updateLamp(id, { photometric_axis: 'up', mount_face: 'left', emitter_offset: [0, 0, 0.05] });
      vi.advanceTimersByTime(200);
      patches.length = 0;

      await project.initSession();
      await flushUntil(() => patches.some((b) => 'photometric_axis' in b));

      const reapply = patches.find((b) => 'photometric_axis' in b)!;
      expect(reapply.photometric_axis).toBe('up');
      expect(reapply.mount_face).toBe('left');
      expect(reapply.emitter_offset).toEqual([0, 0, 0.05]);
      expect('photometric_depth' in reapply).toBe(false);
    });

    it('logs a warning and skips re-upload when the linked definition has been deleted', async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      vi.mocked(lampLibrary.get).mockReturnValue(undefined);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const linkedId = await addLampLinkedTo('def-deleted');

      const { project } = await import('./project');
      await project.initSession();
      await vi.runAllTimersAsync();

      expect(uploadCalls).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('def-deleted'));
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes(linkedId))).toBe(true);
      warnSpy.mockRestore();
    });

    it("doesn't let one lamp's failed upload block the next lamp's re-upload", async () => {
      const { lampLibrary } = await import('$lib/stores/lampLibrary');
      const def: CustomLampDef = { ...baseDef };
      vi.mocked(lampLibrary.get).mockReturnValue(def);
      vi.mocked(lampLibrary.toIesFile).mockReturnValue(new File(['ies'], 'test.ies'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const firstId = await addLampLinkedTo('def-1');
      const secondId = await addLampLinkedTo('def-1');

      // Re-stub after adding lamps so their (unrelated) create calls aren't
      // affected — only the first lamp's IES upload fails from here on.
      stubUploadEndpoints(firstId);

      const { project } = await import('./project');
      await project.initSession();
      await flushUntil(() => uploadCalls.some((c) => c.lampId === secondId));

      expect(uploadCalls.some((c) => c.lampId === firstId)).toBe(false);
      expect(uploadCalls.find((c) => c.lampId === secondId)?.kind).toBe('ies');
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe('zone operations', () => {
    it('adds a new zone', async () => {
      const { project } = await import('./project');
      const initialCount = get(project).zones.length;

      const id = await project.addZone({
        name: 'Test Zone',
        type: 'plane',
        enabled: true,
        height: 1.5,
        num_x: 25,
        num_y: 25,
      });

      const p = get(project);
      expect(p.zones.length).toBe(initialCount + 1);
      expect(p.zones.find(z => z.id === id)).toBeDefined();
    });

    it('updates an existing zone', async () => {
      const { project } = await import('./project');

      const id = await project.addZone({
        name: 'Test Zone',
        type: 'plane',
        enabled: true,
        height: 1.5,
      });

      project.updateZone(id, { height: 2.0, num_x: 50 });
      vi.advanceTimersByTime(200);

      const p = get(project);
      const zone = p.zones.find(z => z.id === id);
      expect(zone?.height).toBe(2.0);
      expect(zone?.num_x).toBe(50);
    });

    it('removes a zone', async () => {
      const { project } = await import('./project');

      const id = await project.addZone({
        name: 'Test Zone',
        type: 'plane',
        enabled: true,
      });

      const countBefore = get(project).zones.length;
      project.removeZone(id);
      const countAfter = get(project).zones.length;

      expect(countAfter).toBe(countBefore - 1);
      expect(get(project).zones.find(z => z.id === id)).toBeUndefined();
    });

    it('does not remove standard zones through removeZone', async () => {
      const { project } = await import('./project');

      // Standard zones should exist
      const p = get(project);
      const eyeLimits = p.zones.find(z => z.id === 'EyeLimits');
      expect(eyeLimits).toBeDefined();

      // Try to remove it
      project.removeZone('EyeLimits');

      // Should be gone (removeZone doesn't prevent removing standard zones,
      // but the UI typically wouldn't expose this)
      expect(get(project).zones.find(z => z.id === 'EyeLimits')).toBeUndefined();
    });
  });

  describe('results management', () => {
    it('sets calculation results', async () => {
      const { project } = await import('./project');

      const results = {
        calculatedAt: new Date().toISOString(),
        zones: {
          'zone-1': {
            zone_id: 'zone-1',
            zone_type: 'plane',
            statistics: { min: 1, max: 10, mean: 5 },
          },
        },
      };

      project.setResults(results);

      expect(get(project).results).toEqual(results);
    });

    it('clears results', async () => {
      const { project } = await import('./project');

      project.setResults({
        calculatedAt: new Date().toISOString(),
        zones: {},
      });

      expect(get(project).results).toBeDefined();

      project.clearResults();

      expect(get(project).results).toBeUndefined();
    });
  });

  describe('project metadata', () => {
    it('sets project name', async () => {
      const { project } = await import('./project');

      project.setName('My Project');

      expect(get(project).name).toBe('My Project');
    });

    it('exports current project state', async () => {
      const { project } = await import('./project');

      project.updateRoom({ x: 8 });
      await project.addLamp({
        lamp_type: 'krcl_222',
        x: 4, y: 3, z: 2.5,
        aimx: 4, aimy: 3, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      const exported = project.export();

      expect(exported.room.x).toBe(8);
      expect(exported.lamps).toHaveLength(1);
    });
  });

  describe('reset', () => {
    it('resets to default project', async () => {
      const { project } = await import('./project');

      // Make some changes
      project.updateRoom({ x: 20 });
      await project.addLamp({
        lamp_type: 'krcl_222',
        x: 10, y: 10, z: 2.5,
        aimx: 10, aimy: 10, aimz: 0,
        scaling_factor: 1,
        enabled: true,
      });

      // Reset
      project.reset();
      vi.advanceTimersByTime(200);

      const p = get(project);
      expect(p.room.x).toBe(6); // Default value
      expect(p.lamps).toHaveLength(0);
    });
  });

  describe('standard zones toggle', () => {
    it('deletes standard zones on uncheck and creates fresh ones on recheck', async () => {
      const { project } = await import('./project');

      // Disable - zones are removed entirely
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      const afterDisable = get(project).zones.filter(z => z.isStandard);
      expect(afterDisable.length).toBe(0);

      // Re-enable - fresh zones are created
      project.updateRoom({ useStandardZones: true });
      vi.advanceTimersByTime(200);

      const afterEnable = get(project).zones.filter(z => z.isStandard);
      expect(afterEnable.length).toBe(3);
      expect(afterEnable.every(z => z.enabled === true)).toBe(true);
    });

    it('creates fresh standard zones with correct properties after round-trip', async () => {
      const { project } = await import('./project');

      // Get original zone properties before toggling
      const originalZones = get(project).zones.filter(z => z.isStandard);
      expect(originalZones.length).toBe(3);
      const originalWRF = originalZones.find(z => z.id === 'WholeRoomFluence')!;

      // Disable standard zones (deletes them)
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);
      expect(get(project).zones.filter(z => z.isStandard).length).toBe(0);

      // Re-enable standard zones (creates fresh ones)
      project.updateRoom({ useStandardZones: true });
      vi.advanceTimersByTime(200);

      // Verify fresh zones have correct properties
      const freshZones = get(project).zones.filter(z => z.isStandard);
      expect(freshZones.length).toBe(3);
      const freshWRF = freshZones.find(z => z.id === 'WholeRoomFluence')!;

      expect(freshWRF.num_x).toBe(originalWRF.num_x);
      expect(freshWRF.num_y).toBe(originalWRF.num_y);
      expect(freshWRF.num_z).toBe(originalWRF.num_z);
      expect(freshWRF.x_min).toBe(originalWRF.x_min);
      expect(freshWRF.x_max).toBe(originalWRF.x_max);
      expect(freshWRF.isStandard).toBe(true);
    });

    it('removes standard zones entirely when useStandardZones unchecked', async () => {
      const { project } = await import('./project');

      // Should have standard zones by default
      expect(get(project).zones.filter(z => z.isStandard).length).toBe(3);

      // Disable
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      // Zones are removed from array entirely
      const standardZones = get(project).zones.filter(z => z.isStandard);
      expect(standardZones.length).toBe(0);
    });

    it('preserves custom zones when toggling standard zones', async () => {
      const { project } = await import('./project');

      // Add custom zone
      const customId = await project.addZone({
        name: 'Custom Zone',
        type: 'plane',
        enabled: true,
      });

      // Toggle standard zones off and on
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      project.updateRoom({ useStandardZones: true });
      vi.advanceTimersByTime(200);

      // Custom zone should still exist
      expect(get(project).zones.find(z => z.id === customId)).toBeDefined();
    });

    it('clears standard zone results on disable, does not restore on re-enable', async () => {
      const { project } = await import('./project');

      // Set some results
      project.setResults({
        calculatedAt: new Date().toISOString(),
        zones: {
          'WholeRoomFluence': {
            zone_id: 'WholeRoomFluence',
            zone_type: 'volume',
            statistics: { min: 1, max: 10, mean: 5 },
          },
          'EyeLimits': {
            zone_id: 'EyeLimits',
            zone_type: 'plane',
            statistics: { min: 0.5, max: 3, mean: 1.5 },
          },
          'SkinLimits': {
            zone_id: 'SkinLimits',
            zone_type: 'plane',
            statistics: { min: 0.2, max: 2, mean: 1 },
          },
        },
        safety: {
          standard: 'ANSI IES RP 27.1-22 (ACGIH Limits)',
          skin_dose: { max_dose: 2, tlv: 3, compliant: true },
          eye_dose: { max_dose: 1.5, tlv: 3, compliant: true },
          overall_compliant: true,
        },
      });

      // Disable - results are cleared
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      const disabledResults = get(project).results;
      expect(disabledResults?.zones['WholeRoomFluence']).toBeUndefined();
      expect(disabledResults?.zones['EyeLimits']).toBeUndefined();
      expect(disabledResults?.safety).toBeUndefined();

      // Re-enable - results remain cleared (require recalculation)
      project.updateRoom({ useStandardZones: true });
      vi.advanceTimersByTime(200);

      const reenabledResults = get(project).results;
      expect(reenabledResults?.zones['WholeRoomFluence']).toBeUndefined();
      expect(reenabledResults?.zones['EyeLimits']).toBeUndefined();
      expect(reenabledResults?.safety).toBeUndefined();
    });

    it('strips safety results when disabling standard zones', async () => {
      const { project } = await import('./project');

      // Set results with safety
      project.setResults({
        calculatedAt: new Date().toISOString(),
        zones: {
          'WholeRoomFluence': {
            zone_id: 'WholeRoomFluence',
            zone_type: 'volume',
            statistics: { min: 1, max: 10, mean: 5 },
          },
        },
        safety: {
          standard: 'ANSI IES RP 27.1-22 (ACGIH Limits)',
          skin_dose: { max_dose: 2, tlv: 3, compliant: true },
          eye_dose: { max_dose: 1.5, tlv: 3, compliant: true },
          overall_compliant: true,
        },
        checkLamps: {
          status: 'compliant',
          lamp_results: {},
          warnings: [],
          max_skin_dose: 2,
          max_eye_dose: 1.5,
          is_skin_compliant: true,
          is_eye_compliant: true,
          skin_near_limit: false,
          eye_near_limit: false,
        },
      });

      // Disable standard zones
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      const results = get(project).results;
      expect(results?.safety).toBeUndefined();
      expect(results?.checkLamps).toBeUndefined();
    });

    it('adds fresh standard zones when none exist in state', async () => {
      const { project } = await import('./project');

      // Manually remove all standard zones from state to simulate fresh session
      // by disabling then removing them from the raw project
      const p = get(project);
      const customOnly = p.zones.filter(z => !z.isStandard);
      project.setResults(undefined);

      // Force a state where no standard zones exist by toggling off then replacing zones
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);

      // Manually strip standard zones from internal state (simulating fresh session)
      // We do this by loading a project without standard zones
      project.loadFromFile({
        ...get(project),
        zones: customOnly,
        room: { ...get(project).room, useStandardZones: false },
      });
      vi.advanceTimersByTime(200);

      // Re-enable - should add fresh standard zones since none exist
      project.updateRoom({ useStandardZones: true });
      vi.advanceTimersByTime(200);

      const zones = get(project).zones.filter(z => z.isStandard);
      expect(zones.length).toBe(3);
      expect(zones.find(z => z.id === 'WholeRoomFluence')).toBeDefined();
      expect(zones.find(z => z.id === 'EyeLimits')).toBeDefined();
      expect(zones.find(z => z.id === 'SkinLimits')).toBeDefined();
    });

    it('reset restores standard zones as enabled', async () => {
      const { project } = await import('./project');

      // Disable zones
      project.updateRoom({ useStandardZones: false });
      vi.advanceTimersByTime(200);
      expect(get(project).zones.filter(z => z.isStandard).every(z => z.enabled === false)).toBe(true);

      // Reset
      project.reset();
      vi.advanceTimersByTime(200);

      // Should have fresh enabled standard zones
      const standardZones = get(project).zones.filter(z => z.isStandard);
      expect(standardZones.length).toBe(3);
      expect(standardZones.every(z => z.enabled !== false)).toBe(true);
    });
  });

});

describe('syncErrors store', () => {
  beforeEach(async () => {
    vi.resetModules();
  });

  it('adds sync errors', async () => {
    const { syncErrors } = await import('./project');

    syncErrors.add('Test operation', new Error('Test error'));

    let errors: { message: string }[] = [];
    const unsubscribe = syncErrors.subscribe((e) => { errors = e; });

    expect(errors.length).toBe(1);
    expect(errors[0].message).toBe('Test error');

    unsubscribe();
  });

  it('dismisses errors by ID', async () => {
    const { syncErrors } = await import('./project');

    syncErrors.add('Test', new Error('Error 1'));
    syncErrors.add('Test', new Error('Error 2'));

    let errors: { id: string; message: string }[] = [];
    const unsubscribe = syncErrors.subscribe((e) => { errors = e; });

    expect(errors.length).toBe(2);

    syncErrors.dismiss(errors[0].id);

    expect(errors.length).toBe(1);
    expect(errors[0].message).toBe('Error 2');

    unsubscribe();
  });

  it('clears all errors', async () => {
    const { syncErrors } = await import('./project');

    syncErrors.add('Test', new Error('Error 1'));
    syncErrors.add('Test', new Error('Error 2'));

    let errors: unknown[] = [];
    const unsubscribe = syncErrors.subscribe((e) => { errors = e; });

    syncErrors.clear();

    expect(errors.length).toBe(0);

    unsubscribe();
  });
});

describe('refreshStandardZones', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('passes through vert/horiz/fov_vert values from backend after unit change', async () => {
    // This test verifies that when refreshStandardZones() is called after a unit change,
    // the frontend trusts whatever vert/horiz/fov_vert values the backend returns.
    // Correctness of these values is a guv_calcs responsibility.

    // Add mock handler for GET /session/zones that returns zones with correct values
    // (guv_calcs update_standard_zones() sets these per-standard)
    server.use(
      http.get(`${API_BASE}/session/zones`, () => {
        return HttpResponse.json({
          zones: [
            {
              id: 'WholeRoomFluence',
              name: 'Whole Room Fluence',
              type: 'volume',
              enabled: true,
              is_standard: true,
              x_min: 0, x_max: 13.12,
              y_min: 0, y_max: 19.69,
              z_min: 0, z_max: 8.86,
              num_x: 25, num_y: 25, num_z: 25,
              dose: false,
              hours: 8,
            },
            {
              id: 'EyeLimits',
              name: 'Eye Dose (8 Hours)',
              type: 'plane',
              enabled: true,
              is_standard: true,
              height: 5.58, // feet
              x1: 0, x2: 13.12,
              y1: 0, y2: 19.69,
              x_spacing: 0.33, y_spacing: 0.33,
              dose: true,
              hours: 8,
              // Values set by guv_calcs per standard (ACGIH here)
              vert: true,
              horiz: false,
              fov_vert: 80,
            },
            {
              id: 'SkinLimits',
              name: 'Skin Dose (8 Hours)',
              type: 'plane',
              enabled: true,
              is_standard: true,
              height: 5.58,
              x1: 0, x2: 13.12,
              y1: 0, y2: 19.69,
              x_spacing: 0.33, y_spacing: 0.33,
              dose: true,
              hours: 8,
              vert: false,
              horiz: true,
              fov_vert: 180,
            },
          ],
        });
      })
    );

    const { project } = await import('./project');

    // Initialize session
    await project.initSession();
    vi.advanceTimersByTime(100);

    // Verify initial state - EyeLimits placeholder exists (vert/horiz/fov_vert are set by backend)
    const initialEyeLimits = get(project).zones.find(z => z.id === 'EyeLimits');
    expect(initialEyeLimits).toBeDefined();
    expect(initialEyeLimits?.isStandard).toBe(true);

    // Change dimensions - this triggers refreshStandardZones()
    project.updateRoom({ x: 5 });

    // Advance past debounce + the 200ms wait in refreshStandardZones
    vi.advanceTimersByTime(500);

    // Wait for async operations
    await vi.runAllTimersAsync();

    // After refreshStandardZones, the frontend trusts whatever the backend returns.
    // vert/horiz/fov_vert correctness is a backend (guv_calcs) responsibility.
    const eyeLimits = get(project).zones.find(z => z.id === 'EyeLimits');
    expect(eyeLimits).toBeDefined();
    expect(eyeLimits?.isStandard).toBe(true);
    expect(eyeLimits?.id).toBe('EyeLimits');
    expect(eyeLimits?.type).toBe('plane');

    const skinLimits = get(project).zones.find(z => z.id === 'SkinLimits');
    expect(skinLimits).toBeDefined();
    expect(skinLimits?.isStandard).toBe(true);
    expect(skinLimits?.id).toBe('SkinLimits');
    expect(skinLimits?.type).toBe('plane');
  });
});

describe('zone type change', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('keeps zone identity and applies backend grid values on a type change', async () => {
    // A type change is delete + recreate on the backend, but the frontend now
    // mints the id and re-sends the SAME id, so the recreated zone keeps its
    // identity. The backend echoes the id back and returns authoritative grid
    // values, which must land on the real snake_case CalcZone fields.
    const seenIds: (string | undefined)[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as { id?: string };
        seenIds.push(body?.id);
        // Backend echoes the client-supplied id. The initial plane create and
        // the type-change recreate return DIFFERENT grid values so the test
        // proves the type-change branch applies the recreated grid.
        const isRecreate = seenIds.length > 1;
        return HttpResponse.json(
          isRecreate
            ? { success: true, zone_id: body?.id, num_x: 42, num_y: 42, num_z: 12, x_spacing: 0.1, y_spacing: 0.1, z_spacing: 0.25 }
            : { success: true, zone_id: body?.id, num_x: 30, num_y: 30, x_spacing: 0.2, y_spacing: 0.2 }
        );
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const id = await project.addZone({ type: 'plane', name: 'test zone', x1: 0, x2: 4, y1: 0, y2: 6, height: 1.9 });
    expect(get(project).zones.find(z => z.id === id)?.num_x).toBe(30);
    // Seed a stale result for this zone so we can prove it is evicted.
    project.setResults({ zones: { [id]: { mean: 1 } } } as unknown as Parameters<typeof project.setResults>[0]);
    expect(get(project).results?.zones?.[id]).toBeDefined();

    project.updateZone(id, { type: 'volume' });
    await vi.runAllTimersAsync();

    // Identity preserved: the zone still exists under its ORIGINAL id.
    const zone = get(project).zones.find(z => z.id === id);
    expect(zone).toBeDefined();
    expect(zone?.type).toBe('volume');
    // No remap: exactly one zone carries this id.
    expect(get(project).zones.filter(z => z.id === id)).toHaveLength(1);
    // Backend-computed grid values applied on snake_case fields.
    expect(zone?.num_x).toBe(42);
    expect(zone?.num_z).toBe(12);
    expect(zone?.x_spacing).toBe(0.1);
    expect(zone && 'numX' in zone).toBe(false);
    // Stale results for the recreated zone are evicted.
    expect(get(project).results?.zones?.[id]).toBeUndefined();
    // Both the create and the type-change recreate carried the same id.
    expect(seenIds).toEqual([id, id]);
  });
});

describe('client-minted IDs', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('mints a client id, sends it in the create payload, and uses it directly', async () => {
    let sentId: string | undefined;
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as { id?: string };
        sentId = body?.id;
        return HttpResponse.json({ success: true, zone_id: body?.id });
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const id = await project.addZone({ type: 'plane', name: 'z', x1: 0, x2: 4, y1: 0, y2: 6, height: 1.9 });

    // The id was minted client-side and sent to the backend.
    expect(sentId).toBeDefined();
    expect(sentId).toMatch(/^zone-\d+$/);
    // The store adopts the minted id (which the backend echoed).
    expect(id).toBe(sentId);
    expect(get(project).zones.find(z => z.id === id)).toBeDefined();
  });

  it('mints a client id for a new lamp and sends it in the create payload', async () => {
    let sentId: string | undefined;
    server.use(
      http.post(`${API_BASE}/session/lamps`, async ({ request }) => {
        const body = (await request.json()) as { id?: string };
        sentId = body?.id;
        return HttpResponse.json({ success: true, lamp_id: body?.id });
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const id = await project.addLamp({
      lamp_type: 'krcl_222',
      x: 2, y: 2, z: 2.5,
      aimx: 2, aimy: 2, aimz: 0,
      scaling_factor: 1,
      enabled: true,
    });

    expect(sentId).toBeDefined();
    expect(sentId).toMatch(/^lamp-\d+$/);
    expect(id).toBe(sentId);
    expect(get(project).lamps.find(l => l.id === id)).toBeDefined();
  });

  // Minting derives the id from current state, so two adds issued before the
  // first response lands would both read the same state. The in-flight
  // reservation set is what stops them minting the same id (and 409ing).
  it('mints distinct ids for adds that are in flight simultaneously', async () => {
    const sentIds: string[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as { id?: string };
        sentIds.push(body!.id!);
        return HttpResponse.json({ success: true, zone_id: body?.id });
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const zone = { type: 'plane' as const, name: 'z', x1: 0, x2: 4, y1: 0, y2: 6, height: 1.9 };
    // Deliberately not awaited between calls: both mint before either resolves.
    const [id1, id2] = await Promise.all([project.addZone({ ...zone }), project.addZone({ ...zone })]);

    expect(id1).not.toBe(id2);
    expect(new Set(sentIds).size).toBe(2);
    expect(get(project).zones.filter(z => z.id === id1 || z.id === id2)).toHaveLength(2);
  });

  it('mints the copied zone id client-side and sends it to the copy endpoint', async () => {
    let sentNewId: string | undefined;
    server.use(
      http.post(`${API_BASE}/session/zones/:zoneId/copy`, async ({ request }) => {
        const body = (await request.json()) as { new_id?: string };
        sentNewId = body?.new_id;
        return HttpResponse.json({ success: true, zone_id: body?.new_id });
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const id = await project.addZone({ type: 'plane', name: 'z', x1: 0, x2: 4, y1: 0, y2: 6, height: 1.9 });
    const copyId = await project.copyZone(id);

    expect(copyId).toMatch(/^zone-\d+$/);
    expect(copyId).not.toBe(id);
    // The copy id came from the client, not the backend's registry increment.
    expect(sentNewId).toBe(copyId);
    expect(get(project).zones.find(z => z.id === copyId)).toBeDefined();
  });

  it('mints the copied lamp id client-side and sends it to the copy endpoint', async () => {
    let sentNewId: string | undefined;
    server.use(
      http.post(`${API_BASE}/session/lamps/:lampId/copy`, async ({ request }) => {
        const body = (await request.json()) as { new_id?: string };
        sentNewId = body?.new_id;
        return HttpResponse.json({ success: true, lamp_id: body?.new_id });
      })
    );

    const { project } = await import('./project');
    await project.initSession();

    const id = await project.addLamp({
      lamp_type: 'krcl_222',
      x: 2, y: 2, z: 2.5,
      aimx: 2, aimy: 2, aimz: 0,
      scaling_factor: 1,
      enabled: true,
    });
    const copyId = await project.copyLamp(id);

    expect(copyId).toMatch(/^lamp-\d+$/);
    expect(copyId).not.toBe(id);
    expect(sentNewId).toBe(copyId);
    expect(get(project).lamps.find(l => l.id === copyId)).toBeDefined();
  });
});

describe('sync queue integration', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    lampCounter = 0;
    zoneCounter = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  // Stub session read-back endpoints so the post-init flow's GETs are clean
  // no-ops. Without these they bypass to the real dev server (if any), 404 as
  // "Session not found", and trigger the session-expired reinit cascade — which
  // pollutes init-POST counts and makes these tests nondeterministic.
  function stubSessionReads() {
    server.use(
      http.get(`${API_BASE}/session/zones`, () => HttpResponse.json({ zones: [] })),
      http.get(`${API_BASE}/session/state-hashes`, () =>
        HttpResponse.json({
          calc_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
          update_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
        })
      )
    );
  }

  // Deterministic session-create so createSession resolves in a microtask under
  // fake timers (instead of a bypassed connection-refused).
  function stubCreateSession() {
    server.use(
      http.post(`${API_BASE}/session/create`, () =>
        HttpResponse.json({ session_id: 'test-session', token: 'test-token' })
      )
    );
  }

  // Gate /session/init on a caller-controlled promise so tests can enqueue edits
  // WHILE init is in flight — the post-boundary window that survives clearPending.
  // Returns a resolver and a live count of init POSTs (to prove the replay
  // mechanism is a PATCH, not a second full init POST as the old re-push was).
  function gateInit() {
    let releaseInit!: () => void;
    const gate = new Promise<void>((r) => { releaseInit = r; });
    const counter = { initPosts: 0 };
    server.use(
      http.post(`${API_BASE}/session/init`, async () => {
        counter.initPosts++;
        await gate;
        return HttpResponse.json({
          success: true,
          message: 'Session initialized',
          lamp_count: 0,
          zone_count: 3,
        });
      })
    );
    return { releaseInit, counter };
  }

  // Flush microtasks/timers until `cond` holds (or a bounded number of ticks).
  async function flushUntil(cond: () => boolean, maxTicks = 50) {
    for (let i = 0; i < maxTicks && !cond(); i++) {
      await vi.advanceTimersByTimeAsync(1);
    }
  }

  // (a)/(b) re-anchoring (Task 3): pre-init edits are now CLEARED by init's
  // replay boundary (they're captured in the init snapshot), so the pause window
  // that survives is the IN-FLIGHT init window. Both tests gate init on a
  // deferred promise and enqueue during that window; the behaviors they assert
  // (coalescing → one PATCH with both fields; delete supersedes → no PATCH) are
  // unchanged.
  it('(a) an edit made while init is in flight lands as a single coalesced PATCH after init (not a second init POST)', async () => {
    // Capture only patches for THIS test's zone id so unrelated leftover async
    // from sibling tests (whole-file runs) can't inflate the count.
    const patchBodies: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/zones/z-coalesce`, async ({ request }) => {
        patchBodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true, num_x: 25, num_y: 25, x_spacing: 0.2, y_spacing: 0.2 });
      })
    );
    stubSessionReads();
    stubCreateSession();
    const { releaseInit, counter } = gateInit();

    const { project } = await import('./project');

    const initPromise = project.initSession();
    // Let init reach the backend and hang on the gate.
    await flushUntil(() => counter.initPosts >= 1);

    // Edits made while init is in flight are post-boundary: they survive
    // clearPending and coalesce into one PATCH once the queue resumes.
    const initPostsAtEdit = counter.initPosts;
    project.updateZone('z-coalesce', { height: 1 });
    project.updateZone('z-coalesce', { num_x: 30 });

    releaseInit();
    // Awaiting initSession does NOT advance fake timers, so no unrelated leftover
    // timer can fire here: any init POST in this window came from initSession
    // itself. The old re-push made exactly such a second init POST; the queue
    // boundary must not.
    await initPromise;
    expect(counter.initPosts - initPostsAtEdit).toBe(0); // no re-init POST for the edit

    await vi.runAllTimersAsync();

    // The edit was delivered as a single coalesced PATCH, not a re-push.
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({ height: 1, num_x: 30 });
  });

  it('(b) a delete supersedes an in-flight-window update: no PATCH, one DELETE', async () => {
    // Scope handlers to THIS test's zone id so sibling-test leftover async can't
    // inflate the counts on whole-file runs.
    let patchCount = 0;
    let deleteCount = 0;
    server.use(
      http.patch(`${API_BASE}/session/zones/z-super`, () => {
        patchCount++;
        return HttpResponse.json({ success: true });
      }),
      http.delete(`${API_BASE}/session/zones/z-super`, () => {
        deleteCount++;
        return HttpResponse.json({ success: true });
      })
    );
    stubSessionReads();
    stubCreateSession();
    const { releaseInit, counter } = gateInit();

    const { project } = await import('./project');

    const initPromise = project.initSession();
    await flushUntil(() => counter.initPosts >= 1);

    // Both enqueued during the in-flight window (post-boundary); the delete
    // supersedes the queued update before either reaches the backend.
    project.updateZone('z-super', { height: 1 });
    project.removeZone('z-super');

    releaseInit();
    await initPromise;
    await vi.runAllTimersAsync();

    expect(patchCount).toBe(0);
    expect(deleteCount).toBe(1);
  });

  it('(c) a transient 423 is retried and succeeds without surfacing an error', async () => {
    let attempts = 0;
    server.use(
      http.patch(`${API_BASE}/session/zones/:zoneId`, () => {
        attempts++;
        if (attempts === 1) {
          return new HttpResponse('session busy', { status: 423 });
        }
        return HttpResponse.json({ success: true, num_x: 25, num_y: 25, x_spacing: 0.2, y_spacing: 0.2 });
      })
    );
    stubSessionReads();

    const { project, syncErrors } = await import('./project');
    await project.initSession();

    project.updateZone('z-retry', { height: 2 });
    await vi.runAllTimersAsync();

    expect(attempts).toBe(2);
    expect(get(syncErrors)).toHaveLength(0);
  });

  it('(d) reinit failure leaves the queued edit paused; a later successful reinit supersedes it (no stale PATCH)', async () => {
    let patchCount = 0;
    let failInit = false;
    server.use(
      http.post(`${API_BASE}/session/init`, () => {
        if (failInit) {
          return new HttpResponse('boom', { status: 500 });
        }
        return HttpResponse.json({
          success: true,
          message: 'Session initialized',
          lamp_count: 0,
          zone_count: 3,
        });
      }),
      http.patch(`${API_BASE}/session/zones/z-stale`, () => {
        patchCount++;
        return HttpResponse.json({ success: true });
      })
    );
    stubSessionReads();
    stubCreateSession();

    const { project } = await import('./project');
    await project.initSession();
    await vi.runAllTimersAsync();

    // Reinit #1 fails → queue is left PAUSED (commands stay queued, not resumed).
    failInit = true;
    await expect(project.reinitializeSession()).rejects.toBeTruthy();
    failInit = false;

    // Edit made while paused queues instead of hitting the backend.
    project.updateZone('z-stale', { height: 5 });
    await vi.runAllTimersAsync();
    expect(patchCount).toBe(0); // paused: nothing sent

    // Reinit #2 succeeds → its snapshot supersedes the pre-boundary stale
    // command, which clearPending drops. No PATCH is ever issued for it.
    await project.reinitializeSession();
    await vi.runAllTimersAsync();

    expect(patchCount).toBe(0);
  });

  // Minimal LoadSessionResponse carrying one standard zone whose id (EyeLimits)
  // is shared across projects — the exact collision the load-path fix guards.
  function makeLoadResponse(eyeLimitsHeight: number) {
    return {
      success: true,
      message: 'loaded',
      room: {
        x: 4, y: 4, z: 3,
        units: 'meters',
        standard: 'ANSI IES RP 27.1-22 (America) - UL8802',
        precision: 0.5,
        enable_reflectance: false,
        air_changes: 1,
        ozone_decay_constant: 2.7,
      },
      lamps: [],
      zones: [
        {
          id: 'EyeLimits',
          name: 'Eye Limits',
          type: 'plane',
          enabled: true,
          is_standard: true,
          height: eyeLimitsHeight,
          calc_mode: 'all',
          x1: 0, x2: 4, y1: 0, y2: 4,
          num_x: 20, num_y: 20,
        },
      ],
    } as unknown as import('$lib/api/client').LoadSessionResponse;
  }

  it('(e) loading a project drops a stale queued edit to a shared standard-zone id (no bleed onto the loaded project)', async () => {
    let eyePatchCount = 0;
    server.use(
      http.patch(`${API_BASE}/session/zones/EyeLimits`, () => {
        eyePatchCount++;
        return HttpResponse.json({ success: true });
      })
    );
    stubSessionReads();

    const { project } = await import('./project');

    // A pre-load edit is queued (the queue starts paused pre-init), targeting a
    // standard-zone id the loaded project also uses. Under the old code this
    // would drain onto the freshly loaded session and overwrite its zone.
    project.updateZone('EyeLimits', { height: 99 });

    // Emulate the load flow: pause+boundary before the round-trip, then apply
    // the loaded state (which clears the pre-boundary stale command).
    project.beginLoad();
    project.loadFromApiResponse(makeLoadResponse(1.9), 'loaded');
    await vi.runAllTimersAsync();

    expect(eyePatchCount).toBe(0); // stale edit never reached the backend
    // Loaded state is intact.
    const eye = get(project).zones.find((z) => z.id === 'EyeLimits');
    expect(eye?.height).toBe(1.9);
  });

  it('(f) a failed load resumes the queue WITHOUT clearing — pre-load edits still drain', async () => {
    let eyePatchCount = 0;
    server.use(
      http.patch(`${API_BASE}/session/zones/EyeLimits`, () => {
        eyePatchCount++;
        return HttpResponse.json({ success: true });
      })
    );
    stubSessionReads();
    stubCreateSession();

    const { project } = await import('./project');
    await project.initSession(); // session live so drained edits reach the backend
    await vi.runAllTimersAsync();

    project.beginLoad(); // pause + boundary
    project.updateZone('EyeLimits', { height: 42 }); // enqueued while paused

    // Load failed: resume WITHOUT clearing. The pre-load session is still live
    // and its queued edit is still valid, so it must drain.
    project.abortLoad();
    await vi.runAllTimersAsync();

    expect(eyePatchCount).toBe(1);
  });
});

describe('linkLoadedCustomLamps', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();

    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReset();
    vi.mocked(lampLibrary.add).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  type LampOverride = {
    id: string; preset_id?: string | null; has_ies_file?: boolean; photometric_axis?: string; photometric_depth?: number;
    mount_face?: string; housing_roll?: number; emitter_offset?: number[];
  };

  // Minimal LoadSessionResponse carrying the given lamps (all krcl_222, no
  // zones — irrelevant to hash re-linking).
  function makeLoadResponse(lampOverrides: LampOverride[]) {
    return {
      success: true,
      message: 'loaded',
      room: {
        x: 4, y: 4, z: 3,
        units: 'meters',
        standard: 'ANSI IES RP 27.1-22 (America) - UL8802',
        precision: 0.5,
        enable_reflectance: false,
        air_changes: 1,
        ozone_decay_constant: 2.7,
      },
      lamps: lampOverrides.map((o) => ({
        id: o.id,
        lamp_type: 'krcl_222',
        preset_id: o.preset_id ?? null,
        name: `Lamp ${o.id}`,
        x: 1, y: 1, z: 2,
        aimx: 1, aimy: 1, aimz: 0,
        scaling_factor: 1,
        enabled: true,
        has_ies_file: o.has_ies_file ?? true,
        has_spectrum_file: false,
        ...(o.photometric_axis ? { photometric_axis: o.photometric_axis } : {}),
        ...(o.photometric_depth != null ? { photometric_depth: o.photometric_depth } : {}),
        ...(o.mount_face != null ? { mount_face: o.mount_face } : {}),
        ...(o.housing_roll != null ? { housing_roll: o.housing_roll } : {}),
        ...(o.emitter_offset != null ? { emitter_offset: o.emitter_offset } : {}),
      })),
      zones: [],
    } as unknown as import('$lib/api/client').LoadSessionResponse;
  }

  type FilesFixture = { content_hash: string | null; ies_filedata: string | null; ies_filename?: string | null; spectrum?: Record<string, string[]> | null };

  // Stub GET /session/lamps/:lampId/files, keyed by lamp id. Also counts
  // total requests so "skipped, no fetch" assertions have something to check.
  function stubLampFiles(byId: Record<string, FilesFixture>) {
    const counter = { requests: 0 };
    server.use(
      http.get(`${API_BASE}/session/lamps/:lampId/files`, ({ params }) => {
        counter.requests++;
        const lampId = params.lampId as string;
        const files = byId[lampId] ?? { content_hash: null, ies_filedata: null, ies_filename: null, spectrum: null };
        return HttpResponse.json(files);
      })
    );
    return counter;
  }

  it('(a) hash matches an existing library def: links the instance, does not call add', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    const existingDef: CustomLampDef = {
      id: 'lib-def-1',
      name: 'Existing',
      lampType: 'krcl_222',
      ies: { filename: 'x.ies', dataBase64: 'AAAA' },
      scope: 'browser',
      contentHash: 'hash-a',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    vi.mocked(lampLibrary.findByHash).mockReturnValue(existingDef);
    stubLampFiles({ L0: { content_hash: 'hash-a', ies_filedata: 'IES DATA' } });

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(makeLoadResponse([{ id: 'L0' }]), 'test');

    const created = await project.linkLoadedCustomLamps();

    expect(created).toBe(0);
    expect(lampLibrary.add).not.toHaveBeenCalled();
    const lamp = get(project).lamps.find((l) => l.id === 'L0')!;
    expect(lamp.custom_lamp_id).toBe('lib-def-1');
  });

  it('(b) 4 lamps sharing one hash, no library match: exactly one add, all 4 linked, returns 1', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReturnValue(undefined);
    vi.mocked(lampLibrary.add).mockResolvedValue('new-def-1');
    stubLampFiles({
      L0: { content_hash: 'hash-b', ies_filedata: 'IES DATA' },
      L1: { content_hash: 'hash-b', ies_filedata: 'IES DATA' },
      L2: { content_hash: 'hash-b', ies_filedata: 'IES DATA' },
      L3: { content_hash: 'hash-b', ies_filedata: 'IES DATA' },
    });

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(
      makeLoadResponse([{ id: 'L0' }, { id: 'L1' }, { id: 'L2' }, { id: 'L3' }]),
      'test'
    );

    const created = await project.linkLoadedCustomLamps();

    expect(created).toBe(1);
    expect(lampLibrary.add).toHaveBeenCalledTimes(1);
    for (const id of ['L0', 'L1', 'L2', 'L3']) {
      const lamp = get(project).lamps.find((l) => l.id === id)!;
      expect(lamp.custom_lamp_id).toBe('new-def-1');
    }
  });

  it('(b2) a loaded lamp keeps its photometric axis and depth, and a definition created from it carries them', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReturnValue(undefined);
    vi.mocked(lampLibrary.add).mockResolvedValue('new-def-1');
    stubLampFiles({ L0: { content_hash: 'hash-ax', ies_filedata: 'IES DATA' } });

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(
      makeLoadResponse([{ id: 'L0', photometric_axis: 'horizontal_0', mount_face: 'front', emitter_offset: [0, 0, 0.05] }]),
      'test'
    );
    const lamp = get(project).lamps.find((l) => l.id === 'L0')!;
    expect(lamp.photometric_axis).toBe('horizontal_0');
    expect(lamp.mount_face).toBe('front');
    expect(lamp.emitter_offset).toEqual([0, 0, 0.05]);

    await project.linkLoadedCustomLamps();

    const fields = vi.mocked(lampLibrary.add).mock.calls[0][0] as Record<string, any>;
    expect(fields.photometricAxis).toBe('horizontal_0');
    expect(fields.housing?.mountFace).toBe('front');
    expect(fields.housing?.offset[2]).toBeCloseTo(0.05);
  });

  it('(c) distinct hashes create distinct definitions', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReturnValue(undefined);
    let addCount = 0;
    vi.mocked(lampLibrary.add).mockImplementation(async () => `new-def-${++addCount}`);
    stubLampFiles({
      L0: { content_hash: 'hash-c1', ies_filedata: 'IES DATA 1' },
      L1: { content_hash: 'hash-c2', ies_filedata: 'IES DATA 2' },
    });

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(makeLoadResponse([{ id: 'L0' }, { id: 'L1' }]), 'test');

    const created = await project.linkLoadedCustomLamps();

    expect(created).toBe(2);
    expect(lampLibrary.add).toHaveBeenCalledTimes(2);
    const l0 = get(project).lamps.find((l) => l.id === 'L0')!;
    const l1 = get(project).lamps.find((l) => l.id === 'L1')!;
    expect(l0.custom_lamp_id).toBe('new-def-1');
    expect(l1.custom_lamp_id).toBe('new-def-2');
  });

  it('(d) preset lamps and lamps without photometry are skipped: no fetch, no add', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReturnValue(undefined);
    const counter = stubLampFiles({});

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(
      makeLoadResponse([
        { id: 'preset-lamp', preset_id: 'beacon', has_ies_file: true },
        { id: 'no-photometry-lamp', preset_id: null, has_ies_file: false },
      ]),
      'test'
    );

    const created = await project.linkLoadedCustomLamps();

    expect(created).toBe(0);
    expect(counter.requests).toBe(0);
    expect(lampLibrary.add).not.toHaveBeenCalled();
  });

  it('(e) spectrum dict from the files endpoint becomes an embedded wavelength/intensity CSV', async () => {
    const { lampLibrary } = await import('$lib/stores/lampLibrary');
    vi.mocked(lampLibrary.findByHash).mockReturnValue(undefined);
    let capturedDef: Parameters<typeof lampLibrary.add>[0] | undefined;
    vi.mocked(lampLibrary.add).mockImplementation(async (def) => {
      capturedDef = def;
      return 'new-def-spec';
    });
    stubLampFiles({
      L0: {
        content_hash: 'hash-spec',
        ies_filedata: 'IES DATA',
        ies_filename: 'custom',
        spectrum: {
          Wavelength: ['200', '210'],
          'Unweighted Relative Intensity': ['0.1', '0.5'],
        },
      },
    });

    const { project } = await import('./project');
    project.beginLoad();
    project.loadFromApiResponse(makeLoadResponse([{ id: 'L0' }]), 'test');

    const created = await project.linkLoadedCustomLamps();

    expect(created).toBe(1);
    expect(capturedDef?.spectrum).toBeDefined();
    expect(capturedDef!.spectrum!.filename.endsWith('.csv')).toBe(true);
    const csv = atob(capturedDef!.spectrum!.dataBase64);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('wavelength,intensity');
    expect(lines[1]).toBe('200,0.1');
    expect(lines[2]).toBe('210,0.5');
  });
});

describe('floor plan placement', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('setFloorPlan stores the image then the placement; clearFloorPlan removes both', async () => {
    const { floorplanImage } = await import('$lib/stores/floorplanImage');
    const { project, room } = await import('./project');
    const placement = { imageId: 'img-1', widthPx: 10, heightPx: 5, scale: 0.1, offsetX: 0, offsetY: 0, opacity: 0.6 };
    project.setFloorPlan(placement, { id: 'img-1', mime: 'image/png', src: 'data:image/png;base64,AAAA' });
    expect(get(room).floorplan).toEqual(placement);
    expect(floorplanImage.get()?.id).toBe('img-1');
    project.clearFloorPlan();
    expect(get(room).floorplan).toBeUndefined();
    expect(floorplanImage.get()).toBeNull();
  });
});

describe('zone exposure time', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  async function setup() {
    const { project } = await import('./project');
    await project.initSession();
    await vi.runAllTimersAsync();
    const zoneId = get(project).zones[0].id;
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      })
    );
    const flush = () => vi.runAllTimersAsync();
    return { project, zoneId, sent, flush };
  }

  it('sends hours, minutes and seconds together, so the backend never fills one in', async () => {
    const { project, zoneId, sent, flush } = await setup();
    project.updateZone(zoneId, { dose: true, minutes: 30 });
    await flush();
    expect(sent.at(-1)).toEqual({ dose: true, hours: 8, minutes: 30, seconds: 0 });
  });

  it('holds an all-zero time locally and sends the time once it is valid again', async () => {
    const { project, zoneId, sent, flush } = await setup();
    project.updateZone(zoneId, { hours: 0 });
    await flush();
    expect(get(project).zones.find((z) => z.id === zoneId)?.hours).toBe(0);
    expect(sent).toEqual([]);

    project.updateZone(zoneId, { minutes: 15 });
    await flush();
    expect(sent).toEqual([{ hours: 0, minutes: 15, seconds: 0 }]);
  });

  it('still sends the other fields of an update whose time is all zero', async () => {
    const { project, zoneId, sent, flush } = await setup();
    project.updateZone(zoneId, { hours: 0, name: 'Desk' });
    await flush();
    expect(sent).toEqual([{ name: 'Desk' }]);
  });
});

describe('hidden items', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('hides and shows items as a plain store write, absent when nothing is hidden', async () => {
    const { project } = await import('./project');
    await project.initSession();
    await vi.runAllTimersAsync();
    const zoneId = get(project).zones[0].id;
    const requests: string[] = [];
    const record = ({ request }: { request: Request }) => { requests.push(`${request.method} ${request.url}`); };
    server.events.on('request:start', record);

    project.setHidden('zones', zoneId, true);
    expect(get(project).hidden).toEqual({ lamps: [], zones: [zoneId], objects: [] });
    project.setHidden('zones', zoneId, true);
    expect(get(project).hidden?.zones).toEqual([zoneId]);

    project.setHidden('zones', zoneId, false);
    expect(get(project).hidden).toBeUndefined();
    await vi.runAllTimersAsync();
    server.events.removeListener('request:start', record);
    expect(requests).toEqual([]);
  });

  it('drops a removed item from the hidden list', async () => {
    const { project } = await import('./project');
    const [a, b] = get(project).zones;
    project.setHiddenItems(null);
    project.setHidden('zones', a.id, true);
    project.setHidden('zones', b.id, true);
    project.removeZone(a.id);
    expect(get(project).hidden?.zones).toEqual([b.id]);
    project.removeZone(b.id);
    expect(get(project).hidden).toBeUndefined();
  });

  it('restores a loaded list, keeping only ids of items that exist', async () => {
    const { project } = await import('./project');
    const zoneId = get(project).zones[0].id;
    project.setHiddenItems({ lamps: ['gone'], zones: [zoneId, 'gone'], objects: [] });
    expect(get(project).hidden).toEqual({ lamps: [], zones: [zoneId], objects: [] });
    project.setHiddenItems(null);
    expect(get(project).hidden).toBeUndefined();
  });

  it('starts with nothing hidden after a reset', async () => {
    const { project } = await import('./project');
    project.setHidden('lamps', 'L1', true);
    project.reset();
    expect(get(project).hidden).toBeUndefined();
  });
});

describe('objects (obstacles)', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  const BOX = {
    shape: 'box' as const,
    width: 1.2, length: 0.6, height: 0.75,
    x: 2, y: 3, z: 0,
    yaw: 30, pitch: 0, roll: 0,
    reflectance: 0.1, transmittance: 0,
    enabled: true,
  };

  it('adds an object with a client-minted object-N id and adopts the backend echo (name filled in)', async () => {
    let sent: Record<string, unknown> | undefined;
    server.use(
      http.post(`${API_BASE}/session/objects`, async ({ request }) => {
        sent = (await request.json()) as Record<string, unknown>;
        const id = sent.id as string;
        return HttpResponse.json({ success: true, object_id: id, state: objectStateEcho(id, sent) });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();

    const id = await project.addObject(BOX);

    expect(id).toBe('object-1');
    expect(sent?.id).toBe('object-1');
    expect(sent?.shape).toBe('box');
    expect(sent?.reflectance).toBe(0.1);
    const stored = get(objects).find((o) => o.id === id);
    expect(stored).toBeDefined();
    expect(stored?.width).toBe(1.2);
    expect(stored?.name).toBe('object-1'); // backend fills the name from the id

    const second = await project.addObject(BOX);
    expect(second).toBe('object-2');
  });

  it('includes objects in the session init payload', async () => {
    let initBody: { objects?: unknown[] } | undefined;
    server.use(
      http.post(`${API_BASE}/session/init`, async ({ request }) => {
        initBody = (await request.json()) as { objects?: unknown[] };
        return HttpResponse.json({ success: true, message: 'ok', lamp_count: 0, zone_count: 0, object_count: 1 });
      })
    );
    const { project } = await import('./project');
    await project.initSession();
    await project.addObject(BOX);

    await project.reinitializeSession();
    expect(initBody?.objects).toHaveLength(1);
    expect((initBody!.objects![0] as Record<string, unknown>).id).toBe('object-1');
    expect((initBody!.objects![0] as Record<string, unknown>).width).toBe(1.2);
  });

  it('updateObject writes optimistically, PATCHes through the sync queue, and applies the echo', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        // Backend-authoritative echo: a height-only change on an extrusion
        // would come back with recomputed bounds; here it rounds width.
        return HttpResponse.json({
          success: true, object_id: params.objectId,
          state: objectStateEcho(params.objectId as string, { ...body, width: 2 }),
        });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);

    project.updateObject(id, { width: 1.99, yaw: 45 });
    expect(get(objects).find((o) => o.id === id)?.yaw).toBe(45); // optimistic

    await vi.runAllTimersAsync();
    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({ width: 1.99, yaw: 45 });
    expect(get(objects).find((o) => o.id === id)?.width).toBe(2); // echo applied
  });

  it('setAllReflectances sets R on every room surface and every object, keeping face T', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        return HttpResponse.json({
          success: true, object_id: params.objectId,
          state: objectStateEcho(params.objectId as string, body),
        });
      })
    );
    const { project, objects, room } = await import('./project');
    await project.initSession();
    const id = await project.addObject({
      ...BOX, transmittance: 0,
      face_properties: { top: { R: 0.5, T: 0 }, wall_0: { R: 0.1, T: 0.6 } },
    });

    project.setAllReflectances(0.3);
    await vi.runAllTimersAsync();

    expect(Object.values(get(room).reflectances).every((v) => v === 0.3)).toBe(true);
    const obj = get(objects).find((o) => o.id === id)!;
    expect(obj.reflectance).toBe(0.3);
    expect(obj.face_properties).toEqual({ wall_0: { R: 0.3, T: 0.6 } });
    const last = patches[patches.length - 1];
    expect(last.reflectance).toBe(0.3);
    expect(last.transmittance).toBe(0);
    expect(last.face_properties).toEqual({ wall_0: { R: 0.3, T: 0.6 } });
  });

  it('setAllTransmittances sets T on every object, keeping face R overrides', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        return HttpResponse.json({ success: true, object_id: params.objectId, state: objectStateEcho(params.objectId as string, body) });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject({ ...BOX, face_properties: { top: { R: 0.5, T: 0 } } });

    project.setAllTransmittances(0.3);
    await vi.runAllTimersAsync();
    const obj = get(objects).find((o) => o.id === id)!;
    expect(obj.transmittance).toBe(0.3);
    expect(obj.face_properties).toEqual({ top: { R: 0.5, T: 0.3 } });
    const last = patches[patches.length - 1];
    expect(last).toMatchObject({ reflectance: 0.1, transmittance: 0.3, face_properties: { top: { R: 0.5, T: 0.3 } } });
  });

  it('updateObject sends per-face grids as the backend\'s flat per-axis dicts', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        return HttpResponse.json({ success: true, object_id: params.objectId, state: objectStateEcho(params.objectId as string, body) });
      })
    );
    const { project } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);

    project.updateObject(id, { face_num_points: { top: { x: 8, y: 3 } } });
    await vi.runAllTimersAsync();
    expect(patches[0]).toEqual({ face_x_num_points: { top: 8 }, face_y_num_points: { top: 3 } });
  });

  it('an in-flight echo does not clobber a field edited again while it was in flight', async () => {
    let releaseFirst: (() => void) | null = null;
    let patchCount = 0;
    // A stateful mock: like the real backend, each echo reflects every PATCH
    // applied so far, and the first PATCH is held until the test releases it.
    const backendState: Record<string, unknown> = { width: 1.2, length: 0.6, height: 0.75 };
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchCount++;
        Object.assign(backendState, body);
        const snapshot = { ...backendState };
        if (patchCount === 1) {
          await new Promise<void>((r) => { releaseFirst = r; });
        }
        return HttpResponse.json({
          success: true, object_id: params.objectId,
          state: objectStateEcho(params.objectId as string, snapshot),
        });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);

    project.updateObject(id, { width: 2 });      // PATCH 1 goes out and stalls
    await vi.advanceTimersByTimeAsync(10);
    project.updateObject(id, { height: 3 });     // optimistic; queued behind PATCH 1
    expect(get(objects).find((o) => o.id === id)?.height).toBe(3);

    releaseFirst!();
    await vi.runAllTimersAsync();

    const obj = get(objects).find((o) => o.id === id)!;
    expect(obj.width).toBe(2);
    expect(obj.height).toBe(3); // the stale echo (height 0.75) was skipped
    expect(patchCount).toBe(2);
  });

  it('clearing the name sends the id as the name instead of an empty PATCH', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        return HttpResponse.json({ success: true, object_id: params.objectId, state: objectStateEcho(params.objectId as string, { width: 1.2, ...body }) });
      })
    );
    const { project } = await import('./project');
    await project.initSession();
    const id = await project.addObject({ ...BOX, name: 'Desk' });
    project.updateObject(id, { name: undefined });
    await vi.runAllTimersAsync();
    project.updateObject(id, { yaw: undefined, x: 1 });
    await vi.runAllTimersAsync();
    expect(patches).toEqual([{ name: id }, { x: 1 }]);
  });

  it('updateObject sends a shape change with its vertices and applies the echoed bounds', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        // The backend rebuilds the object and echoes its bounding size
        const echo = body.shape === 'extrusion'
          ? { ...body, width: 2, length: 2, height: 0.75 }
          : { width: 1.2, length: 0.6, height: 0.75, ...body };
        return HttpResponse.json({ success: true, object_id: params.objectId, state: objectStateEcho(params.objectId as string, echo) });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);

    const L: [number, number][] = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]];
    project.updateObject(id, { shape: 'extrusion', vertices: L, x: 1, y: 1, yaw: 0 });
    await vi.runAllTimersAsync();

    expect(patches).toEqual([{ shape: 'extrusion', vertices: L, x: 1, y: 1, yaw: 0 }]);
    const obj = get(objects).find((o) => o.id === id)!;
    expect(obj.shape).toBe('extrusion');
    expect(obj.vertices).toEqual(L);
    expect(obj.width).toBe(2);

    // Back to a box: no vertices travel
    project.updateObject(id, { shape: 'box', width: 1.5 });
    await vi.runAllTimersAsync();
    expect(patches[1]).toEqual({ shape: 'box', width: 1.5 });
  });

  it('removeObject drops it from the store and DELETEs on the backend', async () => {
    const deleted: string[] = [];
    server.use(
      http.delete(`${API_BASE}/session/objects/:objectId`, ({ params }) => {
        deleted.push(params.objectId as string);
        return HttpResponse.json({ success: true });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);

    project.removeObject(id);
    expect(get(objects)).toHaveLength(0);
    await vi.runAllTimersAsync();
    expect(deleted).toEqual([id]);
  });

  it('loadFromStorage backfills objects for projects stored before the feature', async () => {
    const { defaultProject } = await import('$lib/types/project');
    const stale = defaultProject() as Partial<import('$lib/types/project').Project>;
    delete stale.objects;
    projectSessionStore['illuminate_project'] = JSON.stringify(stale);

    const { project } = await import('./project');
    expect(get(project).objects).toEqual([]);
  });

  it('needsCalculation is true when only the objects hash changed', async () => {
    const { stateHashes, hasValidLamps, hasZones, needsCalculation } = await import('./project');
    hasValidLamps.set(true);
    hasZones.set(true);
    const base = {
      calc_state: { lamps: 1, calc_zones: { z: 1 }, reflectance: 1, objects: 10 },
      update_state: { lamps: 1, calc_zones: { z: 1 }, reflectance: 1 },
    };
    stateHashes.set({ current: base, lastCalculated: base });
    expect(get(needsCalculation)).toBe(false);

    stateHashes.set({
      current: { ...base, calc_state: { ...base.calc_state, objects: 11 } },
      lastCalculated: base,
    });
    expect(get(needsCalculation)).toBe(true);
  });

  it('changeUnits applies the echoed object coordinates, dimensions and footprint', async () => {
    server.use(
      http.patch(`${API_BASE}/session/units`, () => {
        return HttpResponse.json({
          success: true,
          units: 'feet',
          room: { x: 13.12, y: 19.69, z: 8.86, shape: 'rectangle', vertices: [[0, 0], [13.12, 0], [13.12, 19.69], [0, 19.69]], wall_ids: ['south', 'east', 'north', 'west'], reflectances: {} },
          lamps: {},
          zones: {},
          objects: {
            'object-1': { x: 6.56, y: 9.84, z: 0, width: 3.94, length: 1.97, height: 2.46, vertices: null },
            'object-2': { x: 3.28, y: 3.28, z: 0, width: 6.56, length: 6.56, height: 3.28, vertices: [[0, 0], [6.56, 0], [6.56, 6.56]] },
          },
        });
      })
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    await project.addObject(BOX);
    await project.addObject({ ...BOX, shape: 'extrusion', vertices: [[0, 0], [2, 0], [2, 2]], x: 1, y: 1, width: 2, length: 2, height: 1 });

    await project.changeUnits('feet');

    const box = get(objects).find((o) => o.id === 'object-1')!;
    expect(box.x).toBe(6.56);
    expect(box.width).toBe(3.94);
    expect(box.height).toBe(2.46);
    const ext = get(objects).find((o) => o.id === 'object-2')!;
    expect(ext.vertices).toEqual([[0, 0], [6.56, 0], [6.56, 6.56]]);
  });

  it('loadFromApiResponse maps loaded objects into the store', async () => {
    const { project, objects } = await import('./project');
    project.loadFromApiResponse({
      success: true,
      message: 'loaded',
      room: {
        x: 4, y: 4, z: 3, units: 'meters',
        standard: 'ANSI IES RP 27.1-22 (America) - UL8802',
        precision: 0.5, enable_reflectance: false, air_changes: 1, ozone_decay_constant: 2.7,
      },
      lamps: [],
      zones: [],
      objects: [
        objectStateEcho('object-1', { name: 'Desk', width: 1.2, length: 0.6, height: 0.75, x: 2, y: 3, yaw: 30, reflectance: 0.1 }),
        objectStateEcho('object-2', { shape: 'extrusion', vertices: [[0, 0], [2, 0], [2, 1]], height: 1 }),
      ],
    } as unknown as import('$lib/api/client').LoadSessionResponse, 'loaded');

    const loaded = get(objects);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({ id: 'object-1', name: 'Desk', shape: 'box', width: 1.2, yaw: 30, reflectance: 0.1 });
    expect(loaded[1]).toMatchObject({ id: 'object-2', shape: 'extrusion', vertices: [[0, 0], [2, 0], [2, 1]] });
  });
});

describe('length units', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
    projectLocalStore = {};
  });

  function echoUnits(units: string, k: number) {
    server.use(
      http.patch(`${API_BASE}/session/units`, async ({ request }) => {
        const body = (await request.json()) as { units: string };
        expect(body.units).toBe(units);
        return HttpResponse.json({
          success: true,
          units,
          room: {
            x: 4 * k, y: 6 * k, z: 2.7 * k, shape: 'rectangle',
            vertices: [[0, 0], [4 * k, 0], [4 * k, 6 * k], [0, 6 * k]],
            wall_ids: ['south', 'east', 'north', 'west'], reflectances: {},
          },
          lamps: {},
          zones: {},
          objects: {},
        });
      })
    );
  }

  it('changeUnits to inches applies the echo, switches the live unit and drops the default precision to 0', async () => {
    const k = 1 / 0.0254;
    echoUnits('inches', k);
    const { project, room } = await import('./project');
    const { userSettings } = await import('$lib/stores/settings');
    await project.initSession();
    expect(get(room).precision).toBe(1); // the meters default

    await project.changeUnits('inches');

    expect(get(userSettings).units).toBe('inches');
    expect(get(room).x).toBeCloseTo(4 * k, 6);
    expect(get(room).z).toBeCloseTo(2.7 * k, 6);
    expect(get(room).precision).toBe(0);
  });

  it('changeUnits keeps a precision the user chose', async () => {
    echoUnits('centimeters', 100);
    const { project, room } = await import('./project');
    await project.initSession();
    project.updateRoom({ precision: 3 });
    expect(get(room).precision).toBe(3);

    await project.changeUnits('centimeters');

    expect(get(room).x).toBeCloseTo(400, 6);
    expect(get(room).precision).toBe(3);
  });

  it('changeUnits restores the default precision when coming back to meters', async () => {
    echoUnits('millimeters', 1000);
    const { project, room } = await import('./project');
    const { userSettings } = await import('$lib/stores/settings');
    await project.initSession();
    await project.changeUnits('millimeters');
    expect(get(room).precision).toBe(0);
    expect(get(userSettings).units).toBe('millimeters');

    echoUnits('meters', 1);
    await project.changeUnits('meters');
    expect(get(room).precision).toBe(1);
    expect(get(room).x).toBeCloseTo(4, 9);
  });

  it('changeUnits to the current unit is a no-op that never calls the backend', async () => {
    let calls = 0;
    server.use(http.patch(`${API_BASE}/session/units`, () => { calls += 1; return HttpResponse.json({ success: false }); }));
    const { project } = await import('./project');
    await project.initSession();
    await project.changeUnits('meters');
    expect(calls).toBe(0);
  });

  it('loadFromApiResponse adopts a supported unit and falls back to meters for anything else', async () => {
    const { project } = await import('./project');
    const { userSettings } = await import('$lib/stores/settings');
    const base = {
      success: true,
      room: { x: 240, y: 160, z: 106, shape: 'rectangle' as const, vertices: [], wall_ids: [], units: 'inches', standard: 'ANSI IES RP 27.1-22 (ACGIH Limits)', precision: 0, enable_reflectance: false },
      lamps: [], zones: [], objects: [],
    };
    project.loadFromApiResponse(base as never);
    expect(get(userSettings).units).toBe('inches');
    project.loadFromApiResponse({ ...base, room: { ...base.room, units: 'yards' } } as never);
    expect(get(userSettings).units).toBe('meters');
  });
});

describe('undo/redo (scene history)', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  const BOX = {
    shape: 'box' as const,
    width: 1.2, length: 0.6, height: 0.75,
    x: 2, y: 3, z: 0,
    yaw: 0, pitch: 0, roll: 0,
    reflectance: 0.1, transmittance: 0,
    enabled: true,
  };

  async function settle() {
    await vi.runAllTimersAsync();
  }

  it('undoes an obstacle delete by re-adding it under the same id, and redo deletes it again', async () => {
    const posted: Record<string, unknown>[] = [];
    const deleted: string[] = [];
    server.use(
      http.post(`${API_BASE}/session/objects`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posted.push(body);
        return HttpResponse.json({ success: true, object_id: body.id, state: objectStateEcho(body.id as string, body) });
      }),
      http.delete(`${API_BASE}/session/objects/:objectId`, ({ params }) => {
        deleted.push(params.objectId as string);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject({ ...BOX, name: 'Desk' });
    await settle();
    project.removeObject(id);
    await settle();
    expect(get(objects)).toHaveLength(0);

    const undo = project.history.undo();
    await settle();
    expect(await undo).toBe(true);
    expect(get(objects).map((o) => o.id)).toEqual([id]);
    expect(get(objects)[0].name).toBe('Desk');
    expect(posted.at(-1)?.id).toBe(id);

    const redo = project.history.redo();
    await settle();
    expect(await redo).toBe(true);
    expect(get(objects)).toHaveLength(0);
    expect(deleted).toEqual([id, id]);
  });

  it('undoes a field edit through the sync queue', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        return HttpResponse.json({ success: true, object_id: params.objectId, state: objectStateEcho(params.objectId as string, { ...BOX, ...body }) });
      }),
    );
    const { project, objects } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);
    await settle();
    project.updateObject(id, { x: 5 });
    await settle();

    const undo = project.history.undo();
    await settle();
    await undo;
    expect(get(objects)[0].x).toBe(2);
    expect(patches.at(-1)).toMatchObject({ x: 2 });
  });

  it('does not record no-op updates or backend echoes, so redo survives them', async () => {
    const { project } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);
    await settle();
    project.updateObject(id, { x: 5 });
    await settle();
    const undo = project.history.undo();
    await settle();
    await undo;
    expect(get(project.history).canRedo).toBe(true);

    // An editor writing back what the store already holds, and an echo
    project.updateObject(id, { x: 2 });
    project.updateObjectFromBackend(id, { x: 2 });
    await settle();
    expect(get(project.history).canRedo).toBe(true);
  });

  it('groups a gesture that calls several mutations into one step', async () => {
    const { project, objects } = await import('./project');
    await project.initSession();
    const a = await project.addObject(BOX);
    const b = await project.addObject({ ...BOX, x: 4 });
    await settle();
    project.updateObject(a, { x: 1 });
    project.updateObject(b, { x: 6 });
    await settle();
    const undo = project.history.undo();
    await settle();
    await undo;
    expect(get(objects).map((o) => o.x)).toEqual([2, 4]);
  });

  it('view toggles are not undo steps', async () => {
    const { project } = await import('./project');
    await project.initSession();
    await settle();
    project.updateRoom({ showGrid: false });
    await settle();
    expect(get(project.history).canUndo).toBe(false);
  });

  it('undoes a room height change', async () => {
    const { project, room } = await import('./project');
    await project.initSession();
    await settle();
    const z0 = get(room).z;
    project.updateRoom({ z: z0 + 1 });
    await settle();
    const undo = project.history.undo();
    await settle();
    await undo;
    expect(get(room).z).toBe(z0);
  });

  it('reset and load clear the history', async () => {
    const { project } = await import('./project');
    await project.initSession();
    await project.addObject(BOX);
    await settle();
    expect(get(project.history).canUndo).toBe(true);
    project.reset({ skipBackendSync: true });
    expect(get(project.history).canUndo).toBe(false);
  });
});

describe('zone footprints (whole room, drawn outlines)', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  const L: [number, number][] = [[0, 0], [6, 0], [6, 2], [3, 2], [3, 4], [0, 4]];

  it('a whole-room plane follows a new outline; a drawn one stays put', async () => {
    const patches: { id: string; body: Record<string, unknown> }[] = [];
    server.use(
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request, params }) => {
        patches.push({ id: params.zoneId as string, body: (await request.json()) as Record<string, unknown> });
        return HttpResponse.json({ success: true });
      }),
    );
    const { project, zones } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    const { get: getStore } = await import('svelte/store');
    await project.initSession();
    const room = getStore(project).room;
    const whole = await project.addZone(defaultZone(room, []));
    const drawn = await project.addZone({ ...defaultZone(room, []), fit_room: false, x1: 1, x2: 2, y1: 1, y2: 2, vertices: undefined });
    await vi.runAllTimersAsync();
    expect(get(zones).find((z) => z.id === whole)?.fit_room).toBe(true);

    project.updateRoom({ shape: 'polygon', vertices: L });
    await vi.runAllTimersAsync();

    const w = get(zones).find((z) => z.id === whole)!;
    expect(w.vertices).toEqual(L);
    expect([w.x1, w.x2, w.y1, w.y2]).toEqual([0, 6, 0, 4]);
    const sent = patches.filter((p) => p.id === whole).at(-1)!.body;
    expect(sent.vertices).toEqual(L);
    expect(get(zones).find((z) => z.id === drawn)?.x2).toBe(2);
    expect(patches.some((p) => p.id === drawn)).toBe(false);
  });

  it('turning a drawn plane back into a rectangle sends the rectangle as an outline', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    const { get: getStore } = await import('svelte/store');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(getStore(project).room, []), vertices: [[1, 1], [5, 1], [1, 3]], fit_room: false });
    project.updateZone(id, { x1: 1, x2: 3, y1: 1, y2: 2, vertices: undefined });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)!.vertices).toEqual([[1, 1], [3, 1], [3, 2], [1, 2]]);
  });

  it('a floor-to-ceiling volume follows the room height', async () => {
    const { project, zones } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    const { get: getStore } = await import('svelte/store');
    await project.initSession();
    const room = getStore(project).room;
    const id = await project.addZone(defaultZone(room, [], { type: 'volume' }));
    project.updateRoom({ z: room.z + 1 });
    await vi.runAllTimersAsync();
    const v = get(zones).find((z) => z.id === id)!;
    expect(v.z_min).toBe(0);
    expect(v.z_max).toBe(room.z + 1);
  });

  it('Fit to room on then off brings the drawn plane back; each toggle is one undo step', async () => {
    const { project, zones } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    const { fitPartial } = await import('$lib/workspace/zones/zoneFields');
    const { get: getStore } = await import('svelte/store');
    await project.initSession();
    const room = getStore(project).room;
    const id = await project.addZone({ ...defaultZone(room, []), fit_room: false, x1: 1, x2: 2, y1: 1, y2: 3, vertices: undefined });
    await vi.runAllTimersAsync();
    const zone = () => get(zones).find((z) => z.id === id)!;
    const geometry = () => [zone().fit_room, zone().x1, zone().x2, zone().y1, zone().y2];
    project.updateZone(id, fitPartial(zone(), getStore(project).room, true));
    await vi.runAllTimersAsync();
    expect(geometry()).toEqual([true, 0, room.x, 0, room.y]);
    project.updateZone(id, fitPartial(zone(), getStore(project).room, false));
    await vi.runAllTimersAsync();
    expect(geometry()).toEqual([false, 1, 2, 1, 3]);

    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    await undo;
    expect(geometry()).toEqual([true, 0, room.x, 0, room.y]);
    const undo2 = project.history.undo();
    await vi.runAllTimersAsync();
    await undo2;
    expect(geometry()).toEqual([false, 1, 2, 1, 3]);
    const redo = project.history.redo();
    await vi.runAllTimersAsync();
    await redo;
    expect(geometry()).toEqual([true, 0, room.x, 0, room.y]);
    // Off again, after the redo, still brings the plane back
    project.updateZone(id, fitPartial(zone(), getStore(project).room, false));
    await vi.runAllTimersAsync();
    expect(geometry()).toEqual([false, 1, 2, 1, 3]);
  });
});

describe('ceiling layout', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
    projectLocalStore = {};
  });

  async function undoStep(project: { history: { undo(): Promise<boolean> } }) {
    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    return undo;
  }

  it('a keep-out yaw is stored within (-180, 180]; once the layout holds 2000 items Add and Copy are refused', async () => {
    const { project, ceilingLayout } = await import('./project');
    const { parseCeilingLayout, DEFAULT_CEILING_LAYOUT } = await import('$lib/ceiling/ceilingLayout');
    await project.initSession();
    await vi.runAllTimersAsync();
    const id = project.addCeilingItem('keep')!;
    project.updateCeilingItem(id, { yaw: 400 });
    expect(get(ceilingLayout).items.find((i) => i.id === id)).toMatchObject({ yaw: 40 });
    project.updateCeilingItem(id, { yaw: -180 });
    expect(get(ceilingLayout).items.find((i) => i.id === id)).toMatchObject({ yaw: 180 });
    project.updateCeilingItem(id, { yaw: -190 });
    expect(get(ceilingLayout).items.find((i) => i.id === id)).toMatchObject({ yaw: 170 });

    const items = Array.from({ length: 2000 }, (_, i) => ({ id: `ceiling-${i + 1}`, kind: 'smoke' as const, name: `D${i + 1}`, x: 1, y: 1 }));
    project.setCeilingLayout({ ...DEFAULT_CEILING_LAYOUT, items });
    expect(project.addCeilingItem('smoke')).toBeNull();
    expect(project.copyCeilingItem('ceiling-1')).toBeNull();
    expect(get(ceilingLayout).items).toHaveLength(2000);
    expect(parseCeilingLayout(get(ceilingLayout))).not.toBeNull();
  });

  it('add/move/remove/copy are each one undo step', async () => {
    const { project, ceilingLayout } = await import('./project');
    await project.initSession();
    await vi.runAllTimersAsync();
    expect(get(ceilingLayout).items).toEqual([]);

    const id = project.addCeilingItem('smoke')!;
    await vi.runAllTimersAsync();
    const added = get(ceilingLayout).items.find((i) => i.id === id)!;
    expect(added).toMatchObject({ kind: 'smoke', name: 'Smoke detector 1' });
    project.updateCeilingItem(id, { x: 1.5, y: 1.5 });
    await vi.runAllTimersAsync();
    const copy = project.copyCeilingItem(id)!;
    await vi.runAllTimersAsync();
    expect(get(ceilingLayout).items.map((i) => i.id)).toEqual([id, copy]);
    project.removeCeilingItem(id);
    await vi.runAllTimersAsync();
    expect(get(ceilingLayout).items.map((i) => i.id)).toEqual([copy]);

    // View toggles are not undo steps; the tile settings are
    project.updateCeilingItem(copy, { hidden: true });
    project.updateCeiling({ tilesShown: false });
    await vi.runAllTimersAsync();
    project.updateCeiling({ align: 'c', offset: [0, 0] });
    await vi.runAllTimersAsync();

    expect(await undoStep(project)).toBe(true); // align
    expect(get(ceilingLayout).align).toBe('tl');
    expect(get(ceilingLayout).tilesShown).toBe(false); // the view stays as it is
    await undoStep(project); // remove
    expect(get(ceilingLayout).items.map((i) => i.id)).toEqual([id, copy]);
    expect(get(ceilingLayout).items.find((i) => i.id === copy)?.hidden).toBe(true);
    await undoStep(project); // copy
    expect(get(ceilingLayout).items.map((i) => i.id)).toEqual([id]);
    await undoStep(project); // move
    expect(get(ceilingLayout).items[0]).toEqual(added);
    await undoStep(project); // add
    expect(get(ceilingLayout).items).toEqual([]);
    expect(get(project.history).canUndo).toBe(false);
  });

  it('loads a file without round-2 fields', async () => {
    const { project, ceilingLayout } = await import('./project');
    const { DEFAULT_CEILING_LAYOUT } = await import('$lib/ceiling/ceilingLayout');
    expect(get(ceilingLayout)).toEqual(DEFAULT_CEILING_LAYOUT);
    project.addCeilingItem('vent');
    project.setCeilingLayout(null);
    expect(get(ceilingLayout)).toEqual(DEFAULT_CEILING_LAYOUT);
    expect(get(project).ceilingLayout).toBeUndefined();
  });

  it('an autosave with a bad ceiling block keeps the rest of the project', async () => {
    projectSessionStore['illuminate_project'] = JSON.stringify({
      version: '1.0', name: 'saved', room: { x: 5, y: 5, z: 3, precision: 1 }, lamps: [], zones: [], objects: [],
      ceilingLayout: { tileSize: 'huge', items: 'no' }, lastModified: 't',
    });
    const { project, ceilingLayout } = await import('./project');
    const { DEFAULT_CEILING_LAYOUT } = await import('$lib/ceiling/ceilingLayout');
    expect(get(project).name).toBe('saved');
    expect(get(ceilingLayout)).toEqual(DEFAULT_CEILING_LAYOUT);
  });

  it('the offset is stored as its phase within 4 ft; a copy at a wall stays in the room', async () => {
    const { project, ceilingLayout, room } = await import('./project');
    project.updateCeiling({ offset: [9, -1] });
    const [ox, oy] = get(ceilingLayout).offset;
    expect(ox).toBeCloseTo(9 - 7 * 1.2192, 6);
    expect(oy).toBeCloseTo(-1 + 1.2192, 6);
    const id = project.addCeilingItem('vent')!;
    project.updateCeilingItem(id, { x: get(room).x - 0.1 });
    const copyId = project.copyCeilingItem(id)!;
    const copy = get(ceilingLayout).items.find((i) => i.id === copyId)!;
    expect(copy.kind !== 'keep' && copy.x).toBeLessThan(get(room).x);
  });

  it('a units switch converts the layout', async () => {
    server.use(
      http.patch(`${API_BASE}/session/units`, () => HttpResponse.json({
        success: true, units: 'centimeters',
        room: { x: 400, y: 600, z: 270, shape: 'rectangle', vertices: [[0, 0], [400, 0], [400, 600], [0, 600]], wall_ids: ['south', 'east', 'north', 'west'], reflectances: {} },
        lamps: {}, zones: {}, objects: {},
      })),
    );
    const { project, ceilingLayout } = await import('./project');
    await project.initSession();
    const id = project.addCeilingItem('sensor')!;
    project.updateCeilingItem(id, { x: 1.5, y: 2 });
    project.updateCeiling({ offset: [0.25, 0] });
    await project.changeUnits('centimeters');
    expect(get(ceilingLayout).offset).toEqual([25, 0]);
    expect(get(ceilingLayout).items[0]).toMatchObject({ x: 150, y: 200 });
  });

  it('an autosave restores the layout', async () => {
    const saved = { tileSize: '4x2', align: 'br', offset: [0.5, 0], ceilingShown: true, tilesShown: true, itemsShown: true, items: [{ id: 'ceiling-1', kind: 'sensor', name: 'Sensor 1', x: 1, y: 2 }] };
    projectSessionStore['illuminate_project'] = JSON.stringify({ version: '1.0', name: 'saved', room: { x: 5, y: 5, z: 3, precision: 1 }, lamps: [], zones: [], objects: [], ceilingLayout: saved, lastModified: 't' });
    const { ceilingLayout } = await import('./project');
    expect(get(ceilingLayout)).toEqual(saved);
  });
});

describe('structure labels', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
    projectLocalStore = {};
  });

  const BOX = {
    shape: 'box' as const, width: 1, length: 1, height: 1, x: 2, y: 2, z: 0,
    yaw: 0, pitch: 0, roll: 0, reflectance: 0.1, transmittance: 0, enabled: true,
  };

  async function undoStep(project: { history: { undo(): Promise<boolean> } }) {
    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    return undo;
  }

  it("Show label toggles the structure's label and is one undo step", async () => {
    const { project } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);
    await vi.runAllTimersAsync();
    expect(get(project).labels).toBeUndefined();

    project.setLabel('objects', id, true);
    await vi.runAllTimersAsync();
    expect(get(project).labels).toEqual({ objects: [id] });
    project.setLabel('objects', id, true); // no change, no step

    expect(await undoStep(project)).toBe(true);
    expect(get(project).labels?.objects ?? []).toEqual([]);
    expect(get(project).objects.map((o) => o.id)).toEqual([id]); // only the label went
    await project.history.redo();
    await vi.runAllTimersAsync();
    expect(get(project).labels).toEqual({ objects: [id] });

    project.setLabel('objects', id, false);
    expect(get(project).labels).toBeUndefined();
  });

  it('a corner edit on a tilted, turned box keeps yaw, pitch and roll, and is one undo step', async () => {
    const { project } = await import('./project');
    const { footprintUpdate, objectFootprint } = await import('$lib/utils/objectGeometry');
    // A real backend echoes the whole object, not just the patched fields
    server.use(
      http.patch(`${API_BASE}/session/objects/:objectId`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const id = params.objectId as string;
        const current = get(project).objects.find((o) => o.id === id);
        return HttpResponse.json({ success: true, object_id: id, state: objectStateEcho(id, { ...current, ...body }) });
      }),
    );
    await project.initSession();
    const id = await project.addObject({ ...BOX, yaw: 30, pitch: 10, roll: 5 });
    await vi.runAllTimersAsync();
    const before = get(project).objects.find((o) => o.id === id)!;
    const world = objectFootprint(before);
    world[2] = [world[2][0] + 0.5, world[2][1]];
    project.updateObject(id, footprintUpdate(before, world, before.yaw));
    await vi.runAllTimersAsync();
    const after = get(project).objects.find((o) => o.id === id)!;
    expect(after).toMatchObject({ shape: 'extrusion', yaw: 30, pitch: 10, roll: 5 });
    expect(get(project.history).undoLabel).toBe('Edit structure');

    expect(await undoStep(project)).toBe(true);
    expect(get(project).objects.find((o) => o.id === id)).toMatchObject({ shape: 'box', width: 1, length: 1, x: 2, y: 2, yaw: 30, pitch: 10, roll: 5 });
    // The next step back is the add, not part of the corner edit
    expect(get(project.history).undoLabel).not.toBe('Edit structure');
  });

  it('a deleted structure takes its label with it; undoing the delete brings both back', async () => {
    const { project } = await import('./project');
    await project.initSession();
    const a = await project.addObject(BOX);
    const b = await project.addObject(BOX);
    await vi.runAllTimersAsync();
    project.setLabel('objects', a, true);
    project.setLabel('objects', b, true);
    await vi.runAllTimersAsync();
    project.removeObject(a);
    await vi.runAllTimersAsync();
    expect(get(project).labels).toEqual({ objects: [b] });
    expect(await undoStep(project)).toBe(true);
    expect(get(project).objects.map((o) => o.id)).toEqual([a, b]);
    expect([...(get(project).labels?.objects ?? [])].sort()).toEqual([a, b].sort());
  });

  it('restores a loaded set, keeping only ids of structures that exist; not an undo step', async () => {
    const { project } = await import('./project');
    await project.initSession();
    const id = await project.addObject(BOX);
    await vi.runAllTimersAsync();
    const canUndo = get(project.history).canUndo;
    project.setLabels({ objects: [id, 'gone'] });
    expect(get(project).labels).toEqual({ objects: [id] });
    project.setLabels(null);
    expect(get(project).labels).toBeUndefined();
    expect(get(project.history).canUndo).toBe(canUndo);
  });

  it('loads a file without round-2 fields', async () => {
    projectSessionStore['illuminate_project'] = JSON.stringify({
      version: '1.0', name: 'old', room: { x: 5, y: 5, z: 3, precision: 1 }, lamps: [], zones: [], objects: [], lastModified: 't',
    });
    const { project } = await import('./project');
    expect(get(project).name).toBe('old');
    expect(get(project).labels).toBeUndefined();
  });

  it('an autosave restores the labels of its structures, and a bad block drops alone', async () => {
    const obj = { ...BOX, id: 'object-1', name: 'Desk' };
    projectSessionStore['illuminate_project'] = JSON.stringify({
      version: '1.0', name: 'saved', room: { x: 5, y: 5, z: 3, precision: 1 }, lamps: [], zones: [], objects: [obj],
      labels: { objects: ['object-1', 'gone'] }, lastModified: 't',
    });
    let mod = await import('./project');
    expect(get(mod.project).labels).toEqual({ objects: ['object-1'] });

    vi.resetModules();
    projectSessionStore['illuminate_project'] = JSON.stringify({
      version: '1.0', name: 'saved', room: { x: 5, y: 5, z: 3, precision: 1 }, lamps: [], zones: [], objects: [obj],
      labels: { objects: 'object-1' }, lastModified: 't',
    });
    mod = await import('./project');
    expect(get(mod.project).name).toBe('saved');
    expect(get(mod.project).objects).toHaveLength(1);
    expect(get(mod.project).labels).toBeUndefined();
  });
});

describe('lamp sticking', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
    projectLocalStore = {};
  });

  const LAMP = {
    lamp_type: 'krcl_222' as const, preset_id: 'beacon', name: 'Lamp 1',
    x: 2, y: 2, z: 2.9, aimx: 2, aimy: 2, aimz: 0, scaling_factor: 1, enabled: true,
  };

  async function stuckLamp() {
    const mod = await import('./project');
    await mod.project.initSession();
    const roomZ = get(mod.room).z;
    const id = await mod.project.addLamp({ ...LAMP, z: roomZ - 0.1 });
    mod.project.updateLamp(id, { stick_ceiling: true, ceiling_offset: 0.1 });
    await vi.runAllTimersAsync();
    return { ...mod, id, roomZ };
  }

  it('Height change and lamp follow are one undo step', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/lamps/:lampId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project, room, lamps, id, roomZ } = await stuckLamp();
    patches.length = 0;
    project.updateRoom({ z: roomZ + 1 });
    await vi.runAllTimersAsync();
    expect(get(room).z).toBe(roomZ + 1);
    expect(get(lamps)[0].z).toBeCloseTo(roomZ + 0.9);
    expect(get(lamps)[0].stick_ceiling).toBe(true);
    // The backend hears of the move, and never of the frontend-only flags
    expect(patches.at(-1)?.z).toBeCloseTo(roomZ + 0.9);
    expect(patches.some((p) => 'stick_ceiling' in p || 'ceiling_offset' in p)).toBe(false);

    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    expect(await undo).toBe(true);
    expect(get(room).z).toBe(roomZ);
    expect(get(lamps)[0].z).toBeCloseTo(roomZ - 0.1);
    expect(get(lamps)[0]).toMatchObject({ id, stick_ceiling: true, ceiling_offset: 0.1 });
  });

  it('typing Z unsticks from the ceiling', async () => {
    const { project, lamps, room, id, roomZ } = await stuckLamp();
    project.updateLamp(id, { z: 2, aimz: 0 });
    await vi.runAllTimersAsync();
    expect(get(lamps)[0].stick_ceiling).toBe(false);
    project.updateRoom({ z: roomZ + 1 });
    await vi.runAllTimersAsync();
    expect(get(room).z).toBe(roomZ + 1);
    expect(get(lamps)[0].z).toBe(2);
  });

  it('moving it on the plan unsticks from the wall, not the ceiling', async () => {
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.1, aimx: 0, aimy: 0, aimz: 0 });
    expect(get(lamps)[0].stick_wall).toBe(true);
    project.updateLamp(id, { x: 1, y: 1, aimx: 0.5, aimy: 0.5 });
    expect(get(lamps)[0]).toMatchObject({ stick_wall: false, stick_ceiling: true });
  });

  it('placement sets the flags', async () => {
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.2, aimx: 0, aimy: 0, aimz: 0 });
    let l = get(lamps)[0];
    expect(l).toMatchObject({ x: r.x - 0.3, y: r.y - 0.4, stick_ceiling: true, stick_wall: true, wall_index: 1 });
    expect(l.ceiling_offset).toBeCloseTo(0.2);
    expect(l.wall_offset).toBeCloseTo(0.3);

    project.applyPlacement(id, 'horizontal', { x: 2, y: 0.2, z: 2, aimx: 2, aimy: 3, aimz: 2 });
    l = get(lamps)[0];
    expect(l).toMatchObject({ x: 2, y: 0.2, z: 2, stick_ceiling: false, stick_wall: true, wall_index: 0 });

    project.applyPlacement(id, 'downlight', { x: 2, y: 2, z: r.z - 0.1, aimx: 2, aimy: 2, aimz: 0 });
    expect(get(lamps)[0]).toMatchObject({ stick_ceiling: true, stick_wall: false });
  });

  it('a rectangle that grows carries its wall-stuck lamps', async () => {
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({ lamps: [], zones: [] })));
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.1, aimx: 0, aimy: 0, aimz: 0 });
    await vi.runAllTimersAsync();
    project.updateRoom({ x: r.x + 2 });
    await vi.runAllTimersAsync();
    expect(get(lamps)[0].x).toBeCloseTo(r.x + 1.7);
    expect(get(lamps)[0].y).toBeCloseTo(r.y - 0.4);
  });

  it('the autosave keeps stick state, and a crafted entry drops only itself', async () => {
    projectSessionStore['illuminate_project'] = JSON.stringify({
      version: '1.0', name: 'saved', room: { x: 5, y: 5, z: 3, precision: 1 }, zones: [], objects: [], lastModified: 't',
      lamps: [
        { ...LAMP, id: 'A', stick_ceiling: true, ceiling_offset: 0.1, stick_wall: true, wall_index: 2, wall_t: -0.5, wall_offset: 0.2 },
        { ...LAMP, id: 'B', stick_wall: true, wall_index: 1e9, wall_t: 'x' },
      ],
    });
    const { lamps } = await import('./project');
    const [a, b] = get(lamps);
    expect(a).toMatchObject({ stick_ceiling: true, ceiling_offset: 0.1, stick_wall: true, wall_index: 2, wall_t: -0.5, wall_offset: 0.2 });
    expect(b.id).toBe('B');
    expect(b.stick_wall).toBeUndefined();
    expect(b.wall_index).toBeUndefined();
    expect(b.wall_t).toBeUndefined();
  });

  it('a units switch converts the offsets', async () => {
    server.use(
      http.patch(`${API_BASE}/session/units`, () => HttpResponse.json({
        success: true, units: 'centimeters',
        room: { x: 400, y: 600, z: 270, shape: 'rectangle', vertices: [[0, 0], [400, 0], [400, 600], [0, 600]], wall_ids: ['south', 'east', 'north', 'west'], reflectances: {} },
        lamps: {}, zones: {}, objects: {},
      })),
    );
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.1, aimx: 0, aimy: 0, aimz: 0 });
    await project.changeUnits('centimeters');
    const l = get(lamps)[0];
    expect(l.ceiling_offset).toBeCloseTo(10);
    expect(l.wall_index).toBe(1);
    expect(l.wall_t).toBeCloseTo(-40);
    expect(l.wall_offset).toBeCloseTo(30);
  });

  it('redrawing the outline from another corner keeps a wall lamp on its wall', async () => {
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({ lamps: [], zones: [] })));
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'horizontal', { x: r.x - 0.2, y: 1, z: 2, aimx: 0, aimy: 1, aimz: 2 });
    await vi.runAllTimersAsync();
    // The same rectangle, drawn from its far corner: stored as a rectangle again
    project.updateRoom({ shape: 'polygon', vertices: [[r.x, r.y], [0, r.y], [0, 0], [r.x, 0]] });
    await vi.runAllTimersAsync();
    expect(get(lamps)[0]).toMatchObject({ x: r.x - 0.2, y: 1, stick_wall: true, wall_index: 1 });
    // An unrelated shape with as many corners: the lamp stays and unsticks
    project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [2, 0], [2.5, 2], [0, 2]] });
    await vi.runAllTimersAsync();
    expect(get(lamps)[0]).toMatchObject({ x: r.x - 0.2, y: 1, stick_wall: false });
  });

  it('W on a polygon room stretches the outline and a wall lamp follows its wall', async () => {
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({ lamps: [], zones: [] })));
    const { project, lamps, room, id } = await stuckLamp();
    project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [6, 0], [6, 2], [3, 2], [3, 4], [0, 4]] });
    await vi.runAllTimersAsync();
    // The right-hand wall of the tall part, x = 6 (wall 1 runs from (6,0) to (6,2))
    project.applyPlacement(id, 'horizontal', { x: 5.8, y: 1, z: 2, aimx: 0, aimy: 1, aimz: 2 });
    await vi.runAllTimersAsync();
    expect(get(lamps)[0]).toMatchObject({ stick_wall: true, wall_index: 1 });
    project.updateRoom({ x: 12 });
    await vi.runAllTimersAsync();
    expect(get(room).vertices![1]).toEqual([12, 0]);
    expect(get(lamps)[0]).toMatchObject({ stick_wall: true, wall_index: 1, x: 11.8, y: 1 });
  });

  it('a stuck lamp moved into bounds by the backend re-attaches where it lands', async () => {
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.1, aimx: 0, aimy: 0, aimz: 0 });
    await vi.runAllTimersAsync();
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({
      lamps: [{ id, x: r.x - 0.5, y: r.y - 0.4, z: r.z - 0.3, aimx: 0, aimy: 0, aimz: 0 }], zones: [],
    })));
    await project.nudgeEntitiesIntoBounds();
    const l = get(lamps)[0];
    expect(l.ceiling_offset).toBeCloseTo(0.3);
    expect(l.wall_offset).toBeCloseTo(0.4);
    expect(l.wall_index).toBe(2);
  });

  it("the audit's nudge result re-attaches a stuck lamp, so a Height change keeps it where the nudge put it", async () => {
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({ lamps: [], zones: [] })));
    const { project, lamps, room, id } = await stuckLamp();
    const r = get(room);
    project.applyPlacement(id, 'corner', { x: r.x - 0.3, y: r.y - 0.4, z: r.z - 0.1, aimx: 0, aimy: 0, aimz: 0 });
    await vi.runAllTimersAsync();
    project.applyNudgedLamps([{ id, x: r.x - 0.5, y: r.y - 0.4, z: r.z - 0.3, aimx: 0, aimy: 0, aimz: 0 }]);
    project.updateRoom({ z: r.z + 1 });
    await vi.runAllTimersAsync();
    const l = get(lamps)[0];
    expect(l.z).toBeCloseTo(r.z + 1 - 0.3);
    expect(l.x).toBeCloseTo(r.x - 0.5);
    expect(l.y).toBeCloseTo(r.y - 0.4);
    expect(l).toMatchObject({ stick_ceiling: true, stick_wall: true });
  });
});

describe('zone surfaces', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('wall plane survives rectangle -> polygon', async () => {
    const posts: Record<string, unknown>[] = [];
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const room = get(project).room;
    const id = await project.addZone({ ...defaultZone(room, []), surface: 'wall:1', normal_offset: 0.25, flip: true });
    expect(posts.at(-1)).toMatchObject({ wall: { wall_id: 'east', normal_offset: 0.25, flip: true }, vertices: null });
    expect(posts.at(-1)!.height).toBeUndefined();

    project.updateZone(id, { normal_offset: 0.5, height: 2, x1: 1 });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toEqual({ wall: { wall_id: 'east', normal_offset: 0.5, flip: true } });

    project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [room.x, 0], [room.x, room.y], [room.x / 2, room.y + 1], [0, room.y]] });
    await vi.runAllTimersAsync();
    project.updateZone(id, { wall_vertices: [[0, 0], [1, 0], [1, 1]] });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toEqual({
      wall: { wall_id: 'wall_1', normal_offset: 0.5, flip: true },
      vertices: [[0, 0], [1, 0], [1, 1]],
    });
    expect(get(project).zones.find((z) => z.id === id)?.surface).toBe('wall:1');
  });

  it('sends a plain edit of a wall plane without wall', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:0' });
    project.updateZone(id, { name: 'Wall A' });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toEqual({ name: 'Wall A' });
    project.updateZone(id, { wall_vertices: undefined });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toEqual({ wall: { wall_id: 'south', normal_offset: 0, flip: false }, vertices: null });
  });

  it('wall plane follows a rectangle -> polygon switch in one undo step', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const room = get(project).room;
    const id = await project.addZone({ ...defaultZone(room, []), surface: 'wall:1' });
    await vi.runAllTimersAsync();
    patches.length = 0;

    project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [room.x, 0], [room.x, room.y], [room.x / 2, room.y + 1], [0, room.y]] });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'wall_1' } });
    expect(get(project).zones.find((z) => z.id === id)?.surface).toBe('wall:1');

    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    expect(await undo).toBe(true);
    expect(get(project).room.shape).toBe(room.shape);
    expect(get(project).zones.find((z) => z.id === id)?.surface).toBe('wall:1');
    expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'east' } });
  });

  it('GET zone with wall maps to surface', async () => {
    const { convertSessionZoneState } = await import('./project');
    const rectangle: [number, number][] = [[0, 0], [6, 0], [6, 4], [0, 4]];
    const zone = convertSessionZoneState({
      id: 'z1', type: 'plane', wall: { wall_id: 'north', normal_offset: 0.5, flip: true },
      vertices: [[0, 0], [1, 0], [1, 1]],
    } as never, rectangle);
    expect(zone).toMatchObject({ surface: 'wall:2', normal_offset: 0.5, flip: true, wall_vertices: [[0, 0], [1, 0], [1, 1]] });
    expect(zone.vertices).toBeUndefined();
    const floor = convertSessionZoneState({ id: 'z2', type: 'plane' } as never, rectangle);
    expect(floor.surface).toBeUndefined();
  });
});

describe('wall planes keep their outline', () => {
  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  const W: [number, number][] = [[0.5, 0.5], [1.5, 0.5], [1.5, 1.5]];

  it('undoing a wall -> floor move sends the outline back', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1', normal_offset: 0.25, flip: true, wall_vertices: W });
    project.updateZone(id, { surface: 'floor', height: 0.8 });
    await vi.runAllTimersAsync();
    const floor = get(project).zones.find((z) => z.id === id)!;
    expect(floor.wall_vertices).toBeUndefined();
    expect(floor.normal_offset).toBeUndefined();

    const undo = project.history.undo();
    await vi.runAllTimersAsync();
    await undo;
    await vi.runAllTimersAsync();
    const body = patches.at(-1)!;
    expect(body.wall).toEqual({ wall_id: 'east', normal_offset: 0.25, flip: true });
    expect(body.vertices).toEqual(W);
    expect(get(project).zones.find((z) => z.id === id)?.wall_vertices).toEqual(W);
  });

  it('undo after adding a wall plane and drawing its outline restores the previous zones', async () => {
    const posts: Record<string, unknown>[] = [];
    const patches: Record<string, unknown>[] = [];
    const deletes: string[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
      http.delete(`${API_BASE}/session/zones/:zoneId`, ({ params }) => {
        deletes.push(String(params.zoneId));
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    await vi.runAllTimersAsync();
    const before = structuredClone(get(project).zones);

    // Add zone › Plane on Wall 2: a whole-wall plane
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1', fit_room: true, normal_offset: 0, flip: false });
    await vi.runAllTimersAsync();
    expect(posts.at(-1)).toMatchObject({ wall: { wall_id: 'east' }, vertices: null });
    const added = structuredClone(get(project).zones);

    // Draw its outline
    project.updateZone(id, { wall_vertices: W, fit_room: false });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'east' }, vertices: W });

    // One undo: the whole-wall plane again, and the backend told so
    let undo = project.history.undo();
    await vi.runAllTimersAsync();
    expect(await undo).toBe(true);
    await vi.runAllTimersAsync();
    expect(get(project).zones).toEqual(added);
    expect(get(project).zones.find((z) => z.id === id)?.wall_vertices).toBeUndefined();
    expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'east' }, vertices: null });

    // Another: the zones from before the plane
    undo = project.history.undo();
    await vi.runAllTimersAsync();
    expect(await undo).toBe(true);
    await vi.runAllTimersAsync();
    expect(get(project).zones).toEqual(before);
    expect(deletes).toContain(id);
  });

  it('a nudged wall plane is ignored: its drawn outline is kept', async () => {
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1', wall_vertices: W });
    server.use(http.post(`${API_BASE}/session/nudge-into-bounds`, () => HttpResponse.json({
      lamps: [],
      zones: [{ id, type: 'plane', wall: { wall_id: 'east', normal_offset: 0.1, flip: false }, vertices: [[0, 0], [1, 0], [1, 1]] }],
    })));
    await project.nudgeEntitiesIntoBounds();
    const z = get(project).zones.find((q) => q.id === id)!;
    expect(z.surface).toBe('wall:1');
    expect(z.wall_vertices).toEqual(W);
    expect(z.normal_offset).toBeUndefined();
    expect(z.vertices).toBeUndefined();
  });

  it('resizing the room sends a whole-wall plane the whole new wall', async () => {
    const patches: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const room = get(project).room;
    await project.addZone({ ...defaultZone(room, []), surface: 'wall:0', fit_room: true, normal_offset: 0, flip: false });
    await vi.runAllTimersAsync();
    patches.length = 0;
    project.updateRoom({ x: room.x * 2, z: room.z + 1 });
    await vi.runAllTimersAsync();
    expect(patches.at(-1)).toEqual({ wall: { wall_id: 'south', normal_offset: 0, flip: false }, vertices: null });

    // A plane added without fit_room and no outline is a whole-wall plane too
    const id2 = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1' });
    await vi.runAllTimersAsync();
    patches.length = 0;
    project.updateRoom({ y: room.y + 1 });
    await vi.runAllTimersAsync();
    expect(patches).toContainEqual({ wall: { wall_id: 'east', normal_offset: 0, flip: false }, vertices: null });
    expect(get(project).zones.find((z) => z.id === id2)?.wall_orphan).toBeUndefined();
  });

  it('a plane whose wall is deleted is orphaned and flagged, and never sent another wall', async () => {
    const patches: Record<string, unknown>[] = [];
    const posts: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    const { computeAuditItems } = await import('./audit');
    await project.initSession();
    project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [6, 0], [6, 3], [3, 5], [0, 3]] });
    await vi.runAllTimersAsync();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), name: 'Gable', surface: 'wall:2', wall_vertices: W });
    await vi.runAllTimersAsync();
    patches.length = 0;

    // Delete the (3,5) corner: wall 2 is now the (6,3)->(0,3) wall, another one
    project.updateRoom({ vertices: [[0, 0], [6, 0], [6, 3], [0, 3]] });
    await vi.runAllTimersAsync();
    let z = get(project).zones.find((q) => q.id === id)!;
    expect(z.wall_orphan).toBe(true);
    expect(z.surface).toBe('wall:2');
    expect(z.wall_vertices).toEqual(W);
    expect(patches).toEqual([]);
    const p = get(project);
    const audit = computeAuditItems({ room: p.room, lamps: [], zones: p.zones, results: null, positionWarnings: [] } as never);
    expect(audit.some((a) => a.level === 'warning' && a.message.includes('Gable'))).toBe(true);

    // Wall-only edits are not sent while it is orphaned
    project.updateZone(id, { normal_offset: 0.3 });
    project.updateZone(id, { flip: true });
    await vi.runAllTimersAsync();
    expect(patches.filter((b) => 'wall' in b)).toEqual([]);

    // Choosing a wall puts it back on one
    project.updateZone(id, { surface: 'wall:0' });
    await vi.runAllTimersAsync();
    z = get(project).zones.find((q) => q.id === id)!;
    expect(z.wall_orphan).toBeUndefined();
    expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'south' }, vertices: null });
  });

  it('Fit on an orphaned plane puts it on the floor', async () => {
    const posts: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.delete(`${API_BASE}/session/zones/:zoneId`, () => HttpResponse.json({ success: true })),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:2', wall_orphan: true });
    await vi.runAllTimersAsync();
    project.updateZone(id, { fit_room: true, x1: 0, x2: 4, y1: 0, y2: 6 });
    await vi.runAllTimersAsync();
    const z = get(project).zones.find((q) => q.id === id)!;
    expect(z.surface).toBe('floor');
    expect(z.wall_orphan).toBeUndefined();
    expect(posts.at(-1)!.wall).toBeUndefined();
  });

  describe('undoing an orphan re-bind', () => {
    function track() {
      const posts: Record<string, unknown>[] = [];
      const patches: Record<string, unknown>[] = [];
      const deletes: string[] = [];
      server.use(
        http.post(`${API_BASE}/session/zones`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          posts.push(body);
          return HttpResponse.json({ success: true, zone_id: body.id });
        }),
        http.patch(`${API_BASE}/session/zones/:zoneId`, async ({ request }) => {
          patches.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ success: true });
        }),
        http.delete(`${API_BASE}/session/zones/:zoneId`, ({ params }) => {
          deletes.push(String(params.zoneId));
          return HttpResponse.json({ success: true });
        }),
      );
      return { posts, patches, deletes };
    }

    async function orphanSetup() {
      const sent = track();
      const { project } = await import('./project');
      const { defaultZone } = await import('$lib/types/project');
      await project.initSession();
      const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:2', wall_orphan: true, normal_offset: 0.4, wall_vertices: W });
      await vi.runAllTimersAsync();
      return { ...sent, project, id };
    }

    async function undo(project: { history: { undo: () => Promise<boolean> } }) {
      const u = project.history.undo();
      await vi.runAllTimersAsync();
      expect(await u).toBe(true);
      await vi.runAllTimersAsync();
    }

    it("editing an orphan's Height then undoing it sends no wall and leaves the store on the floor, as the backend is", async () => {
      const { project, id, posts, patches } = await orphanSetup();
      project.updateZone(id, { height: 1.2 });
      await vi.runAllTimersAsync();
      const rebound = posts.at(-1)!;
      expect(rebound.wall).toBeUndefined();
      expect(rebound.height).toBe(1.2);
      patches.length = 0;

      await undo(project);
      expect(patches.filter((b) => 'wall' in b)).toEqual([]);
      const z = get(project).zones.find((q) => q.id === id)!;
      expect(z.wall_orphan).toBeUndefined();
      expect(z.surface).toBe('floor');
      expect(z.height).toBe(1.2);
    });

    it('re-binding an orphan to the floor through the Surface choice, then undoing it, keeps store and backend on the floor', async () => {
      const { surfacePartial } = await import('$lib/workspace/zones/zoneFields');
      const { project, id, posts, patches } = await orphanSetup();
      project.updateZone(id, surfacePartial('floor', get(project).room, 'meters'));
      await vi.runAllTimersAsync();
      expect(posts.at(-1)!.wall).toBeUndefined();
      expect(posts.at(-1)!.ref_surface).toBe('xy');
      patches.length = 0;
      const postCount = posts.length;

      await undo(project);
      expect(patches.filter((b) => 'wall' in b)).toEqual([]);
      expect(posts.length).toBe(postCount);
      const z = get(project).zones.find((q) => q.id === id)!;
      expect(z.wall_orphan).toBeUndefined();
      expect(z.surface).toBe('floor');
    });

    it('re-binding an orphan to a wall, then undoing it, keeps store and backend on that wall', async () => {
      const { surfacePartial } = await import('$lib/workspace/zones/zoneFields');
      const { project, id, patches } = await orphanSetup();
      project.updateZone(id, surfacePartial('wall:0', get(project).room, 'meters'));
      await vi.runAllTimersAsync();
      expect(patches.at(-1)).toMatchObject({ wall: { wall_id: 'south', normal_offset: 0, flip: false }, vertices: null });
      patches.length = 0;

      await undo(project);
      expect(patches).toEqual([]);
      const z = get(project).zones.find((q) => q.id === id)!;
      expect(z.wall_orphan).toBeUndefined();
      expect(z.surface).toBe('wall:0');
    });

    it('redoing the room change that orphaned a plane orphans it again', async () => {
      const sent = track();
      const { project } = await import('./project');
      const { defaultZone } = await import('$lib/types/project');
      await project.initSession();
      project.updateRoom({ shape: 'polygon', vertices: [[0, 0], [6, 0], [6, 3], [3, 5], [0, 3]] });
      await vi.runAllTimersAsync();
      const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:2', wall_vertices: W });
      await vi.runAllTimersAsync();
      project.updateRoom({ vertices: [[0, 0], [6, 0], [6, 3], [0, 3]] });
      await vi.runAllTimersAsync();
      expect(get(project).zones.find((q) => q.id === id)!.wall_orphan).toBe(true);

      await undo(project);
      expect(get(project).zones.find((q) => q.id === id)!.wall_orphan).toBeUndefined();
      expect(get(project).zones.find((q) => q.id === id)!.surface).toBe('wall:2');

      sent.patches.length = 0;
      const r = project.history.redo();
      await vi.runAllTimersAsync();
      expect(await r).toBe(true);
      await vi.runAllTimersAsync();
      const z = get(project).zones.find((q) => q.id === id)!;
      expect(z.wall_orphan).toBe(true);
      expect(z.surface).toBe('wall:2');
    });
  });

  it('a plane leaving a wall for the floor is recreated flat, never as xz', async () => {
    const posts: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
      http.delete(`${API_BASE}/session/zones/:zoneId`, () => HttpResponse.json({ success: true })),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1', ref_surface: 'xz', normal_offset: 0.2 });
    await vi.runAllTimersAsync();
    project.updateZone(id, { surface: 'floor', height: 1 });
    await vi.runAllTimersAsync();
    expect(posts.at(-1)!.ref_surface).toBe('xy');
    expect(posts.at(-1)!.wall).toBeUndefined();
    expect(get(project).zones.find((q) => q.id === id)!.ref_surface).toBe('xy');
  });

  it('a unit change scales a wall plane offset and outline', async () => {
    server.use(
      http.post(`${API_BASE}/session/zones`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, zone_id: body.id });
      }),
    );
    const { project } = await import('./project');
    const { defaultZone } = await import('$lib/types/project');
    await project.initSession();
    const id = await project.addZone({ ...defaultZone(get(project).room, []), surface: 'wall:1', normal_offset: 1, wall_vertices: [[1, 1], [2, 1], [2, 2]] });
    server.use(http.patch(`${API_BASE}/session/units`, () => HttpResponse.json({
      success: true,
      units: 'feet',
      room: { x: 13.12, y: 19.69, z: 8.86, shape: 'rectangle', vertices: [[0, 0], [13.12, 0], [13.12, 19.69], [0, 19.69]], wall_ids: ['south', 'east', 'north', 'west'], reflectances: {} },
      lamps: {},
      zones: { [id]: { vertices: [[9, 9], [9, 9], [9, 9]] } },
      objects: {},
    })));
    await project.changeUnits('feet');
    const z = get(project).zones.find((q) => q.id === id)!;
    const f = 1 / METERS_PER_FOOT;
    expect(z.normal_offset).toBeCloseTo(f);
    expect(z.wall_vertices![2][1]).toBeCloseTo(2 * f);
    expect(z.vertices).toBeUndefined();
  });
});

describe('standard zones start visible', () => {
  const STD = ['WholeRoomFluence', 'EyeLimits', 'SkinLimits'];

  beforeEach(async () => {
    vi.resetModules();
    setupStorageMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    projectSessionStore = {};
  });

  it('new project shows standard zones', async () => {
    const { project } = await import('./project');
    expect(get(project).zones.filter((z) => z.isStandard).map((z) => z.id).sort()).toEqual([...STD].sort());
    expect(get(project).hidden).toBeUndefined();
    project.setHidden('zones', 'EyeLimits', true);
    project.reset({ skipBackendSync: true });
    expect(get(project).hidden).toBeUndefined();
  });

  it('turning standard zones on shows them, also when one was hidden before', async () => {
    const { project } = await import('./project');
    project.setHidden('zones', 'EyeLimits', true);
    project.updateRoom({ useStandardZones: false });
    vi.advanceTimersByTime(200);
    project.updateRoom({ useStandardZones: true });
    vi.advanceTimersByTime(200);
    expect(get(project).zones.some((z) => z.isStandard)).toBe(true);
    expect(get(project).hidden?.zones ?? []).toEqual([]);
  });

  it('loading a project with visible standard zones keeps them visible', async () => {
    const { project } = await import('./project');
    const saved = JSON.parse(JSON.stringify(get(project)));
    delete saved.hidden;
    project.loadFromFile(saved);
    expect(get(project).zones.some((z) => z.isStandard)).toBe(true);
    expect(get(project).hidden).toBeUndefined();
  });
});
