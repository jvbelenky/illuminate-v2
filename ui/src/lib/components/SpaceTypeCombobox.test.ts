import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import SpaceTypeCombobox from './SpaceTypeCombobox.svelte';
import type { Ashrae241SpaceType } from '$lib/api/contract';

function st(group: string, name: string, category: string, std170 = false): Ashrae241SpaceType {
  return { group, name, category, std170, vocalization: false, rp_cfm: 5, ra_cfm_ft2: 0.06, density_per_1000ft2: 35 };
}

// 108 types over 9 groups; named ones first so they are easy to find
const named = [
  st('Educational Facilities', 'Art classroom', 'Classroom'),
  st('Educational Facilities', 'Classroom (ages 5 to 8)', 'Classroom'),
  st('Correctional Facilities', 'Booking/waiting', 'Lobby'),
  st('Healthcare', 'Waiting room', 'Lobby', true),
  st('Healthcare', 'Patient room', 'Patient room', true),
];
const groups = ['Educational Facilities', 'Correctional Facilities', 'Healthcare', 'Office', 'Retail', 'Sports', 'Lodging', 'Public Assembly', 'Miscellaneous'];
const spaceTypes: Ashrae241SpaceType[] = [...named];
for (let i = 0; spaceTypes.length < 108; i++) {
  spaceTypes.push(st(groups[i % groups.length], `Generic space ${i}`, 'Office'));
}

function setup(value: string | null = null) {
  const onselect = vi.fn();
  render(SpaceTypeCombobox, { props: { value, spaceTypes, onselect, id: 'sp' } });
  return { onselect, input: screen.getByRole('combobox') as HTMLInputElement };
}

describe('SpaceTypeCombobox', () => {
  it('filters by typed text and selects with Enter', async () => {
    const { onselect, input } = setup();
    await fireEvent.input(input, { target: { value: 'class' } });
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('Art classroom');
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onselect).toHaveBeenCalledWith('Art classroom');
  });

  it('chevron opens the full grouped list', async () => {
    setup();
    await fireEvent.mouseDown(screen.getByRole('button', { name: 'Show list' }));
    expect(screen.getByText('Educational Facilities')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(108);
    expect(screen.getByRole('combobox').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('shows the 241 category on the right of each option', async () => {
    const { input } = setup();
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    const opt = screen.getAllByRole('option').find(o => o.textContent?.includes('Art classroom'))!;
    expect(opt.textContent).toContain('Classroom');
  });

  it('Escape restores the committed value', async () => {
    const { input } = setup('Patient room');
    expect(input.value).toBe('Patient room');
    await fireEvent.input(input, { target: { value: 'xyz' } });
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('Patient room');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('matches on 241 category text', async () => {
    const { input } = setup();
    await fireEvent.input(input, { target: { value: 'waiting' } });
    const text = screen.getAllByRole('option').map(o => o.textContent);
    expect(text.some(t => t?.includes('Waiting room'))).toBe(true);
    expect(text.some(t => t?.includes('Booking/waiting'))).toBe(true);
    await fireEvent.input(input, { target: { value: 'lobby' } });
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('ArrowDown moves the highlight and marks aria-selected', async () => {
    const { onselect, input } = setup();
    await fireEvent.input(input, { target: { value: 'class' } });
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onselect).toHaveBeenCalledWith('Classroom (ages 5 to 8)');
  });

  it('marks the current value as aria-selected', async () => {
    const { input } = setup('Patient room');
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    const sel = screen.getAllByRole('option').filter(o => o.getAttribute('aria-selected') === 'true');
    expect(sel).toHaveLength(1);
    expect(sel[0].textContent).toContain('Patient room');
  });

  it('aria-activedescendant follows the highlight', async () => {
    const { input } = setup();
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    await fireEvent.input(input, { target: { value: 'class' } });
    const options = screen.getAllByRole('option');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
    expect(options[0].id).not.toBe(options[1].id);
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('selects an option with the mouse', async () => {
    const { onselect, input } = setup();
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    const opt = screen.getAllByRole('option').find(o => o.textContent?.includes('Patient room'))!;
    await fireEvent.mouseDown(opt);
    expect(onselect).toHaveBeenCalledWith('Patient room');
  });
});
