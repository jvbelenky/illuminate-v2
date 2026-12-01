import { describe, it, expect } from 'vitest';
import type { CalcZone } from '$lib/types/project';
import { nextHit, orderHits, type ViewHit } from './viewPick';

const zones = [
  { id: 'vol', type: 'volume' },
  { id: 'plane', type: 'plane' },
  { id: 'pt', type: 'point' },
  { id: 'EyeLimits', type: 'plane', isStandard: true },
  { id: 'WholeRoomFluence', type: 'volume', isStandard: true },
] as CalcZone[];
const z = (id: string): ViewHit => ({ type: 'zone', id });
const lamp: ViewHit = { type: 'lamp', id: 'l1' };
const box: ViewHit = { type: 'object', id: 'o1' };

describe('orderHits', () => {
  it('puts small things before the large ones around them, each once', () => {
    const hits = [z('WholeRoomFluence'), z('vol'), z('EyeLimits'), box, z('plane'), lamp, z('pt'), lamp];
    expect(orderHits(hits, zones)).toEqual([lamp, box, z('pt'), z('plane'), z('EyeLimits'), z('vol'), z('WholeRoomFluence')]);
  });
  it('keeps the order given among equals', () => {
    const other: ViewHit = { type: 'lamp', id: 'l2' };
    expect(orderHits([other, lamp], zones)).toEqual([other, lamp]);
  });
});

describe('nextHit', () => {
  const stack = [lamp, z('plane'), z('vol')];
  it('takes the first thing under the pointer', () => {
    expect(nextHit(stack, null)).toEqual(lamp);
    expect(nextHit(stack, box)).toEqual(lamp);
  });
  it('steps on from the current selection, and lets go after the last', () => {
    expect(nextHit(stack, lamp)).toEqual(z('plane'));
    expect(nextHit(stack, z('plane'))).toEqual(z('vol'));
    expect(nextHit(stack, z('vol'))).toBeNull();
  });
  it('lets go when nothing is under the pointer', () => {
    expect(nextHit([], lamp)).toBeNull();
  });
});
