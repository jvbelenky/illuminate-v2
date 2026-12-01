/**
 * A request to open a zone's plot window from outside the results panel (the
 * zone editor's Show plot). The results panel owns the plot windows: it takes
 * the request and clears it.
 */
import { writable } from 'svelte/store';

export const plotRequest = writable<string | null>(null);

export function requestPlot(zoneId: string): void {
  plotRequest.set(zoneId);
}
