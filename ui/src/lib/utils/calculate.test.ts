import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import type { StateHashes } from '$lib/types/project';

const hashes = (lamps: string): StateHashes => ({
  calc_state: { lamps, reflectance: 'r', calc_zones: {} },
  update_state: { lamps, reflectance: 'r', calc_zones: {} },
} as unknown as StateHashes);

const mocks = vi.hoisted(() => ({
  calculateSession: vi.fn(),
  fetchStateHashesDebounced: vi.fn(),
}));

vi.mock('$lib/stores/project', async () => {
  const { writable: w } = await import('svelte/store');
  const project = w({ zones: [], room: { useStandardZones: false }, results: null });
  return {
    project: { ...project, isSessionInitialized: () => true, setResults: vi.fn() },
    stateHashes: w<{ current: StateHashes | null; lastCalculated: StateHashes | null }>({ current: null, lastCalculated: null }),
    fetchStateHashesDebounced: mocks.fetchStateHashesDebounced,
  };
});

vi.mock('$lib/api/client', () => ({
  calculateSession: mocks.calculateSession,
  checkLampsSession: vi.fn(() => Promise.resolve(null)),
  getCalculationEstimate: vi.fn(() => Promise.resolve({ estimated_seconds: 1 })),
  getEfficacyExploreData: vi.fn(() => Promise.resolve(null)),
  ApiError: class extends Error { status = 0; },
  parseBudgetError: () => null,
}));

const { performCalculation } = await import('./calculate');
const { stateHashes } = await import('$lib/stores/project');

describe('performCalculation state hashes', () => {
  beforeEach(() => {
    mocks.calculateSession.mockReset();
    mocks.fetchStateHashesDebounced.mockReset();
    stateHashes.set({ current: hashes('A'), lastCalculated: null });
  });

  it('records the calculated hashes as both current and last calculated', async () => {
    mocks.calculateSession.mockResolvedValue({ success: true, zones: {}, state_hashes: hashes('A') });
    await performCalculation(false);
    expect(get(stateHashes)).toEqual({ current: hashes('A'), lastCalculated: hashes('A') });
    expect(mocks.fetchStateHashesDebounced).not.toHaveBeenCalled();
  });

  it('keeps hashes a mutation applied while the calculation ran, and refetches them', async () => {
    mocks.calculateSession.mockImplementation(async () => {
      // a lamp edit's response lands before the (slower) calculation response
      stateHashes.update((sh) => ({ ...sh, current: hashes('B') }));
      return { success: true, zones: {}, state_hashes: hashes('A') };
    });
    await performCalculation(false);
    expect(get(stateHashes).lastCalculated).toEqual(hashes('A'));
    expect(get(stateHashes).current).toEqual(hashes('B'));
    expect(mocks.fetchStateHashesDebounced).toHaveBeenCalledTimes(1);
  });
});
