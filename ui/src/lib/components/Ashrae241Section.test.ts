import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import type { Ashrae241Inputs, Ashrae241Result, Ashrae241SpaceTypes } from '$lib/api/contract';

const mocks = vi.hoisted(() => {
  // Plain writable without importing svelte/store before vi.mock hoisting
  function writable<T>(value: T) {
    const subs = new Set<(v: T) => void>();
    return {
      subscribe(fn: (v: T) => void) {
        subs.add(fn);
        fn(value);
        return () => subs.delete(fn);
      },
      set(v: T) {
        value = v;
        subs.forEach((fn) => fn(value));
      },
    };
  }
  return {
    room: writable<Record<string, unknown>>({}),
    lamps: writable<unknown[]>([]),
    settings: writable<Record<string, unknown>>({ units: 'feet' }),
    result: writable<unknown>(null),
    error: writable<string | null>(null),
    updateRoom: vi.fn(),
    getAshrae241SpaceTypes: vi.fn(),
  };
});

vi.mock('$lib/stores/project', () => ({
  room: { subscribe: mocks.room.subscribe },
  lamps: { subscribe: mocks.lamps.subscribe },
  project: { updateRoom: mocks.updateRoom },
}));
vi.mock('$lib/stores/settings', () => ({ userSettings: { subscribe: mocks.settings.subscribe } }));
vi.mock('$lib/stores/ashrae241', () => ({
  ashrae241Result: { subscribe: mocks.result.subscribe },
  ashrae241Error: { subscribe: mocks.error.subscribe },
}));
vi.mock('$lib/api/client', () => ({ getAshrae241SpaceTypes: mocks.getAshrae241SpaceTypes }));

import Ashrae241Section from './Ashrae241Section.svelte';
import Ashrae241Verdict from './Ashrae241Verdict.svelte';

const CLASSROOM = 'Classrooms (age 9 plus)';
const NO_MIN = 'No minimum row';

const spaceTypes: Ashrae241SpaceTypes = {
  categories: [{ name: 'Classroom', group: 'Educational', ecai_cfm: 40 }],
  space_types: [
    {
      group: 'Educational Facilities', name: CLASSROOM, category: 'Classroom', std170: false,
      vocalization: false, rp_cfm: 10, ra_cfm_ft2: 0.12, density_per_1000ft2: 35,
    },
    {
      group: 'Test', name: NO_MIN, category: 'Classroom', std170: false,
      vocalization: false, rp_cfm: null, ra_cfm_ft2: null, density_per_1000ft2: 20,
    },
  ],
};

function inputs(over: Partial<Ashrae241Inputs> = {}): Ashrae241Inputs {
  return {
    space_type: CLASSROOM,
    occupants: null,
    vocalization: null,
    sources: [{ kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 1 }],
    reference: { organism: 'Phage MS2', statistic: 'median' },
    ...over,
  };
}

function result(over: Partial<Ashrae241Result> = {}): Ashrae241Result {
  return {
    space_type: CLASSROOM, category: 'Classroom', ecai: 18.88, vocalization_factor: 1,
    occupants: 9.1, occupants_origin: 'default_62_1', v_ecai: 171.8,
    sources: [{ kind: 'outdoor_air', label: 'Outdoor air', v_acs: 57.6, origin: 'default_62_1' }],
    v_uv: null, v_uv_ranges: null, v_supplied: 57.6, margin: null, required_each_uv: 6.2,
    airflow_status: 'incomplete', incomplete_reason: 'not_calculated', uv_safety_status: 'not_calculated',
    assumptions: [],
    ...over,
  };
}

function setup(
  opts: { units?: string; room?: Record<string, unknown>; inputs?: Ashrae241Inputs | null; result?: Ashrae241Result | null; error?: string | null } = {},
) {
  mocks.settings.set({ units: opts.units ?? 'feet' });
  mocks.error.set(opts.error ?? null);
  mocks.room.set({ x: 13, y: 20, z: 9, ashrae241: opts.inputs === undefined ? inputs() : opts.inputs, ...opts.room });
  mocks.result.set(opts.result === undefined ? result() : opts.result);
  return render(Ashrae241Section, { props: { open: true, ontoggle: () => {}, stale: false } });
}

