/**
 * Tests for the ASHRAE 241 result store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';
import type { Ashrae241Inputs, Ashrae241Result } from '$lib/api/contract';

const mocks = vi.hoisted(() => ({
  getAshrae241Result: vi.fn(),
  updateSessionRoom: vi.fn(),
  createSession: vi.fn(),
  initSession: vi.fn(),
  getSessionZones: vi.fn(),
  getStateHashes: vi.fn(),
}));

vi.mock('$lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/api/client')>();
  return {
    ...actual,
    getAshrae241Result: mocks.getAshrae241Result,
    updateSessionRoom: mocks.updateSessionRoom,
    createSession: mocks.createSession,
    initSession: mocks.initSession,
    getSessionZones: mocks.getSessionZones,
    getStateHashes: mocks.getStateHashes,
  };
});

const classroomInputs = {
  space_type: 'classroom',
  occupants: 25,
} as unknown as Ashrae241Inputs;

const resultA = { id: 'a' } as unknown as Ashrae241Result;

function setupStorageMocks() {
  const mk = () => {
    let s: Record<string, string> = {};
    return {
      getItem: (k: string) => s[k] ?? null,
      setItem: (k: string, v: string) => { s[k] = v; },
      removeItem: (k: string) => { delete s[k]; },
      clear: () => { s = {}; },
      get length() { return Object.keys(s).length; },
      key: (i: number) => Object.keys(s)[i] ?? null,
    };
  };
  Object.defineProperty(globalThis, 'sessionStorage', { value: mk(), writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: mk(), writable: true });
}

async function load() {
  const { project } = await import('./project');
  const store = await import('./ashrae241');
  // The sync queue only drains once the session is live.
  await project.initSession();
  return { project, ...store };
}

describe('ashrae241 store', () => {
  beforeEach(() => {
    vi.resetModules();
    setupStorageMocks();
    mocks.getAshrae241Result.mockReset().mockResolvedValue(resultA);
    mocks.updateSessionRoom.mockReset().mockResolvedValue({ success: true });
    mocks.createSession.mockReset().mockResolvedValue({});
    mocks.getSessionZones.mockReset().mockResolvedValue({ zones: [] });
    mocks.getStateHashes.mockReset().mockResolvedValue({
      calc_state: { lamps: 0, calc_zones: {}, reflectance: 0, objects: 0 },
      update_state: { lamps: 0, calc_zones: {}, reflectance: 0 },
    });
    mocks.initSession.mockReset().mockResolvedValue({ success: true, message: 'ok', lamp_count: 0, zone_count: 0 });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is null and does not fetch without inputs', async () => {
    const { ashrae241Result, refreshAshrae241 } = await load();
    refreshAshrae241();
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Result)).toBeNull();
    expect(mocks.getAshrae241Result).not.toHaveBeenCalled();
  });

  it('debounces rapid input edits into one fetch', async () => {
    const { project, ashrae241Result } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    project.updateRoom({ ashrae241: { ...classroomInputs, occupants: 12 } });
    await vi.advanceTimersByTimeAsync(350);
    expect(mocks.getAshrae241Result).toHaveBeenCalledTimes(1);
    expect(get(ashrae241Result)).toEqual(resultA);
    unsub();
  });

  it('fetches only after the sync queue has sent the room update', async () => {
    let release!: () => void;
    mocks.updateSessionRoom.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ success: true }); })
    );
    const { project, ashrae241Result } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.getAshrae241Result).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.getAshrae241Result).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('refetches when results change (after a calculation)', async () => {
    const { project, ashrae241Result } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.getAshrae241Result).toHaveBeenCalledTimes(1);
    project.setResults({ calculatedAt: '2026-01-01T00:00:00Z', zones: {} });
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.getAshrae241Result).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('clearing the inputs resets the result without fetching', async () => {
    const { project, ashrae241Result } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Result)).toEqual(resultA);
    project.updateRoom({ ashrae241: null });
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Result)).toBeNull();
    expect(mocks.getAshrae241Result).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('keeps the last result on HTTP 423 without an error', async () => {
    const { ApiError } = await import('$lib/api/client');
    const { project, ashrae241Result, ashrae241Error, refreshAshrae241 } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    await vi.advanceTimersByTimeAsync(400);
    mocks.getAshrae241Result.mockRejectedValueOnce(new ApiError(423, 'locked'));
    refreshAshrae241();
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Result)).toEqual(resultA);
    expect(get(ashrae241Error)).toBeNull();
    unsub();
  });

  it('sets the error and keeps the last result on other failures', async () => {
    const { project, ashrae241Result, ashrae241Error, refreshAshrae241 } = await load();
    const unsub = ashrae241Result.subscribe(() => {});
    project.updateRoom({ ashrae241: classroomInputs });
    await vi.advanceTimersByTimeAsync(400);
    mocks.getAshrae241Result.mockRejectedValueOnce(new Error('boom'));
    refreshAshrae241();
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Result)).toEqual(resultA);
    expect(get(ashrae241Error)).toBe('boom');
    mocks.getAshrae241Result.mockResolvedValueOnce(resultA);
    refreshAshrae241();
    await vi.advanceTimersByTimeAsync(400);
    expect(get(ashrae241Error)).toBeNull();
    unsub();
  });
});
