import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';
import SummaryPanel from './SummaryPanel.svelte';
import { defaultRoom, type CalcZone, type LampInstance, type SceneObject } from '$lib/types/project';
import type { PlanScene, PlanActions } from '$lib/plan/planActions';
import { get } from 'svelte/store';
import { userSettings } from '$lib/stores/settings';
import { project } from '$lib/stores/project';
import { plotRequest } from '$lib/stores/plotRequest';

afterEach(cleanup);

const rect: [number, number][] = [[0, 0], [24, 0], [24, 20], [0, 20]];
const lamp = { id: 'lamp-1', name: 'Beacon', lamp_type: 'krcl_222', preset_id: 'beacon', has_ies_file: true, x: 2, y: 2, z: 8, aimx: 2, aimy: 2, aimz: 0, scaling_factor: 1, enabled: true } as LampInstance;
const desk = { id: 'object-1', name: 'Desk', shape: 'box', enabled: true } as unknown as SceneObject;
const zone = { id: 'zone-1', name: 'Floor', type: 'plane', ref_surface: 'xy', enabled: true } as unknown as CalcZone;
const std = { id: 'WholeRoomFluence', name: 'Whole room fluence', type: 'volume', isStandard: true, enabled: true } as unknown as CalcZone;

function setup(over: Partial<PlanScene> = {}, room: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const actions = { updateLamp: vi.fn(), updateZone: vi.fn(), updateObstacle: vi.fn(), setHidden: vi.fn(), updateRoom: vi.fn() } as unknown as PlanActions;
  const onEdit = vi.fn();
  const onHover = vi.fn();
  const scene = {
    vertices: rect, units: 'feet', precision: 1, lamps: [lamp], objects: [desk], zones: [zone, std],
    floorplan: null, image: null, roomZ: 9, fixtures: [{ key: 'preset:beacon', label: 'Beacon fixture', group: 'Presets' }],
    room: { ...defaultRoom({ x: 24, y: 20, z: 9 }), ...room },
    hidden: { lamps: new Set<string>(), zones: new Set<string>(), objects: new Set<string>() },
    ...over,
  } as PlanScene;
  const onSelectZone = vi.fn();
  render(SummaryPanel, { props: { scene, actions, onEdit, onHover, onSelectZone, ...extra } });
  return { actions, onEdit, onHover, onSelectZone };
}

const kv = (label: string) => screen.getByText(label).parentElement?.textContent ?? '';

