import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import LampEditor from './LampEditor.svelte';
import type { LampInstance } from '$lib/types/project';
import type { FixtureOption } from '$lib/utils/lampFixture';
import { defaultRoom } from '$lib/types/project';

// Mock the API client - use importOriginal to include all exports
vi.mock('$lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/api/client')>();
  return {
    ...actual,
    getLampOptions: vi.fn(),
    placeSessionLamp: vi.fn(),
    getLampInfo: vi.fn(),
    getSessionLampInfo: vi.fn(),
    getLampIesDownloadUrl: vi.fn(() => ''),
    getLampSpectrumDownloadUrl: vi.fn(() => ''),
    getSessionLampAdvancedSettings: vi.fn(),
    getSessionLampGridPointsPlot: vi.fn(),
    getSessionLampIntensityMapPlot: vi.fn(),
    updateSessionLampAdvanced: vi.fn(),
    uploadSessionLampIntensityMap: vi.fn(),
    deleteSessionLampIntensityMap: vi.fn(),
  };
});

// Mock the lamp library store — LampEditor reads the `customLamps` derived store
// and (transitively via project.ts) the `lampLibrary` object.
vi.mock('$lib/stores/lampLibrary', async () => {
  const { writable } = await import('svelte/store');
  return {
    customLamps: writable<unknown[]>([]),
    lampLibrary: {
      get: vi.fn(),
      toIesFile: vi.fn(),
      toSpectrumFile: vi.fn(),
      toIntensityMapFile: vi.fn(),
      init: vi.fn(),
      isInitialized: vi.fn(() => false),
    },
  };
});

import { getLampOptions, placeSessionLamp } from '$lib/api/client';
import { customLamps } from '$lib/stores/lampLibrary';
import { project } from '$lib/stores/project';
import { get, type Writable } from 'svelte/store';
import { pickMode } from '$lib/stores/pickMode';

const customLampsW = customLamps as unknown as Writable<unknown[]>;

const mockLamp: LampInstance = {
  id: 'lamp-1',
  lamp_type: 'krcl_222',
  preset_id: 'beacon',
  name: 'Beacon',
  x: 2, y: 3, z: 2.5,
  aimx: 2, aimy: 3, aimz: 0,
  scaling_factor: 1.0,
  enabled: true,
  has_ies_file: true,
};

/** Wait for the editor to load, then open one of its fold-outs. */
async function openFold(name: 'Geometry' | 'Display') {
  const btn = await screen.findByRole('button', { name });
  if (btn.getAttribute('aria-expanded') !== 'true') await fireEvent.click(btn);
}

const fixtures: FixtureOption[] = [
  { key: 'preset:beacon', label: 'Beacon', group: 'Presets (222 nm)' },
  { key: 'preset:ushio_b1', label: 'USHIO B1', group: 'Presets (222 nm)', lampType: 'krcl_222' },
  { key: 'preset:airia_aa_c_100', label: 'AiriA Cirrus AA-C-100', group: 'Presets (254 nm)', lampType: 'lp_254' },
  { key: 'custom:c2', label: 'My 254 Lamp', group: 'Custom lamps' },
];

function renderEditor(lamp: LampInstance = mockLamp) {
  return render(LampEditor, {
    props: { lamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn(), fixtures },
  });
}

