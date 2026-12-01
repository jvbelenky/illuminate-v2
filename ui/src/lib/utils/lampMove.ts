/**
 * Moving a lamp, or a calc point: its aim point moves with it, so it keeps
 * its tilt and orientation (the Aim tool and the aim fields move the aim
 * point alone).
 */
import type { CalcZone, LampInstance } from '$lib/types/project';

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

type Placed = Pick<LampInstance, 'x' | 'y' | 'z' | 'aimx' | 'aimy' | 'aimz'>;

/** The update that puts the lamp at (x, y, z), its aim point carried along by the same step. */
export function moveLampWithAim(lamp: Placed, x: number, y: number, z: number = lamp.z): Pick<LampInstance, 'x' | 'y' | 'z' | 'aimx' | 'aimy' | 'aimz'> {
  const p = { x: r6(x), y: r6(y), z: r6(z) };
  return { ...p, aimx: r6(lamp.aimx + p.x - lamp.x), aimy: r6(lamp.aimy + p.y - lamp.y), aimz: r6(lamp.aimz + p.z - lamp.z) };
}

type PlacedPoint = Pick<CalcZone, 'x' | 'y' | 'z' | 'aim_x' | 'aim_y' | 'aim_z'>;

/** A calc point's position and aim point; unset ones as the backend fills them (aimed straight up). */
export function pointPlacement(p: PlacedPoint): { x: number; y: number; z: number; aimx: number; aimy: number; aimz: number } {
  const x = p.x ?? 0, y = p.y ?? 0, z = p.z ?? 1;
  return { x, y, z, aimx: p.aim_x ?? x, aimy: p.aim_y ?? y, aimz: p.aim_z ?? z + 1 };
}

/** The update that puts a calc point at (x, y, z), as a lamp: its aim point goes with it, so its direction is kept. */
export function movePointWithAim(point: PlacedPoint, x: number, y: number, z?: number): Partial<CalcZone> {
  const at = pointPlacement(point);
  const u = moveLampWithAim(at, x, y, z ?? at.z);
  return { x: u.x, y: u.y, z: u.z, aim_x: u.aimx, aim_y: u.aimy, aim_z: u.aimz };
}