function lastWrite(): Ashrae241Inputs {
  const calls = mocks.updateRoom.mock.calls;
  return calls[calls.length - 1][0].ashrae241;
}

describe('Ashrae241Section', () => {
  beforeEach(() => {
    mocks.updateRoom.mockReset();
    mocks.getAshrae241SpaceTypes.mockResolvedValue(spaceTypes);
  });

  it('shows eACH-UV needed before calculating', async () => {
    setup();
    expect(screen.getByText('Not calculated')).toBeTruthy();
    expect(screen.getByText('eACH-UV needed')).toBeTruthy();
    expect(screen.getByTestId('each-uv-needed').textContent).toBe('6.2');
  });

  it('density chip follows occupants', async () => {
    setup({ inputs: inputs({ occupants: 18.2 }) });
    expect(await screen.findByText('70 / 1000 ft²')).toBeTruthy();
  });

  it('reset appears only when changed and restores default', async () => {
    setup({ inputs: inputs({ occupants: 12 }) });
    const reset = await screen.findByRole('button', { name: 'Reset occupants' });
    await fireEvent.click(reset);
    expect(lastWrite().occupants).toBeNull();

    mocks.room.set({ x: 13, y: 20, z: 9, ashrae241: inputs() });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reset occupants' })).toBeNull());
  });

  it('reset slot does not move other cells', async () => {
    const { container } = setup({ inputs: inputs({ occupants: 12 }) });
    await screen.findByRole('button', { name: 'Reset occupants' });
    const row = () => container.querySelector('[data-row="occupants"]')!;
    const cellsWith = Array.from(row().children).map((c) => c.className);
    expect(row().querySelector('.rs button')).toBeTruthy();

    mocks.room.set({ x: 13, y: 20, z: 9, ashrae241: inputs() });
    await waitFor(() => expect(row().querySelector('.rs button')).toBeNull());
    const cellsWithout = Array.from(row().children).map((c) => c.className);
    // Same cells, reset slot still present and empty
    expect(cellsWithout).toEqual(cellsWith);
    expect(row().querySelector('.rs')).toBeTruthy();
  });

  it('entering outdoor air switches to flow basis in L/s', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    const input = screen.getByLabelText('Outdoor air flow') as HTMLInputElement;
    await fireEvent.change(input, { target: { value: '200' } });
    const src = lastWrite().sources![0] as { kind: string; basis: string; value: number };
    expect(src.kind).toBe('outdoor_air');
    expect(src.basis).toBe('flow');
    expect(src.value).toBeCloseTo(94.39, 2);
  });

  it('organism menu updates the reference', async () => {
    setup({
      result: result({ v_uv_ranges: { 'Human coronavirus': [300, 500, 800], 'Phage MS2': [70, 300, 1400] } }),
    });
    await fireEvent.click(screen.getByRole('button', { name: /MS2 · median/ }));
    const item = screen.getByRole('menuitemradio', { name: 'HCoV · high' });
    expect(item.textContent).toContain('1,695'); // 800 L/s in cfm
    await fireEvent.click(item);
    expect(lastWrite().reference).toEqual({ organism: 'Human coronavirus', statistic: 'high' });
  });

  it('missing data chip', async () => {
    setup({ result: result({ assumptions: [{ code: 'no_kdata', params: { wavelength: 254 } }] }) });
    expect(screen.getByText('254 nm: no data')).toBeTruthy();
  });

  it('metric room shows L/s and / 100 m²', async () => {
    const { container } = setup({ units: 'meters', room: { x: 5, y: 5, z: 3 }, inputs: inputs({ occupants: 10 }) });
    expect(await screen.findByText('40 / 100 m²')).toBeTruthy();
    expect(await screen.findByText('241: Classroom · 18.9 L/s/p')).toBeTruthy();
    expect(container.textContent).toContain('L/s');
    expect(container.textContent).not.toContain('cfm');
  });

  it('first selection creates default inputs', async () => {
    setup({ inputs: null, result: null });
    const input = await screen.findByRole('combobox');
    await waitFor(() => expect(mocks.getAshrae241SpaceTypes).toHaveBeenCalled());
    await fireEvent.input(input, { target: { value: 'Classrooms' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(lastWrite()).toEqual({
      space_type: CLASSROOM, occupants: null, vocalization: null,
      sources: [{ kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 1 }],
      reference: { organism: 'Phage MS2', statistic: 'median' },
    });
  });
  it('filters in series combine their removal', async () => {
    setup({ inputs: inputs({ sources: [{ kind: 'filtration', ratings: [11, 12], recirc_flow: 100, zf: 1 }] }), result: result({ sources: [] }) });
    await fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(screen.getByText('PR 88%')).toBeTruthy();
    await fireEvent.change(screen.getByLabelText('Filter rating 2'), { target: { value: 'HEPA' } });
    expect((lastWrite().sources![0] as { ratings: unknown[] }).ratings).toEqual([11, 'HEPA']);
  });

  // 13 × 20 × 9 ft room
  const VOLUME_M3 = 13 * 20 * 9 * 0.0283168466;
  const LPS_PER_CFM = 0.47194745;

  async function tablesLoaded() {
    await screen.findByText('241: Classroom · 40 cfm/p');
  }

  function source(i = 0): Record<string, unknown> {
    return lastWrite().sources![i] as unknown as Record<string, unknown>;
  }

  it('clearing outdoor air on a row with a 62.1 minimum goes back to it', async () => {
    setup({ inputs: inputs({ sources: [{ kind: 'outdoor_air', basis: 'flow', value: 50, zf: 0.5 }] }) });
    await tablesLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air flow'), { target: { value: '' } });
    expect(source()).toEqual({ kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 0.5 });
  });

  it('clearing outdoor air on a row without a minimum writes 0', async () => {
    setup({ inputs: inputs({ space_type: NO_MIN, sources: [{ kind: 'outdoor_air', basis: 'flow', value: 50, zf: 1 }] }) });
    await screen.findByText('241: Classroom · 40 cfm/p');
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air flow'), { target: { value: '' } });
    expect(source()).toEqual({ kind: 'outdoor_air', basis: 'flow', value: 0, zf: 1 });
  });

  it('clearing recirculated, air cleaner and natural vent flows writes 0', async () => {
    setup({
      inputs: inputs({
        sources: [
          { kind: 'filtration', ratings: [13], recirc_flow: 100, zf: 1 },
          { kind: 'air_cleaner', v_acs_lps: 80, label: '' },
          { kind: 'natural_ventilation', flow: 60 },
        ],
      }),
      result: result({ sources: [] }),
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await fireEvent.change(screen.getByLabelText('Recirculated flow'), { target: { value: '' } });
    expect(source(0).recirc_flow).toBe(0);

    await fireEvent.click(screen.getByRole('button', { name: 'Air cleaner' }));
    await fireEvent.change(screen.getByLabelText('Air cleaner clean airflow'), { target: { value: '' } });
    expect(source(1).v_acs_lps).toBe(0);

    await fireEvent.click(screen.getByRole('button', { name: 'Natural vent' }));
    await fireEvent.change(screen.getByLabelText('Natural vent flow'), { target: { value: '' } });
    expect(source(2).flow).toBe(0);
  });

  it('62.1 minimum to ACH before a result exists uses Rp·P + Ra·A', async () => {
    setup({ result: null });
    await tablesLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air unit'), { target: { value: 'ach' } });
    // 9.1 default occupants × 10 cfm + 260 ft² × 0.12 cfm/ft²
    const lps = (10 * 9.1 + 0.12 * 260) * LPS_PER_CFM;
    const src = source();
    expect(src.basis).toBe('ach');
    expect(src.value as number).toBeCloseTo((lps * 3.6) / VOLUME_M3, 2);
    expect(src.value).toBeGreaterThan(0);
  });

  it('62.1 minimum to ACH with a result uses its flow', async () => {
    setup({ inputs: inputs({ sources: [{ kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 0.5 }] }) });
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air unit'), { target: { value: 'ach' } });
    // result v_acs 57.6 L/s at zf 0.5 → 115.2 L/s before the zone fraction
    expect(source().value as number).toBeCloseTo((115.2 * 3.6) / VOLUME_M3, 2);
  });

  it('62.1 minimum to ACH without a minimum to compute follows the room', async () => {
    // Space types never load: the minimum cannot be computed locally
    mocks.getAshrae241SpaceTypes.mockReturnValue(new Promise(() => {}));
    setup({ result: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air unit'), { target: { value: 'ach' } });
    expect(source()).toEqual({ kind: 'outdoor_air', basis: 'ach', value: null, zf: 1 });
  });

  it('ACH to flow converts before a result exists', async () => {
    setup({ inputs: inputs({ sources: [{ kind: 'outdoor_air', basis: 'ach', value: 2, zf: 1 }] }), result: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air unit'), { target: { value: 'flow' } });
    const src = source();
    expect(src.basis).toBe('flow');
    expect(src.value as number).toBeCloseTo((2 * VOLUME_M3) / 3.6, 3);
  });

  it('flow to ACH converts', async () => {
    setup({ inputs: inputs({ sources: [{ kind: 'outdoor_air', basis: 'flow', value: 100, zf: 1 }] }), result: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    await fireEvent.change(screen.getByLabelText('Outdoor air unit'), { target: { value: 'ach' } });
    expect(source().value as number).toBeCloseTo((100 * 3.6) / VOLUME_M3, 2);
  });

  it('outdoor air zone fraction', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Outdoor air' }));
    const zf = screen.getByLabelText('Outdoor air zone fraction') as HTMLInputElement;
    expect(zf.value).toBe('1');
    await fireEvent.change(zf, { target: { value: '0.6' } });
    expect(source()).toEqual({ kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 0.6 });
    mocks.updateRoom.mockClear();
    await fireEvent.change(zf, { target: { value: '0' } });
    await fireEvent.change(zf, { target: { value: '1.5' } });
    expect(mocks.updateRoom).not.toHaveBeenCalled();
  });

  it('error shows alongside the last result, which goes stale', async () => {
    const { container } = setup({ error: 'Occupants are required' });
    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.getByText('Not calculated')).toBeTruthy();
    expect(screen.getByTestId('a241-verdict').querySelector('.stale-overlay')).toBeTruthy();

    mocks.error.set(null);
    await waitFor(() => expect(screen.queryByText('Error')).toBeNull());
    expect(container.querySelector('[data-testid="a241-verdict"] .stale-overlay')).toBeNull();
  });

  it('✕ removes the 241 inputs', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove ASHRAE 241 inputs' }));
    expect(mocks.updateRoom).toHaveBeenLastCalledWith({ ashrae241: null });

    mocks.room.set({ x: 13, y: 20, z: 9, ashrae241: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove ASHRAE 241 inputs' })).toBeNull());
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');
    expect(screen.queryByLabelText('Occupants')).toBeNull();
  });

  it('compact verdict is one line with status, margin and UV safety', () => {
    const { container } = render(Ashrae241Verdict, {
      props: {
        units: 'feet',
        compact: true,
        result: result({ airflow_status: 'non_compliant', incomplete_reason: null, margin: -100, uv_safety_status: 'pass', v_uv: 50 }),
      },
    });
    expect(container.textContent?.replace(/\s+/g, ' ').trim()).toBe('ASHRAE 241 Does not meet · −212 cfm · UV Pass');
  });
});