describe('LampEditor', () => {
  beforeEach(() => {
    customLampsW.set([]);
    vi.mocked(getLampOptions).mockResolvedValue({
      lamp_types: [
        { id: 'krcl_222', name: 'Krypton chloride (222 nm)', wavelength: 222, requires_custom_ies: false, has_presets: true },
        { id: 'lp_254', name: 'Low-pressure mercury (254 nm)', wavelength: 254, requires_custom_ies: false, has_presets: true },
      ],
      presets: [
        { id: 'beacon', name: 'Beacon', lamp_type: 'krcl_222', wavelength: 222, has_ies: true, has_spectrum: true, legacy: false },
        { id: 'ushio_b1', name: 'USHIO B1', lamp_type: 'krcl_222', wavelength: 222, has_ies: true, has_spectrum: false, legacy: false },
      ],
    });
  });

  it('renders lamp editor container', () => {
    const { container } = renderEditor();
    expect(container.querySelector('.lamp-editor')).toBeTruthy();
  });

  it('has no Delete / Copy / Close footer (the plan ribbon, the keys and the row header do this)', async () => {
    renderEditor();
    expect(screen.getByLabelText('Fixture')).toBeTruthy();
    for (const name of ['Delete', 'Copy', 'Close']) expect(screen.queryByRole('button', { name, exact: true } as any)).toBeNull();
  });

  it('one fixture dropdown, grouped, replaces Lamp Type and Select Lamp; Details sits beside it', () => {
    const { container } = renderEditor();
    expect(screen.queryByText('Lamp Type')).toBeNull();
    expect(screen.queryByText('Select Lamp')).toBeNull();
    expect(container.querySelector('#lamp-type')).toBeNull();
    const select = screen.getByLabelText('Fixture') as HTMLSelectElement;
    expect(select.value).toBe('preset:beacon');
    expect(Array.from(select.querySelectorAll('optgroup')).map((g) => g.label)).toEqual(['Presets (222 nm)', 'Presets (254 nm)', 'Custom lamps']);
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Choose a fixture…', 'Beacon', 'USHIO B1', 'AiriA Cirrus AA-C-100', 'My 254 Lamp', 'Add custom lamp…']);
    expect(select.parentElement?.querySelector('button')?.textContent?.trim()).toBe('Details...');
  });

  it('a lamp with no fixture prompts "Choose a fixture…"; no placements, Details... disabled, and the rest waits', async () => {
    const { container } = renderEditor({ ...mockLamp, preset_id: undefined, has_ies_file: false });
    const select = screen.getByLabelText('Fixture') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.selectedOptions[0].textContent).toBe('Choose a fixture…');
    expect(container.querySelectorAll('button.placement')).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Placement' })).toBeNull();
    const details = screen.getByText('Details...').closest('button')!;
    expect(details.getAttribute('aria-disabled')).toBe('true');
    expect(details.title).toBe('Choose a fixture first');
    await fireEvent.click(details);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.queryByLabelText('Dimmer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Geometry' })).toBeNull();
  });

  it('choosing a 254 nm preset makes the lamp low-pressure mercury', async () => {
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    try {
      renderEditor({ ...mockLamp, preset_id: undefined, has_ies_file: false });
      await fireEvent.change(screen.getByLabelText('Fixture'), { target: { value: 'preset:airia_aa_c_100' } });
      const [, partial] = updateSpy.mock.calls[0];
      expect(partial).toEqual({ lamp_type: 'lp_254', preset_id: 'airia_aa_c_100', custom_lamp_id: undefined });
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('choosing a preset sets it on the lamp and keeps its position and aim', async () => {
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    try {
      renderEditor({ ...mockLamp, preset_id: undefined, has_ies_file: false });
      await fireEvent.change(screen.getByLabelText('Fixture'), { target: { value: 'preset:ushio_b1' } });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      const [id, partial] = updateSpy.mock.calls[0];
      expect(id).toBe('lamp-1');
      expect(partial).toEqual({ lamp_type: 'krcl_222', preset_id: 'ushio_b1', custom_lamp_id: undefined });
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('choosing a custom lamp applies its definition as one undo step', async () => {
    const applySpy = vi.spyOn(project, 'applyCustomLamp').mockResolvedValue(undefined);
    const batchSpy = vi.spyOn(project.history, 'batch');
    try {
      renderEditor();
      await fireEvent.change(screen.getByLabelText('Fixture'), { target: { value: 'custom:c2' } });
      await waitFor(() => expect(applySpy).toHaveBeenCalledWith('lamp-1', 'c2'));
      expect(batchSpy).toHaveBeenCalledWith('Choose fixture', expect.any(Function));
    } finally {
      applySpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it('Add custom lamp… opens the manager without touching the lamp and leaves the dropdown on its fixture', async () => {
    const onOpenLampManager = vi.fn();
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    const applySpy = vi.spyOn(project, 'applyCustomLamp').mockResolvedValue(undefined);
    try {
      render(LampEditor, { props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager, fixtures } });
      const select = screen.getByLabelText('Fixture') as HTMLSelectElement;
      await fireEvent.change(select, { target: { value: '__add_custom__' } });
      await tick();
      expect(onOpenLampManager).toHaveBeenCalledWith('krcl_222', 'lamp-1');
      expect(updateSpy).not.toHaveBeenCalled();
      expect(applySpy).not.toHaveBeenCalled();
      expect(select.value).toBe('preset:beacon');
    } finally {
      updateSpy.mockRestore();
      applySpy.mockRestore();
    }
  });

  it('follows the lamp: a custom lamp applied elsewhere shows as chosen', async () => {
    const { rerender } = renderEditor();
    const select = screen.getByLabelText('Fixture') as HTMLSelectElement;
    expect(select.value).toBe('preset:beacon');
    await rerender({ lamp: { ...mockLamp, custom_lamp_id: 'c2', preset_id: 'custom' }, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn(), fixtures });
    await tick();
    expect(select.value).toBe('custom:c2');
  });

  it('a lamp from an uploaded file (no library definition) shows as that', () => {
    renderEditor({ ...mockLamp, preset_id: 'custom', has_ies_file: true });
    const select = screen.getByLabelText('Fixture') as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe('Custom lamp (uploaded file)');
  });

  describe('Other lamp wavelength row', () => {
    const otherLamp: LampInstance = {
      ...mockLamp,
      id: 'lamp-other',
      lamp_type: 'other',
      preset_id: 'custom',
      wavelength: 265,
      custom_lamp_id: 'def-1',
    };

    it('shows the wavelength and writes an edit straight to the store', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        const { container } = render(LampEditor, {
          props: { lamp: otherLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
        });
        await waitFor(() => expect(container.querySelector('#lamp-wavelength')).toBeTruthy());
        const input = container.querySelector('#lamp-wavelength') as HTMLInputElement;
        expect(input.value).toBe('265');
        expect(input.disabled).toBe(false);

        await fireEvent.change(input, { target: { value: '270' } });
        expect(updateSpy).toHaveBeenCalledWith('lamp-other', { wavelength: 270 });

        // Garbage and unchanged values do not round-trip to the backend
        updateSpy.mockClear();
        await fireEvent.change(input, { target: { value: '' } });
        await fireEvent.change(input, { target: { value: '-5' } });
        await fireEvent.change(input, { target: { value: '265' } });
        expect(updateSpy).not.toHaveBeenCalled();
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('locks the input when the spectrum peak defines the wavelength', async () => {
      const { container } = render(LampEditor, {
        props: {
          lamp: { ...otherLamp, has_spectrum_file: true, wavelength_from_spectrum: true, spectrum_filename: 'peak.csv' },
          room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn(),
        },
      });
      await waitFor(() => expect(container.querySelector('#lamp-wavelength')).toBeTruthy());
      expect((container.querySelector('#lamp-wavelength') as HTMLInputElement).disabled).toBe(true);
      expect(container.textContent).toContain('from spectrum peak');
      expect(container.textContent).toContain('peak.csv');
    });

    it('Spectrum... opens the manager on the lamp\'s own definition', async () => {
      const onOpenLampManager = vi.fn();
      render(LampEditor, {
        props: { lamp: otherLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager },
      });
      const btn = await screen.findByRole('button', { name: 'Spectrum...' });
      await fireEvent.click(btn);
      expect(onOpenLampManager).toHaveBeenCalledWith('other', 'lamp-other', 'def-1');
    });

    it('is absent for 222 nm lamps', async () => {
      const { container } = render(LampEditor, {
        props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
      });
      expect(container.querySelector('.fixture-select')).toBeTruthy();
      expect(container.querySelector('#lamp-wavelength')).toBeNull();
    });
  });

  it('with a fixture, the placements show, enabled, and Details... is enabled', async () => {
    const { container, rerender } = renderEditor({ ...mockLamp, preset_id: undefined, has_ies_file: false });
    expect(container.querySelectorAll('button.placement')).toHaveLength(0);
    await rerender({ lamp: { ...mockLamp } });
    const placements = Array.from(container.querySelectorAll('button.placement')) as HTMLButtonElement[];
    expect(placements).toHaveLength(4);
    for (const b of placements) expect(b.disabled).toBe(false);
    const details = screen.getByText('Details...').closest('button')!;
    expect(details.getAttribute('aria-disabled')).toBe('false');
    expect(details.hasAttribute('title')).toBe(false);
  });

  it('renders placement buttons', async () => {
    const { container } = render(LampEditor, {
      props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
    });

    await waitFor(() => {
      const buttons = container.querySelectorAll('button');
      const buttonTexts = Array.from(buttons).map(b => b.textContent?.trim());
      expect(buttonTexts).toContain('Downlight');
      expect(buttonTexts).toContain('Corner');
      expect(buttonTexts).toContain('Edge');
    });
  });

  it('renders Details button', async () => {
    render(LampEditor, {
      props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
    });

    await waitFor(() => {
      expect(screen.getByText('Details...')).toBeTruthy();
    });
  });

  it('renders position inputs after loading', async () => {
    render(LampEditor, {
      props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
    });

    await openFold('Geometry');
    expect(screen.getByText('Position (m)')).toBeTruthy();
  });

  it('moving the lamp carries its aim point along (tilt and orientation kept), in one store write', async () => {
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    try {
      const lamp: LampInstance = { ...mockLamp, aimx: 4, aimy: 3, aimz: 0 };
      const { container } = render(LampEditor, {
        props: { lamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
      });
      await openFold('Geometry');
      const x = container.querySelectorAll('.vector-row')[0].querySelector('input') as HTMLInputElement;
      await fireEvent.change(x, { target: { value: '3' } });
      await fireEvent.blur(x);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith('lamp-1', { x: 3, y: 3, z: 2.5, aimx: 4 + 3 - mockLamp.x, aimy: 3, aimz: 0 });
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('Stick to ceiling and Stick to wall put the lamp on the surface; unchecking clears the flag', async () => {
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    try {
      const room = defaultRoom();
      const lamp: LampInstance = { ...mockLamp, x: 2, y: 0.25, z: 1, aimx: 2, aimy: 0.25, aimz: 0 };
      const { rerender } = render(LampEditor, { props: { lamp, room, onClose: vi.fn(), onOpenLampManager: vi.fn() } });
      const ceiling = await screen.findByRole('checkbox', { name: 'Stick to ceiling' });
      const wall = screen.getByRole('checkbox', { name: 'Stick to wall' });
      expect((ceiling as HTMLInputElement).checked).toBe(false);

      await fireEvent.click(ceiling);
      expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { stick_ceiling: true, ceiling_offset: 0.1, z: room.z - 0.1, aimz: 0 });
      await fireEvent.click(wall);
      expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { stick_wall: true, wall_index: 0, wall_t: 2, wall_offset: 0.25 });

      await rerender({ lamp: { ...lamp, stick_ceiling: true, stick_wall: true }, room, onClose: vi.fn(), onOpenLampManager: vi.fn() });
      expect((ceiling as HTMLInputElement).checked).toBe(true);
      await fireEvent.click(ceiling);
      expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { stick_ceiling: false });
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('shows a change made elsewhere at once and never writes it back', async () => {
    const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
    try {
      const { container, rerender } = render(LampEditor, {
        props: { lamp: mockLamp, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() },
      });
      await openFold('Geometry');
      await rerender({ lamp: { ...mockLamp, x: 1.5, aimx: 1.5 }, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() });
      await tick();
      const x = container.querySelectorAll('.vector-row')[0].querySelector('input') as HTMLInputElement;
      expect(parseFloat(x.value)).toBe(1.5);
      await new Promise((r) => setTimeout(r, 150));
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
    }
  });

  describe('redesigned panel', () => {
    it('dimmer writes scaling_factor', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        const { container } = renderEditor({ ...mockLamp, scaling_factor: 0.8 });
        await screen.findByText('Dimmer');
        const range = container.querySelector('.dimmer input[type="range"]') as HTMLInputElement;
        const box = container.querySelector('.dimmer input[type="number"]') as HTMLInputElement;
        expect(range.min).toBe('1');
        expect(box.min).toBe('1');
        expect(range.max).toBe('200');
        expect(box.max).toBe('1000');
        expect(range.value).toBe('80');
        expect(box.value).toBe('80');

        await fireEvent.change(range, { target: { value: '50' } });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith('lamp-1', { scaling_factor: 0.5 });

        // The number box goes past 100%, up to 1000%
        updateSpy.mockClear();
        await fireEvent.change(box, { target: { value: '150' } });
        expect(updateSpy).toHaveBeenCalledWith('lamp-1', { scaling_factor: 1.5 });
        await fireEvent.change(box, { target: { value: '1500' } });
        expect(updateSpy).toHaveBeenCalledWith('lamp-1', { scaling_factor: 10 });
        // Never to nothing: 0 and below stop at 1% (a lamp scaled to 0 is refused by the backend)
        for (const low of ['0', '-5']) {
          updateSpy.mockClear();
          await fireEvent.change(box, { target: { value: low } });
          expect(updateSpy).toHaveBeenCalledWith('lamp-1', { scaling_factor: 0.01 });
          expect(box.value).toBe('1');
        }
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('a dimmer above 200% leaves the slider at its max', async () => {
      const { container } = renderEditor({ ...mockLamp, scaling_factor: 3 });
      await screen.findByText('Dimmer');
      const range = container.querySelector('.dimmer input[type="range"]') as HTMLInputElement;
      const box = container.querySelector('.dimmer input[type="number"]') as HTMLInputElement;
      expect(box.value).toBe('300');
      expect(range.value).toBe('200');
    });

    it('the pick buttons ask for a pick for this lamp, and press again to cancel', async () => {
      const { container } = renderEditor();
      await openFold('Geometry');
      const pos = container.querySelector('button.pick-position') as HTMLButtonElement;
      const aim = container.querySelector('button.pick-aim') as HTMLButtonElement;
      await fireEvent.click(pos);
      expect(get(pickMode)).toMatchObject({ type: 'lamp_position', lampId: 'lamp-1' });
      await fireEvent.click(aim);
      expect(get(pickMode)).toMatchObject({ type: 'lamp_aim', lampId: 'lamp-1' });
      await fireEvent.click(aim);
      expect(get(pickMode)).toBeNull();
      // Each sits in its own cell at the end of its row, under a label-high gap, so it is level with the inputs
      const cell = pos.parentElement!;
      expect(cell.classList.contains('pick-cell')).toBe(true);
      expect(cell.parentElement?.classList.contains('vector-row')).toBe(true);
      expect(cell.firstElementChild?.classList.contains('pick-gap')).toBe(true);
    });

    it('Rotate 90° sits with the stick boxes and turns the lamp about its axis; four presses come back', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        const props = { lamp: { ...mockLamp, angle: 30 }, room: defaultRoom(), onClose: vi.fn(), onOpenLampManager: vi.fn() };
        const { container, rerender } = render(LampEditor, { props });
        const btn = await screen.findByTitle('Rotate 90° about its axis');
        expect(btn.closest('.sticks')).toBe(container.querySelector('.sticks'));
        expect(btn.textContent?.trim()).toBe('Rotate');
        let angle = 30;
        for (let i = 0; i < 4; i++) {
          await fireEvent.click(btn);
          const next = updateSpy.mock.calls.at(-1)![1].angle as number;
          await rerender({ ...props, lamp: { ...mockLamp, angle: next } });
          angle = next;
        }
        expect(updateSpy).toHaveBeenCalledTimes(4);
        expect(updateSpy.mock.calls.map((c) => c[1])).toEqual([{ angle: 120 }, { angle: 210 }, { angle: 300 }, { angle: 30 }]);
        expect(angle).toBe(30);
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('Display has 2D and 3D sections with their own web toggle and web size', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        const { container } = renderEditor({ ...mockLamp, web_size_3d: 1.5 });
        await openFold('Display');
        const heads = Array.from(container.querySelectorAll('.display-head')).map((h) => h.textContent?.trim());
        expect(heads).toEqual(['2D', '3D']);
        const sections = container.querySelectorAll('.display-section');
        const [d2, d3] = Array.from(sections) as HTMLElement[];
        // 2D: label, web toggle and size; 3D: label, web toggle and size
        expect(d2.textContent).toContain('Show label');
        const label2 = screen.getByLabelText('Show label in 2D') as HTMLInputElement;
        expect(label2.checked).toBe(true);
        await fireEvent.click(label2);
        expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { show_label_2d: false });
        expect(d3.textContent).toContain('Show label');
        // Distinct accessible names, the same visible text
        expect(screen.getByLabelText('Show photometric web in 2D')).toBeTruthy();
        expect(screen.getByLabelText('Show photometric web in 3D')).toBeTruthy();
        const web2 = screen.getByLabelText('Show photometric web in 2D') as HTMLInputElement;
        expect(web2.checked).toBe(true);
        await fireEvent.click(web2);
        expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { show_photometric_web_2d: false });
        const web3 = screen.getByLabelText('Show photometric web in 3D') as HTMLInputElement;
        await fireEvent.click(web3);
        expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { show_photometric_web: false });

        const s2 = d2.querySelector('input[type="range"]') as HTMLInputElement;
        const s3 = d3.querySelector('input[type="range"]') as HTMLInputElement;
        for (const s of [s2, s3]) {
          expect(s.min).toBe('0.25');
          expect(s.max).toBe('3');
          expect(s.step).toBe('0.05');
        }
        expect(s2.value).toBe('1');
        expect(d2.textContent).toContain('1.0×');
        expect(d3.textContent).toContain('1.5×');
        // A drag previews, the release commits once
        await fireEvent.input(s2, { target: { value: '2.25' } });
        expect(d2.textContent).toContain('2.25×');
        await fireEvent.change(s2, { target: { value: '2.25' } });
        expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { web_size_2d: 2.25 });
        await fireEvent.change(s3, { target: { value: '0.5' } });
        expect(updateSpy).toHaveBeenLastCalledWith('lamp-1', { web_size_3d: 0.5 });
      } finally {
        updateSpy.mockRestore();
      }
    });

    for (const mode of ['downlight', 'corner', 'edge', 'horizontal'] as const) {
      it(`placement pictograms re-place the lamp (${mode})`, async () => {
        const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
        vi.mocked(placeSessionLamp).mockResolvedValue({ x: 1, y: 1, z: 2.5, aimx: 3, aimy: 3, aimz: 0, angle: 0, position_index: 0 } as never);
        try {
          const { container } = renderEditor();
          await screen.findByText('Dimmer');
          const btn = container.querySelector(`button.placement[data-mode="${mode}"]`) as HTMLButtonElement;
          expect(btn).not.toBeNull();
          expect(btn.querySelector('svg')).not.toBeNull();
          await fireEvent.click(btn);
          await waitFor(() => expect(updateSpy).toHaveBeenCalled());
          expect(vi.mocked(placeSessionLamp).mock.calls.at(-1)?.slice(0, 2)).toEqual(['lamp-1', mode]);
          // Through the store's placement, which sticks the lamp to the placement's surfaces
          const flags = { downlight: [true, false], corner: [true, true], edge: [true, true], horizontal: [false, true] }[mode];
          expect(updateSpy).toHaveBeenCalledWith('lamp-1', expect.objectContaining({
            x: 1, y: 1, z: 2.5, angle: 0, aimx: 3, aimy: 3, aimz: 0, stick_ceiling: flags[0], stick_wall: flags[1],
          }));
        } finally {
          updateSpy.mockRestore();
        }
      });
    }

    it('placement buttons are labelled Downlight, Corner, Edge, Upper-room, with no Place label', async () => {
      const { container } = renderEditor();
      await screen.findByText('Dimmer');
      const labels = Array.from(container.querySelectorAll('button.placement')).map((b) => b.textContent?.trim());
      expect(labels).toEqual(['Downlight', 'Corner', 'Edge', 'Upper-room']);
      expect(screen.queryByText(/^Place$/)).toBeNull();
    });

    it('Geometry and Display are collapsed by default', async () => {
      const { container } = renderEditor();
      const geometry = await screen.findByRole('button', { name: 'Geometry' });
      const display = screen.getByRole('button', { name: 'Display' });
      expect(geometry.getAttribute('aria-expanded')).toBe('false');
      expect(display.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.vector-row')).toBeNull();
      expect(container.querySelector('button.pick-position')).toBeNull();
      expect(screen.queryByText('Show label')).toBeNull();

      await fireEvent.click(geometry);
      expect(screen.getByText('Position (m)')).toBeTruthy();
      expect(screen.getByText('Aim point (m)')).toBeTruthy();
      expect(container.querySelector('button.pick-position')).not.toBeNull();
      expect(container.querySelector('button.pick-aim')).not.toBeNull();
      // Pick buttons sit at the right end of their rows
      const rows = container.querySelectorAll('.vector-row');
      expect(rows[0].lastElementChild?.querySelector('.pick-position')).not.toBeNull();
      expect(rows[1].lastElementChild?.querySelector('.pick-aim')).not.toBeNull();
      // Tilt, orientation and rotation are all shown together
      expect(screen.getByLabelText(/^Tilt/)).toBeTruthy();
      expect(screen.getByLabelText(/^Orientation/)).toBeTruthy();
      expect(screen.getByLabelText(/^Rotation/)).toBeTruthy();

      await fireEvent.click(display);
      expect(screen.getAllByText('Show label')).toHaveLength(2); expect(screen.getAllByText('Show label')[0]).toBeTruthy();
      expect(screen.getAllByText('Show photometric web')).toHaveLength(2);
    });

    it('tilt and orientation write the aim point', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        renderEditor();
        await openFold('Geometry');
        const tilt = screen.getByLabelText(/^Tilt/) as HTMLInputElement;
        expect(tilt.value).toBe('0.0');
        await fireEvent.change(tilt, { target: { value: '90' } });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        const [, partial] = updateSpy.mock.calls[0];
        expect(partial).toMatchObject({ tilt: 90, orientation: 0 });
        // Level, towards +X: the aim lands on the far wall at lamp height
        expect((partial as LampInstance).aimz).toBeCloseTo(2.5);
        expect((partial as LampInstance).aimx).toBeGreaterThan(2);

        updateSpy.mockClear();
        await fireEvent.change(screen.getByLabelText(/^Rotation/), { target: { value: '45' } });
        expect(updateSpy).toHaveBeenCalledWith('lamp-1', { angle: 45 });
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('an aim equal to the lamp position is held back, shown invalid, and completed by the next coordinate', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        // Lamp at (2, 3, 2.5), aiming at (2, 8, 2.5): typing aim Y = 3 lands on the lamp
        const { container } = renderEditor({ ...mockLamp, aimx: 2, aimy: 8, aimz: 2.5 });
        await openFold('Geometry');
        const aimRow = container.querySelectorAll('.vector-row')[1] as HTMLElement;
        const [ax, ay, az] = Array.from(aimRow.querySelectorAll('input')) as HTMLInputElement[];
        await fireEvent.change(ay, { target: { value: '3' } });
        expect(updateSpy).not.toHaveBeenCalled();
        expect(aimRow.classList.contains('invalid')).toBe(true);
        expect(parseFloat(ay.value)).toBe(3);

        // Z next: the held-back X/Y and the new Z are written together
        await fireEvent.change(az, { target: { value: '0' } });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith('lamp-1', { aimx: 2, aimy: 3, aimz: 0 });
        expect(aimRow.classList.contains('invalid')).toBe(false);
        expect(ax).toBeTruthy();
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('tilt and orientation write a rounded aim point', async () => {
      const updateSpy = vi.spyOn(project, 'updateLamp').mockImplementation(() => {});
      try {
        renderEditor();
        await openFold('Geometry');
        await fireEvent.change(screen.getByLabelText(/^Tilt/), { target: { value: '30' } });
        const [, partial] = updateSpy.mock.calls[0] as [string, LampInstance];
        for (const v of [partial.aimx, partial.aimy, partial.aimz]) {
          expect(Math.round(v * 1e6) / 1e6).toBe(v);
        }
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('no aim-preset row', async () => {
      const { container } = renderEditor();
      await openFold('Geometry');
      expect(container.querySelector('.aim-presets')).toBeNull();
      const texts = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
      expect(texts).not.toContain('Down');
      expect(texts).not.toContain('Horizontal');
      expect(texts).not.toContain('Set Tilt/Orientation');
      expect(texts).not.toContain('Set Aim Point');
      expect(container.textContent).not.toMatch(/Horizontal/);
    });

    it('no placement label is clipped', async () => {
      const { container } = renderEditor();
      await screen.findByText('Dimmer');
      const labels = Array.from(container.querySelectorAll('button.placement > span')) as HTMLElement[];
      expect(labels).toHaveLength(4);
      for (const el of labels) {
        for (const node of [el, el.parentElement as HTMLElement]) {
          const cs = getComputedStyle(node);
          expect(cs.textOverflow).not.toBe('ellipsis');
          expect(cs.whiteSpace === 'nowrap' && cs.overflow === 'hidden').toBe(false);
        }
      }
    });
  });
});
