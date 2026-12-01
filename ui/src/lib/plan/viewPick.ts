/**
 * Picking in the views while nothing is being edited (the summary): what lies
 * under the pointer, in the order clicks select it, and the next one a click
 * takes. Small things come before the large ones they sit in, so a lamp is
 * never buried under the zone around it, and clicking again at the same spot
 * steps through the rest and then lets go.
 */
import type { CalcZone } from '$lib/types/project';

export interface ViewHit { type: 'lamp' | 'zone' | 'object'; id: string }

const sameHit = (a: ViewHit, b: ViewHit) => a.type === b.type && a.id === b.id;

function rank(h: ViewHit, zones: Map<string, CalcZone>): number {
  if (h.type === 'lamp') return 0;
  if (h.type === 'object') return 1;
  const z = zones.get(h.id);
  if (!z || z.type === 'point') return 2;
  const big = z.type === 'volume' ? 2 : 0;
  return 3 + big + (z.isStandard ? 1 : 0);
}

/** The hits once each, in click order: lamps, structures, calc points, planes (yours before the standard ones), then volumes. */
export function orderHits(hits: ViewHit[], zones: CalcZone[]): ViewHit[] {
  const byId = new Map(zones.map((z) => [z.id, z]));
  const unique = hits.filter((h, i) => hits.findIndex((o) => sameHit(o, h)) === i);
  return unique.map((h, i) => ({ h, i, r: rank(h, byId) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.h);
}

/**
 * What a click on `ordered` selects: the first hit, or, when the current
 * selection is among them, the one after it (null after the last: the click
 * lets go). Nothing under the pointer lets go too.
 */
export function nextHit(ordered: ViewHit[], current: ViewHit | null): ViewHit | null {
  if (ordered.length === 0) return null;
  const at = current ? ordered.findIndex((h) => sameHit(h, current)) : -1;
  if (at === -1) return ordered[0];
  return at + 1 < ordered.length ? ordered[at + 1] : null;
}