describe('SummaryPanel', () => {
  it('shows Dimensions, Floor area, Volume and Reflections for a box room', () => {
    setup({}, { shape: 'rectangle', enable_reflectance: true, reflectances: { floor: 0.05, ceiling: 0.08, north: 0.08 } });
    // The panel bar says Summary; the panel itself has no heading
    expect(screen.queryByRole('heading', { name: 'Summary' })).toBeNull();
    expect(kv('Dimensions')).toContain('24 × 20 × 9 ft');
    expect(kv('Floor area')).toContain('480.0 ft²');
    expect(kv('Volume')).toContain('4,320.0 ft³');
    expect(kv('Reflections')).toContain('On · R 0.05–0.08');
  });

  it('shows a single reflectance value, or Off', () => {
    setup({}, { enable_reflectance: true, reflectances: { floor: 0.1, ceiling: 0.1 } });
    expect(kv('Reflections')).toContain('On · R 0.1');
    expect(kv('Reflections')).not.toContain('–');
    cleanup();
    setup({}, { enable_reflectance: false });
    expect(kv('Reflections')).toContain('Off');
  });

  it('describes a polygon room by its corner count', () => {
    const five: [number, number][] = [[0, 0], [10, 0], [10, 6], [5, 9], [0, 6]];
    setup({ vertices: five }, { shape: 'polygon' });
    expect(kv('Dimensions')).toContain('5-vertex outline · 9 ft high');
  });

  it('section buttons open the matching editor step', async () => {
    const { onEdit } = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Structures' }));
    expect(onEdit).toHaveBeenLastCalledWith('room', 'structures');
    await fireEvent.click(screen.getByRole('button', { name: 'Calc zones' }));
    expect(onEdit).toHaveBeenLastCalledWith('zones', undefined);
    await fireEvent.click(screen.getByRole('button', { name: 'Lamps' }));
    expect(onEdit).toHaveBeenLastCalledWith('lamps', undefined);
    await fireEvent.click(screen.getByRole('button', { name: 'Room' }));
    expect(onEdit).toHaveBeenLastCalledWith('room', 'floorplan');
    expect(document.querySelectorAll('button.summary-section').length).toBe(4);
  });

  it('row toggles work from the summary, and clicking a row does nothing', async () => {
    const { actions, onEdit } = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Hide Beacon' }));
    expect(actions.setHidden).toHaveBeenCalledWith('lamps', 'lamp-1', true);
    await fireEvent.click(screen.getByRole('button', { name: 'Exclude Beacon from calculations' }));
    expect(actions.updateLamp).toHaveBeenCalledWith('lamp-1', { enabled: false });
    await fireEvent.click(screen.getByText('Beacon'));
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Rename Beacon')).toBeNull();
  });

  it('rows have a details button after the eye and calculation toggles: a lamp opens its details, a zone its plot once it has results', async () => {
    project.setResults(undefined as never);
    const onLampDetails = vi.fn();
    const noFixture = { ...lamp, id: 'lamp-2', name: 'Bare', preset_id: undefined } as unknown as LampInstance;
    const { onSelectZone } = setup({ lamps: [lamp, noFixture] }, {}, { onLampDetails });
    await fireEvent.click(screen.getByRole('button', { name: 'Beacon: Details' }));
    expect(onLampDetails).toHaveBeenCalledWith('lamp-1');
    // A lamp with no fixture has nothing to show yet
    expect((screen.getByRole('button', { name: 'Bare: Details' }) as HTMLButtonElement).disabled).toBe(true);
    const plot = screen.getByRole('button', { name: 'Floor: Show plot' }) as HTMLButtonElement;
    expect(plot.disabled).toBe(true);
    project.setResults({
      calculatedAt: new Date().toISOString(),
      zones: { 'zone-1': { zone_id: 'zone-1', zone_name: 'Floor', zone_type: 'plane', statistics: { min: 1, max: 2, mean: 1.5, std: 0.1 }, value_units: 'µW/cm²', values: [[1, 2], [1, 2]] } },
    } as never);
    await vi.waitFor(() => expect(plot.disabled).toBe(false));
    plotRequest.set(null);
    await fireEvent.click(plot);
    expect(get(plotRequest)).toBe('zone-1');
    // The button does its own thing: the row is not opened for editing
    expect(onSelectZone).not.toHaveBeenCalled();
    plotRequest.set(null);
    project.setResults(undefined as never);
  });

  it('the item picked in a view has its row lit; a standard zone opens its list for it', async () => {
    setup({}, {}, { selection: { type: 'lamp', id: 'lamp-1' } });
    const row = (id: string) => document.querySelector(`.summary-panel .editor-row[data-id="${id}"]`);
    expect(row('lamp-1')!.classList.contains('selected')).toBe(true);
    expect(row('zone-1')!.classList.contains('selected')).toBe(false);
    cleanup();
    setup({}, {}, { selection: { type: 'zone', id: 'WholeRoomFluence' } });
    await vi.waitFor(() => expect(row('WholeRoomFluence')).not.toBeNull());
    expect(row('WholeRoomFluence')!.classList.contains('selected')).toBe(true);
  });

  it('standard zones fold away under "Standard zones enabled"', async () => {
    setup({ zones: [std] }, { useStandardZones: true });
    const disc = screen.getByRole('button', { name: 'Standard zones enabled' });
    expect(disc.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Whole room fluence')).toBeNull();
    expect(screen.queryByText('None', { selector: '.ep-chip' })).toBeNull();
    await fireEvent.click(disc);
    expect(disc.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Whole room fluence')).toBeTruthy();
  });

  it('user zones stay listed beside the fold-out', () => {
    setup({}, { useStandardZones: true });
    expect(screen.getByText('Floor')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Standard zones enabled' })).toBeTruthy();
  });

  it('clicking a standard zone row selects it for editing', async () => {
    const { onSelectZone } = setup({}, { useStandardZones: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Standard zones enabled' }));
    await fireEvent.click(screen.getByText('Whole room fluence'));
    expect(onSelectZone).toHaveBeenCalledWith('WholeRoomFluence');
  });

  it('clicking a user zone, lamp or structure row selects it for editing', async () => {
    const onSelectLamp = vi.fn();
    const onSelectObject = vi.fn();
    const { onSelectZone } = setup({}, {}, { onSelectLamp, onSelectObject });
    await fireEvent.click(screen.getByText('Floor'));
    expect(onSelectZone).toHaveBeenCalledWith('zone-1');
    await fireEvent.click(screen.getByText('Beacon'));
    expect(onSelectLamp).toHaveBeenCalledWith('lamp-1');
    await fireEvent.click(screen.getByText('Desk'));
    expect(onSelectObject).toHaveBeenCalledWith('object-1');
  });

  it('without standard zones or user zones the section says None', () => {
    setup({ zones: [std] }, { useStandardZones: false });
    expect(screen.queryByRole('button', { name: 'Standard zones enabled' })).toBeNull();
    expect(screen.queryByText('Whole room fluence')).toBeNull();
    expect(screen.getAllByText('None').length).toBe(1);
  });

  it('reports hovering an item row and leaving it', async () => {
    const { onHover } = setup();
    const r = document.querySelector('.editor-row[data-id="lamp-1"]') as HTMLElement;
    await fireEvent.mouseEnter(r);
    expect(onHover).toHaveBeenLastCalledWith('lamps', 'lamp-1', true);
    await fireEvent.mouseLeave(r);
    expect(onHover).toHaveBeenLastCalledWith('lamps', 'lamp-1', false);
  });

  describe('Reflections switch', () => {
    const toggle = () => screen.getByRole('switch', { name: 'Reflections' }) as HTMLInputElement;
    afterEach(() => userSettings.update((s) => ({ ...s, warnEnableReflections: true })));

    it('turning on asks first; Enable applies it once', async () => {
      userSettings.update((s) => ({ ...s, warnEnableReflections: true }));
      const { actions } = setup({}, { enable_reflectance: false });
      expect(toggle().checked).toBe(false);
      expect(toggle().title).toBe('Turn reflections on');
      await fireEvent.click(toggle());
      expect(screen.getByText('Enable reflections?')).toBeTruthy();
      expect(screen.getByText('Reflections make calculations significantly slower and usually change the results by about 5–10%.')).toBeTruthy();
      expect(actions.updateRoom).not.toHaveBeenCalled();
      expect(toggle().checked).toBe(false);
      await fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
      expect(actions.updateRoom).toHaveBeenCalledTimes(1);
      expect(actions.updateRoom).toHaveBeenCalledWith({ enable_reflectance: true });
      expect(screen.queryByText('Enable reflections?')).toBeNull();
      expect(get(userSettings).warnEnableReflections).toBe(true);
    });

    it('Cancel keeps reflections off', async () => {
      userSettings.update((s) => ({ ...s, warnEnableReflections: true }));
      const { actions } = setup({}, { enable_reflectance: false });
      await fireEvent.click(toggle());
      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByText('Enable reflections?')).toBeNull();
      expect(actions.updateRoom).not.toHaveBeenCalled();
      expect(toggle().checked).toBe(false);
    });

    it('"Don\'t show this again" is saved on Enable; with it off, on applies at once', async () => {
      userSettings.update((s) => ({ ...s, warnEnableReflections: true }));
      setup({}, { enable_reflectance: false });
      await fireEvent.click(toggle());
      await fireEvent.click(screen.getByLabelText("Don't show this again"));
      await fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
      expect(get(userSettings).warnEnableReflections).toBe(false);
      cleanup();
      const { actions } = setup({}, { enable_reflectance: false });
      await fireEvent.click(toggle());
      expect(screen.queryByText('Enable reflections?')).toBeNull();
      expect(actions.updateRoom).toHaveBeenCalledWith({ enable_reflectance: true });
    });

    it('turning off needs no dialog', async () => {
      userSettings.update((s) => ({ ...s, warnEnableReflections: true }));
      const { actions } = setup({}, { enable_reflectance: true });
      expect(toggle().checked).toBe(true);
      expect(toggle().title).toBe('Turn reflections off');
      await fireEvent.click(toggle());
      expect(screen.queryByText('Enable reflections?')).toBeNull();
      expect(actions.updateRoom).toHaveBeenCalledTimes(1);
      expect(actions.updateRoom).toHaveBeenCalledWith({ enable_reflectance: false });
    });
  });
});
