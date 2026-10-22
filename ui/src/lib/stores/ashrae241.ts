/**
 * ASHRAE 241 compliance result for the current room.
 *
 * The backend computes the verdicts from the room's `ashrae241` inputs, its
 * geometry, its air changes and the latest calculation. This store refetches
 * whenever one of those changes, once the sync queue has delivered any pending
 * room update.
 */

import { get, writable, type Readable } from 'svelte/store';
import { ApiError, getAshrae241Result } from '$lib/api/client';
import type { Ashrae241Result } from '$lib/api/contract';
import { project } from './project';
import { userSettings } from './settings';

const DEBOUNCE_MS = 300;
/** HTTP status while a calculation holds the session lock. */
const LOCKED = 423;

const result = writable<Ashrae241Result | null>(null);
const error = writable<string | null>(null);

export const ashrae241Result: Readable<Ashrae241Result | null> = { subscribe: result.subscribe };
export const ashrae241Error: Readable<string | null> = { subscribe: error.subscribe };

let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;

function hasInputs(): boolean {
  return get(project).room.ashrae241 != null;
}

async function fetchResult(gen: number): Promise<void> {
  // The inputs ride the sync queue; reading before it flushes returns stale verdicts.
  await project.whenSynced();
  if (gen !== generation || !hasInputs()) return;
  try {
    const next = await getAshrae241Result();
    if (gen !== generation) return;
    result.set(next);
    error.set(null);
  } catch (e) {
    if (gen !== generation) return;
    // Locked by a running calculation: keep the last result; the refetch
    // triggered by the new results replaces it.
    if (e instanceof ApiError && e.status === LOCKED) return;
    error.set(e instanceof Error ? e.message : String(e));
  }
}

/** Refetch the result (debounced); resets it to null when the room has no inputs. */
export function refreshAshrae241(): void {
  if (timer) clearTimeout(timer);
  generation++;
  if (!hasInputs()) {
    timer = null;
    result.set(null);
    error.set(null);
    return;
  }
  const gen = generation;
  timer = setTimeout(() => {
    timer = null;
    void fetchResult(gen);
  }, DEBOUNCE_MS);
}

// Refresh when anything the verdicts depend on changes.
let lastKey: string | null = null;
let lastResults: unknown = undefined;
function check(): void {
  const p = get(project);
  const r = p.room;
  const key = JSON.stringify([
    r.ashrae241 ?? null, r.x, r.y, r.z, r.vertices ?? null, get(userSettings).units, r.air_changes,
  ]);
  if (key === lastKey && p.results === lastResults) return;
  lastKey = key;
  lastResults = p.results;
  refreshAshrae241();
}
project.subscribe(check);
userSettings.subscribe(check);
