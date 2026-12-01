import { describe, it, expect } from 'vitest';
import { moveLampWithAim, movePointWithAim, pointPlacement } from './lampMove';

const lamp = { x: 2, y: 2, z: 2.7, aimx: 3, aimy: 2, aimz: 0 };

describe('moveLampWithAim', () => {
  it('carries the aim point along, so the lamp keeps its tilt and orientation', () => {
    expect(moveLampWithAim(lamp, 3, 1)).toEqual({ x: 3, y: 1, z: 2.7, aimx: 4, aimy: 1, aimz: 0 });
    expect(moveLampWithAim(lamp, 3, 1, 2)).toEqual({ x: 3, y: 1, z: 2, aimx: 4, aimy: 1, aimz: -0.7 });
  });
});

describe('movePointWithAim', () => {
  const point = { x: 1, y: 1, z: 1.2, aim_x: 3, aim_y: 1, aim_z: 1.2 };
  it('carries the aim target along, so the point keeps its direction', () => {
    expect(movePointWithAim(point, 1, 3)).toEqual({ x: 1, y: 3, z: 1.2, aim_x: 3, aim_y: 3, aim_z: 1.2 });
    expect(movePointWithAim(point, 2, 2, 1.8)).toEqual({ x: 2, y: 2, z: 1.8, aim_x: 4, aim_y: 2, aim_z: 1.8 });
  });
  it('an aim never set reads as straight up from the point', () => {
    expect(pointPlacement({ x: 2, y: 3, z: 1 })).toEqual({ x: 2, y: 3, z: 1, aimx: 2, aimy: 3, aimz: 2 });
    expect(movePointWithAim({ x: 2, y: 3, z: 1 }, 4, 3)).toEqual({ x: 4, y: 3, z: 1, aim_x: 4, aim_y: 3, aim_z: 2 });
  });
});
