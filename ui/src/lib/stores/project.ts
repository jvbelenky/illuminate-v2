import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { defaultProject, defaultSurfaceSpacings, defaultSurfaceNumPoints, uniformReflectances, ROOM_DEFAULTS, type Project, type LampInstance, type LampType, type CalcZone, type RoomConfig, type RoomOverrides, type StateHashes, type SceneObject, type SurfaceSpacings, type SurfaceNumPointsAll, type SurfaceReflectances, type FloorPlanPlacement, type ReportMeta, type HiddenItems, type LabelSet, type ZonePlotSettings } from '$lib/types/project';
import type { RoomGeometry } from '$lib/api/contract';
import type { NudgeIntoBoundsResponse } from '$lib/api/schemas';
import { isPolygonRoom, roomExtents, roomVertices, normalizeCCW, surfaceIdsFor, FLOOR_CEILING_IDS, isOriginRectangle, scaleOutlineTo } from '$lib/utils/roomGeometry';
import { lampHasInfoData } from '$lib/utils/wavelengthColor';
import { overridesWithReflectance, overridesWithTransmittance } from '$lib/utils/objectFaces';
import { isFloorToCeiling, floorToCeilingUpdate } from '$lib/utils/objectHeight';
import { wallIndex, wallIdForIndex, wallIndexForId, type Surface } from '$lib/utils/surfaces';
import { zoneHasFootprint, roomFillGeometry, fillsRoom, isFloorToCeilingVolume } from '$lib/utils/zoneFootprint';
import { userSettings } from '$lib/stores/settings';
import type { UserSettings } from '$lib/stores/settings';
import {
  initSession as apiInitSession,
  createSession as apiCreateSession,
  updateSessionRoom,
  addSessionLamp,
  updateSessionLamp,
  deleteSessionLamp,
  addSessionZone,
  deleteSessionZone,
  copySessionLamp,
  copySessionZone,
  addSessionObject,
  updateSessionObject,
  deleteSessionObject,
  getSessionZones,
  getStateHashes as apiGetStateHashes,
  uploadSessionLampIES,
  uploadSessionLampSpectrum,
  uploadSessionLampIntensityMap,
  updateSessionLampAdvanced,
  placeSessionLamp,
  removeSessionLampIes,
  removeSessionLampSpectrum,
  getSessionLampInfo,
  getSessionLampPlots,
  getSessionLampFiles,
  setSessionUnits,
  nudgeIntoBounds,
  generateSessionId,
  hasSessionId,
  hasSession,
  clearSession,
  setSessionExpiredHandler,
  type SessionInitRequest,
  type SessionLampInput,
  type SessionZoneInput,
  type SessionZoneState,
  type SessionObjectInput,
  type SessionObjectState,
  type SessionLampInfoResponse,
  type LoadSessionResponse,
  type AdvancedLampUpdate,
  parseBudgetError,
  isSessionExpiredError,
} from '$lib/api/client';
import { syncZoneToBackend } from '$lib/sync/zoneSyncService';
import { convertLength, fromMeters, lengthFactor, precisionAfterUnitChange, toLengthUnit, unitSnap, type LengthUnit } from '$lib/utils/unitConversion';
import { nextEntityId } from '$lib/utils/entityId';
import { createSyncQueue, type SyncCommand } from '$lib/sync/syncQueue';
import { theme } from '$lib/stores/theme';
import { lampLibrary, textToBase64 } from '$lib/stores/lampLibrary';
import type { CustomLampDef } from '$lib/types/lampLibrary';
import { isPhotometricAxis } from '$lib/utils/photometricAxis';
import { HOUSING_FACES, HOUSING_ROLLS } from '$lib/utils/housingGeometry';
import type { EmitterOffset, HousingFaceToken, HousingRoll } from '$lib/api/contract';
import { floorplanImage, setFloorPlanWarningHandler, type FloorPlanImage } from '$lib/stores/floorplanImage';
import { createHistory, type History } from '$lib/stores/history';
import {
  DEFAULT_CEILING_LAYOUT, CEILING_VIEW_KEYS, newItem as newCeilingItem, copyInside as copyCeilingItemInside, normalizeOffset, tileGrid,
  ceilingContent, parseCeilingLayout, placementCeiling, scaleCeilingLayout, withViewOf, normalizeYaw, MAX_CEILING_ITEMS, type CeilingItem, type CeilingKind, type CeilingLayout,
} from '$lib/ceiling/ceilingLayout';
import { parseLabels, withLabel } from '$lib/utils/labelSet';
import { deepEqual, diffEntities, roomPartialFor, sameLabels, sceneEquals, userZones, orderLike, partialChanges, LAMP_RUNTIME_KEYS, ROOM_VIEW_KEYS, type SceneSnapshot } from '$lib/utils/sceneDiff';
import { followSurfaces } from '$lib/utils/surfaceFollow';
import { applySticking, attachCeiling, attachWall, lampSurface, parseLampSticking, placementSurface, scaleLampSticking, stickByPlacement, unstickFor, withValidSticking } from '$lib/utils/lampSticking';
import type { PlacementMode } from '$lib/utils/lampPlacement';

// Re-export StateHashes type for convenience
export type { StateHashes } from '$lib/types/project';

// ============================================================
// State Hashes Store — backend-driven staleness detection
// ============================================================

/**
 * Writable store holding current and last-calculated state hashes from the backend.
 * `current` is updated after every mutation (debounced fetch from GET /session/state-hashes).
 * `lastCalculated` is set from the calculate response's state_hashes field.
 */
export const stateHashes = writable<{
  current: StateHashes | null;
  lastCalculated: StateHashes | null;
}>({ current: null, lastCalculated: null });

/** Track whether the project has any lamps with photometric data (preset or IES/spectrum file).
 *  Internal: auto-synced from project store, consumed only by needsCalculation. */
export const hasValidLamps = writable(false);

/** Track whether the project has any zones (standard or custom).
 *  Internal: auto-synced from project store, consumed only by needsCalculation. */
export const hasZones = writable(false);

/** Overall: needs calculation if hashes differ or no previous calculation */
export const needsCalculation = derived([stateHashes, hasValidLamps, hasZones], ([$sh, $hasValid, $hasZones]) => {
  // No point calculating without both lamps and zones
  if (!$hasValid || !$hasZones) return false;
  if (!$sh.current || !$sh.lastCalculated) {
    // No hashes yet — need calculation if session is live
    return $sh.current !== null;
  }
  const c = $sh.current;
  const l = $sh.lastCalculated;
  // Compare top-level calc_state and update_state
  if (c.calc_state.lamps !== l.calc_state.lamps) return true;
  if (c.calc_state.reflectance !== l.calc_state.reflectance) return true;
  // Objects (obstacles) shadow every zone, so a change marks the whole room stale
  if ((c.calc_state.objects ?? null) !== (l.calc_state.objects ?? null)) return true;
  if (c.update_state.lamps !== l.update_state.lamps) return true;
  if (c.update_state.reflectance !== l.update_state.reflectance) return true;
  // Compare per-zone calc hashes
  const currentZoneIds = Object.keys(c.calc_state.calc_zones);
  const lastZoneIds = Object.keys(l.calc_state.calc_zones);
  if (currentZoneIds.length !== lastZoneIds.length) return true;
  for (const id of currentZoneIds) {
    if (c.calc_state.calc_zones[id] !== l.calc_state.calc_zones[id]) return true;
  }
  // Compare per-zone update hashes
  const currentUpdateZoneIds = Object.keys(c.update_state.calc_zones);
  const lastUpdateZoneIds = Object.keys(l.update_state.calc_zones);
  if (currentUpdateZoneIds.length !== lastUpdateZoneIds.length) return true;
  for (const id of currentUpdateZoneIds) {
    if (c.update_state.calc_zones[id] !== l.update_state.calc_zones[id]) return true;
  }
  return false;
});

/** Lamp state changed since last calculation */
export const lampsStale = derived(stateHashes, ($sh) => {
  if (!$sh.current || !$sh.lastCalculated) return false;
  return $sh.current.calc_state.lamps !== $sh.lastCalculated.calc_state.lamps;
});

/** Room/reflectance state changed since last calculation */
export const roomStale = derived(stateHashes, ($sh) => {
  if (!$sh.current || !$sh.lastCalculated) return false;
  return $sh.current.calc_state.reflectance !== $sh.lastCalculated.calc_state.reflectance
    || $sh.current.update_state.reflectance !== $sh.lastCalculated.update_state.reflectance;
});

/** Anything that feeds the results changed since the last calculation:
 *  lamps, reflectance, or any zone's hash (including zones added or removed). */
export const resultsStale = derived(stateHashes, ($sh) => {
  if (!$sh.current || !$sh.lastCalculated) return false;
  const cur = $sh.current.calc_state;
  const last = $sh.lastCalculated.calc_state;
  if (cur.lamps !== last.lamps || cur.reflectance !== last.reflectance) return true;
  if ($sh.current.update_state.reflectance !== $sh.lastCalculated.update_state.reflectance) return true;
  const ids = new Set([...Object.keys(cur.calc_zones), ...Object.keys(last.calc_zones)]);
  for (const id of ids) {
    if (cur.calc_zones[id] !== last.calc_zones[id]) return true;
  }
  return false;
});

/** Check if a specific zone is stale (calc or update state changed) */
export function isZoneStale(zoneId: string, current: StateHashes | null, lastCalculated: StateHashes | null): boolean {
  if (!current || !lastCalculated) return false;
  const cc = current.calc_state.calc_zones[zoneId];
  const lc = lastCalculated.calc_state.calc_zones[zoneId];
  if (cc !== lc) return true;
  const cu = current.update_state.calc_zones[zoneId];
  const lu = lastCalculated.update_state.calc_zones[zoneId];
  if (cu !== lu) return true;
  return false;
}

/**
 * Apply state hashes from a mutation response to the store.
 * Mutation endpoints now return state_hashes inline, eliminating the
 * need for a separate GET /session/state-hashes round-trip.
 */
function applyStateHashes(response: { state_hashes?: StateHashes | null }) {
  if (response?.state_hashes) {
    stateHashes.update(sh => ({ ...sh, current: response.state_hashes! }));
  }
}

/**
 * Fetch current state hashes from the backend (debounced).
 * Kept for backward compatibility — used only during session init
 * when no mutation response is available.
 * Also exported for use by components that bypass the normal sync path
 * (e.g., AdvancedLampSettingsModal which uses its own API endpoint).
 */
export function fetchStateHashesDebounced() {
  if (!_sessionInitialized) return;
  if (_stateHashFetchTimer) clearTimeout(_stateHashFetchTimer);
  _stateHashFetchTimer = setTimeout(async () => {
    try {
      const hashes = await apiGetStateHashes();
      stateHashes.update(sh => ({ ...sh, current: hashes }));
    } catch (e) {
      console.warn('[state-hashes] Failed to fetch:', e);
    }
  }, STATE_HASH_FETCH_DEBOUNCE_MS);
}

let _stateHashFetchTimer: ReturnType<typeof setTimeout> | undefined;
const STATE_HASH_FETCH_DEBOUNCE_MS = 300;

const STORAGE_KEY = 'illuminate_project';
const AUTOSAVE_DELAY_MS = 1000;

// Set true inside loadFromStorage() only when a valid sessionStorage project
// was actually restored (not on reload/fresh-start). Lets other client-side
// stores (e.g. lampLibrary) decide whether to restore their own
// project-scoped sessionStorage subset.
let restoredFromStorage = false;

/** Whether the current project was restored from sessionStorage on load. */
export function wasRestoredFromStorage(): boolean {
  return restoredFromStorage;
}

// ============================================================
// Session Sync State
// ============================================================

let _sessionInitialized = false;
// Resolves when the initial session init settles (success OR failure). Lets
// callers that must not race init — e.g. loading a .guv file right after page
// load — wait for it, so an in-flight init can't clobber their state.
let _sessionReadyPromise: Promise<void> | null = null;
let _sessionLoadedFromFile = false; // Track if session was loaded from .guv file (has embedded IES data)

// Counter to detect stale refreshStandardZones requests
// Incremented on each call; if counter changes during async operation, result is stale
let _refreshStandardZonesCounter = 0;

// ============================================================
// Sync Error Tracking
// ============================================================

export interface SyncError {
  id: string;
  type: 'error' | 'warning' | 'info';
  message: string;
  operation: string;
  timestamp: number;
}

// Store for sync errors - subscribers can display notifications
const { subscribe: subscribeSyncErrors, update: updateSyncErrors } = writable<SyncError[]>([]);

export const syncErrors = {
  subscribe: subscribeSyncErrors,

  /** Add a sync error to the queue */
  add(operation: string, error: unknown, type: 'error' | 'warning' | 'info' = 'error') {
    const message = error instanceof Error ? error.message : String(error);
    const syncError: SyncError = {
      id: crypto.randomUUID(),
      type,
      operation,
      message,
      timestamp: Date.now(),
    };
    updateSyncErrors((errors) => [...errors, syncError]);
    console.warn(`[sync ${type}] ${operation}:`, message);
  },

  /** Remove an error by ID (e.g., after user dismisses it) */
  dismiss(id: string) {
    updateSyncErrors((errors) => errors.filter((e) => e.id !== id));
  },

  /** Clear all errors */
  clear() {
    updateSyncErrors(() => []);
  },
};

// The floor-plan image store cannot import syncErrors (cycle), so hand it a reporter.
setFloorPlanWarningHandler((message) => syncErrors.add('Floor plan image', message, 'warning'));
floorplanImage.restore();

// Flatten nested per-surface spacings to backend flat dicts
function flattenSpacings(spacings: SurfaceSpacings): {
  reflectance_x_spacings: Record<string, number>;
  reflectance_y_spacings: Record<string, number>;
} {
  const reflectance_x_spacings: Record<string, number> = {};
  const reflectance_y_spacings: Record<string, number> = {};
  for (const [surface, val] of Object.entries(spacings)) {
    reflectance_x_spacings[surface] = val.x;
    reflectance_y_spacings[surface] = val.y;
  }
  return { reflectance_x_spacings, reflectance_y_spacings };
}

// Flatten nested per-surface num_points to backend flat dicts
function flattenNumPoints(numPoints: SurfaceNumPointsAll): {
  reflectance_x_num_points: Record<string, number>;
  reflectance_y_num_points: Record<string, number>;
} {
  const reflectance_x_num_points: Record<string, number> = {};
  const reflectance_y_num_points: Record<string, number> = {};
  for (const [surface, val] of Object.entries(numPoints)) {
    reflectance_x_num_points[surface] = val.x;
    reflectance_y_num_points[surface] = val.y;
  }
  return { reflectance_x_num_points, reflectance_y_num_points };
}

/**
 * Re-upload custom lamp files from the custom lamp library to the backend
 * for lamps that reference a definition via `custom_lamp_id`. Called after
 * session init or reinit to restore file data that only exists client-side
 * (the backend's per-session lamp files don't survive a session reset).
 * Lamps without `custom_lamp_id` are skipped silently; a lamp whose
 * definition has since been deleted from the library is skipped with a
 * warning.
 */
async function reuploadCustomFiles(lamps: LampInstance[]): Promise<void> {
  // Wait for the lamp library to finish loading before reading definitions —
  // otherwise a recovery re-upload racing IndexedDB load would see defs as
  // missing and silently drop the custom photometry/spectrum.
  await lampLibrary.ready();
  for (const lamp of lamps) {
    if (!lamp.custom_lamp_id) continue;
    const def = lampLibrary.get(lamp.custom_lamp_id);
    if (!def) {
      console.warn(
        `[session] Custom lamp definition ${lamp.custom_lamp_id} for lamp ${lamp.id} no longer exists; skipping re-upload`
      );
      continue;
    }

    const iesFile = lampLibrary.toIesFile(lamp.custom_lamp_id);
    if (iesFile) {
      try {
        await uploadSessionLampIES(lamp.id, iesFile);
        console.log(`[session] Re-uploaded IES for lamp ${lamp.id}`);
      } catch (e) {
        console.warn(`[session] Failed to re-upload IES for lamp ${lamp.id}:`, e);
      }
    }

    // Product fields (housing, depth, source dims, axis) live on the definition
    // and are lost with the session; re-apply them after the files.
    const adv = advancedFieldsFromDef(def, get(userSettings).units);
    // The instance's own axis/depth (set per lamp on the Fixture tab, or
    // loaded from a .guv) win over the definition's.
    const axisUpdate = {
      ...(adv ?? {}),
      photometric_axis: lamp.photometric_axis ?? def.photometricAxis ?? 'down',
      ...(lamp.mount_face != null ? { mount_face: lamp.mount_face } : {}),
      ...(lamp.housing_roll != null ? { housing_roll: lamp.housing_roll } : {}),
      ...(lamp.emitter_offset !== undefined
        ? { emitter_offset: lamp.emitter_offset }
        : lamp.photometric_depth != null ? { photometric_depth: lamp.photometric_depth } : {}),
    };
    try {
      await updateSessionLampAdvanced(lamp.id, axisUpdate);
    } catch (e) {
      console.warn(`[session] Failed to re-apply definition fields for lamp ${lamp.id}:`, e);
    }

    if (def.spectrum) {
      const spectrumFile = lampLibrary.toSpectrumFile(lamp.custom_lamp_id);
      if (spectrumFile) {
        try {
          await uploadSessionLampSpectrum(lamp.id, spectrumFile, false, def.spectrum.columnIndex ?? 0);
          console.log(`[session] Re-uploaded spectrum for lamp ${lamp.id}`);
        } catch (e) {
          console.warn(`[session] Failed to re-upload spectrum for lamp ${lamp.id}:`, e);
        }
      }
    }

    if (def.intensityMap) {
      const intensityMapFile = lampLibrary.toIntensityMapFile(lamp.custom_lamp_id);
      if (intensityMapFile) {
        try {
          await uploadSessionLampIntensityMap(lamp.id, intensityMapFile);
          console.log(`[session] Re-uploaded intensity map for lamp ${lamp.id}`);
        } catch (e) {
          console.warn(`[session] Failed to re-upload intensity map for lamp ${lamp.id}:`, e);
        }
      }
    }
  }
}

/**
 * Convert a session lamp-files spectrum dict (two string-array columns,
 * key names not guaranteed) into an embedded CSV file for a lamp library
 * definition. Takes the first two keys in object-insertion order as
 * wavelength/intensity and zips them into `wavelength,intensity` rows.
 * Re-uploading this CSV parses back to the same canonical spectrum, so the
 * content hash stays stable across future saves. Returns undefined if the
 * dict doesn't have at least two columns.
 */
function spectrumDictToEmbedded(spectrum: Record<string, string[]>): { filename: string; dataBase64: string } | undefined {
  const keys = Object.keys(spectrum);
  if (keys.length < 2) return undefined;
  const wavelengths = spectrum[keys[0]];
  const intensities = spectrum[keys[1]];
  const rows = wavelengths.map((w, i) => `${w},${intensities[i] ?? ''}`);
  const csv = ['wavelength,intensity', ...rows].join('\n');
  return { filename: 'spectrum.csv', dataBase64: textToBase64(csv) };
}

// Convert project to session init format
function projectToSessionInit(p: Project): SessionInitRequest {
  return {
    room: {
      x: p.room.x,
      y: p.room.y,
      z: p.room.z,
      ...(isPolygonRoom(p.room) ? { polygon: p.room.vertices } : {}),
      units: get(userSettings).units,
      precision: p.room.precision,
      standard: p.room.standard,
      enable_reflectance: p.room.enable_reflectance,
      reflectances: p.room.reflectances,
      // Reflectance resolution (spacings/num_points/max_passes/threshold) intentionally
      // omitted — the backend (guv_calcs) defaults to 10x10 per surface, which is the
      // correct default. Sending frontend-computed values inflates grids for large rooms.
      air_changes: p.room.air_changes ?? ROOM_DEFAULTS.air_changes,
      ozone_decay_constant: p.room.ozone_decay_constant ?? ROOM_DEFAULTS.ozone_decay_constant,
      colormap: p.room.colormap ?? ROOM_DEFAULTS.colormap,
    },
    lamps: p.lamps.map(lampToSessionLamp),
    zones: p.zones.map((z) => zoneToSessionZone(z, roomVertices(p.room))),
    objects: (p.objects ?? []).map(objectToSessionObject),
  };
}

function objectToSessionObject(obj: SceneObject | Omit<SceneObject, 'id'>): SessionObjectInput {
  return {
    id: 'id' in obj ? obj.id : undefined,
    name: obj.name,
    shape: obj.shape,
    width: obj.width,
    length: obj.length,
    height: obj.height,
    vertices: obj.shape === 'extrusion' ? obj.vertices : undefined,
    x: obj.x,
    y: obj.y,
    z: obj.z,
    yaw: obj.yaw,
    pitch: obj.pitch,
    roll: obj.roll,
    reflectance: obj.reflectance,
    transmittance: obj.transmittance,
    face_properties: obj.face_properties,
    face_x_spacings: obj.face_spacings ? axisOf(obj.face_spacings, 'x') : undefined,
    face_y_spacings: obj.face_spacings ? axisOf(obj.face_spacings, 'y') : undefined,
    face_x_num_points: obj.face_num_points ? axisOf(obj.face_num_points, 'x') : undefined,
    face_y_num_points: obj.face_num_points ? axisOf(obj.face_num_points, 'y') : undefined,
    enabled: obj.enabled !== false,
  };
}

// One axis of a per-face {x, y} map, in the backend's flat shape.
function axisOf(pairs: Record<string, { x: number; y: number }>, axis: 'x' | 'y'): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [face, val] of Object.entries(pairs)) out[face] = val[axis];
  return out;
}

// Convert the backend's authoritative object state to the frontend shape.
function sessionObjectStateToSceneObject(state: SessionObjectState): SceneObject {
  return {
    id: state.id,
    name: state.name ?? undefined,
    shape: state.shape,
    width: state.width,
    length: state.length,
    height: state.height,
    vertices: state.vertices ? state.vertices.map(([x, y]) => [x, y] as [number, number]) : undefined,
    x: state.x,
    y: state.y,
    z: state.z,
    yaw: state.yaw ?? 0,
    pitch: state.pitch ?? 0,
    roll: state.roll ?? 0,
    reflectance: state.reflectance ?? 0,
    transmittance: state.transmittance ?? 0,
    face_properties: state.face_properties ?? {},
    face_spacings: state.face_spacings ?? {},
    face_num_points: state.face_num_points ?? {},
    enabled: state.enabled ?? true,
  };
}

function lampToSessionLamp(lamp: LampInstance | Omit<LampInstance, 'id'>): SessionLampInput {
  return {
    id: 'id' in lamp ? lamp.id : undefined,
    name: lamp.name,
    lamp_type: lamp.lamp_type,
    preset_id: lamp.preset_id,
    wavelength: lamp.lamp_type === 'other' ? lamp.wavelength : undefined,
    x: lamp.x,
    y: lamp.y,
    z: lamp.z,
    angle: lamp.angle,
    aimx: lamp.aimx,
    aimy: lamp.aimy,
    aimz: lamp.aimz,
    scaling_factor: lamp.scaling_factor,
    enabled: lamp.enabled !== false,
    photometric_axis: lamp.photometric_axis,
    photometric_depth: lamp.photometric_depth,
    mount_face: lamp.mount_face,
    housing_roll: lamp.housing_roll,
    emitter_offset: lamp.emitter_offset,
  };
}

/** Edits that put an orphaned wall plane back on a surface (see updateZone). */
const ORPHAN_REBIND_KEYS: (keyof CalcZone)[] = ['surface', 'fit_room', 'height', 'direction', 'vertices', 'x1', 'x2', 'y1', 'y2'];

/** The `wall` block for a zone lying on a wall; undefined for any other zone, and for one whose wall is gone. */
function wallBlockOf(zone: Pick<CalcZone, 'surface' | 'normal_offset' | 'flip' | 'wall_orphan'>, outline: [number, number][] | undefined) {
  const index = zone.surface && !zone.wall_orphan ? wallIndex(zone.surface) : null;
  if (index == null || !outline) return undefined;
  return { wall_id: wallIdForIndex(outline, index), normal_offset: zone.normal_offset ?? 0, flip: zone.flip ?? false };
}

/** The wall fields of a plane from a backend `wall` block (surface by wall index); none when it names no wall of this outline. */
function wallFieldsOf(
  state: { wall?: { wall_id: string; normal_offset: number; flip: boolean } | null; vertices?: number[][] | null },
  outline: [number, number][],
): Partial<CalcZone> {
  if (!state.wall) return {};
  const index = wallIndexForId(outline, state.wall.wall_id);
  if (index == null) return {};
  return {
    surface: `wall:${index}`,
    normal_offset: state.wall.normal_offset,
    flip: state.wall.flip,
    wall_vertices: outlineOf(state.vertices),
  };
}

function zoneToSessionZone(zone: CalcZone | Omit<CalcZone, 'id'>, outline?: [number, number][]): SessionZoneInput {
  const wall = wallBlockOf(zone, outline);
  // Send only the active resolution mode so the backend uses the user's intent
  const useNumPoints = (zone.resolution_mode ?? 'num_points') === 'num_points';

  // Normalize extents so min <= max for both planes and volumes
  const x1 = zone.x1 != null && zone.x2 != null ? Math.min(zone.x1, zone.x2) : zone.x1;
  const x2 = zone.x1 != null && zone.x2 != null ? Math.max(zone.x1, zone.x2) : zone.x2;
  const y1 = zone.y1 != null && zone.y2 != null ? Math.min(zone.y1, zone.y2) : zone.y1;
  const y2 = zone.y1 != null && zone.y2 != null ? Math.max(zone.y1, zone.y2) : zone.y2;
  const xMin = zone.x_min != null && zone.x_max != null ? Math.min(zone.x_min, zone.x_max) : zone.x_min;
  const xMax = zone.x_min != null && zone.x_max != null ? Math.max(zone.x_min, zone.x_max) : zone.x_max;
  const yMin = zone.y_min != null && zone.y_max != null ? Math.min(zone.y_min, zone.y_max) : zone.y_min;
  const yMax = zone.y_min != null && zone.y_max != null ? Math.max(zone.y_min, zone.y_max) : zone.y_max;
  const zMin = zone.z_min != null && zone.z_max != null ? Math.min(zone.z_min, zone.z_max) : zone.z_min;
  const zMax = zone.z_min != null && zone.z_max != null ? Math.max(zone.z_min, zone.z_max) : zone.z_max;

  return {
    id: 'id' in zone ? zone.id : undefined,
    name: zone.name,
    type: zone.type,
    enabled: zone.enabled !== false,
    isStandard: zone.isStandard ?? false,
    dose: zone.dose ?? false,
    hours: zone.hours ?? 8,
    minutes: zone.minutes ?? 0,
    seconds: zone.seconds ?? 0,
    // Plane-specific (normalized)
    height: wall ? undefined : zone.height,
    x1: wall ? undefined : x1,
    x2: wall ? undefined : x2,
    y1: wall ? undefined : y1,
    y2: wall ? undefined : y2,
    // Volume-specific (normalized)
    x_min: xMin,
    x_max: xMax,
    y_min: yMin,
    y_max: yMax,
    z_min: zMin,
    z_max: zMax,
    // Drawn footprint (flat planes and volumes)
    // A wall plane sends its outline in wall coordinates (null: the whole wall)
    ...(wall ? { wall, vertices: zone.wall_vertices ?? null } : {
      vertices: zoneHasFootprint(zone) && zone.vertices && zone.vertices.length >= 3 ? zone.vertices : undefined,
    }),
    // Point-specific
    x: zone.x,
    y: zone.y,
    z: zone.z,
    aim_x: zone.aim_x,
    aim_y: zone.aim_y,
    aim_z: zone.aim_z,
    // Resolution — only send one mode
    num_x: useNumPoints ? zone.num_x : undefined,
    num_y: useNumPoints ? zone.num_y : undefined,
    num_z: useNumPoints ? zone.num_z : undefined,
    x_spacing: useNumPoints ? undefined : zone.x_spacing,
    y_spacing: useNumPoints ? undefined : zone.y_spacing,
    z_spacing: useNumPoints ? undefined : zone.z_spacing,
    offset: zone.offset ?? true,
    // Plane calculation options
    calc_mode: zone.calc_mode,
    ref_surface: zone.ref_surface ?? 'xy',
    direction: wall ? undefined : zone.direction,
    horiz: zone.horiz,
    vert: zone.vert,
    use_normal: zone.use_normal,
    fov_vert: zone.fov_vert,
    fov_horiz: zone.fov_horiz,
    view_direction: zone.view_direction,
    view_target: zone.view_target,
    // Display
    display_mode: zone.display_mode ?? 'heatmap',
  };
}

// Sync functions - executed by the sync queue's executors (see createProjectStore).
// Errors propagate to the queue's onError (retried on 423, else reported).


// ============================================================
// Lamp Info Cache — prefetch lamp info on file upload
// ============================================================

const lampInfoCache = new Map<string, { data: SessionLampInfoResponse; theme: string }>();

// Generation counter per lamp — prevents slow prefetches from overwriting
// newer data (e.g. IES prefetch completing after spectrum upload clears cache).
const prefetchGeneration = new Map<string, number>();

async function prefetchLampInfo(lampId: string) {
  const gen = (prefetchGeneration.get(lampId) ?? 0) + 1;
  prefetchGeneration.set(lampId, gen);
  try {
    const currentTheme = get(theme) as 'light' | 'dark';
    // Fetch base info first so cache has partial data ASAP
    const info = await getSessionLampInfo(lampId);
    if (prefetchGeneration.get(lampId) !== gen) return;
    // Merge with existing cache to preserve plot data (e.g. photometric plots
    // that are still valid after a spectrum-only upload).
    // Clear stale plot fields when capabilities change (e.g. lamp type switch).
    const existing = lampInfoCache.get(lampId);
    let merged: SessionLampInfoResponse;
    if (existing && existing.theme === currentTheme) {
      merged = { ...existing.data, ...info };
      // If spectrum was removed, clear stale spectrum plot data
      if (!info.has_spectrum) {
        merged.spectrum_plot_base64 = null;
        merged.spectrum_linear_plot_base64 = null;
        merged.spectrum_log_plot_base64 = null;
        merged.spectrum_plot_hires_base64 = null;
        merged.spectrum_linear_plot_hires_base64 = null;
        merged.spectrum_log_plot_hires_base64 = null;
      }
      // If IES was removed, clear stale photometric plot data
      if (!info.has_ies) {
        merged.photometric_plot_base64 = null;
        merged.photometric_plot_hires_base64 = null;
      }
    } else {
      merged = info;
    }
    lampInfoCache.set(lampId, { data: merged, theme: currentTheme });

    // Fetch lo-res plots only (fast). Hi-res is fetched on-demand by the modal
    // when the user clicks to open the lightbox.
    if (info.has_ies || info.has_spectrum) {
      try {
        const plots = await getSessionLampPlots(lampId, 'log', currentTheme, 100, false);
        if (prefetchGeneration.get(lampId) === gen) {
          const withPlots: SessionLampInfoResponse = { ...merged, ...plots };
          lampInfoCache.set(lampId, { data: withPlots, theme: currentTheme });
        }
      } catch (e) {
        // Non-critical — modal will fetch plots on its own
        console.warn('[session] Failed to prefetch lamp plots for', lampId, e);
      }
    }
  } catch (e) {
    // Non-critical — the modal will fetch on open if cache misses
    console.warn('[session] Failed to prefetch lamp info for', lampId, e);
  }
}

function getLampInfoCache(lampId: string, theme: string): SessionLampInfoResponse | null {
  const cached = lampInfoCache.get(lampId);
  if (cached && cached.theme === theme) return cached.data;
  return null;
}

function clearLampInfoCache(lampId: string) {
  lampInfoCache.delete(lampId);
  // Bump generation so any in-flight prefetch for this lamp is discarded
  prefetchGeneration.set(lampId, (prefetchGeneration.get(lampId) ?? 0) + 1);
}

/**
 * Invalidate only spectrum-related fields in the cache, preserving photometric
 * data that doesn't change when a spectrum file is uploaded.
 */
function invalidateSpectrumCache(lampId: string) {
  const cached = lampInfoCache.get(lampId);
  if (cached) {
    const { data, theme: cachedTheme } = cached;
    lampInfoCache.set(lampId, {
      theme: cachedTheme,
      data: {
        ...data,
        has_spectrum: true,  // we know a spectrum was just uploaded
        spectrum_plot_base64: undefined as unknown as null,
        spectrum_linear_plot_base64: undefined as unknown as null,
        spectrum_log_plot_base64: undefined as unknown as null,
        spectrum_plot_hires_base64: undefined as unknown as null,
        spectrum_linear_plot_hires_base64: undefined as unknown as null,
        spectrum_log_plot_hires_base64: undefined as unknown as null,
      },
    });
  }
  // Bump generation so any in-flight prefetch for this lamp is discarded
  prefetchGeneration.set(lampId, (prefetchGeneration.get(lampId) ?? 0) + 1);
}

// Properties that affect TLVs/plots — only clear lamp info cache when these actually change
const INFO_AFFECTING_KEYS = ['lamp_type', 'wavelength'] as const;

// Map a custom lamp definition's product fields onto the exact snake_case
// input shape of updateSessionLampAdvanced (PATCH /session/lamps/{id}).
// Only includes keys the definition actually sets; returns null when empty.
//
// A def's surface/housing dimensions are stored in `def.surface.units`
// (any LengthUnit, defaulting to meters), independent of the session's
// current unit system. The whole session (room, lamps, etc.) is stored in
// the session's active units (see api/api/v1/session_core.py set_session_units),
// so dimensions must be converted into `sessionUnits` before being sent —
// otherwise a feet-mode session applying a meters def mis-sizes the lamp by
// ~3.28x. AdvancedLampUpdate has no units field of its own;
// only the converted numbers are ever sent, never a unit-system change.
function advancedFieldsFromDef(
  def: CustomLampDef,
  sessionUnits: LengthUnit
): Partial<AdvancedLampUpdate> | null {
  const defUnits = toLengthUnit(def.surface?.units);
  const toSessionUnits = (v: number): number => convertLength(v, defUnits, sessionUnits);

  const adv: Partial<AdvancedLampUpdate> = {};
  if (def.scalingMethod != null && def.scalingValue != null) {
    adv.scaling_method = def.scalingMethod;
    adv.scaling_value = def.scalingValue;
  } else if (def.scalingFactor != null) {
    adv.scaling_method = 'factor';
    adv.scaling_value = def.scalingFactor;
  }
  if (def.intensityUnits != null) {
    adv.intensity_units = def.intensityUnits === 'mw/sr' ? 'mW/sr' : 'uW/cm2';
  }
  if (def.surface?.width != null) adv.source_width = toSessionUnits(def.surface.width);
  if (def.surface?.length != null) adv.source_length = toSessionUnits(def.surface.length);
  if (def.surface?.height != null) adv.source_depth = toSessionUnits(def.surface.height);
  if (def.housing?.width != null) adv.housing_width = toSessionUnits(def.housing.width);
  if (def.housing?.length != null) adv.housing_length = toSessionUnits(def.housing.length);
  if (def.housing?.height != null) adv.housing_height = toSessionUnits(def.housing.height);
  if (def.housing?.mountFace != null) adv.mount_face = def.housing.mountFace;
  if (def.housing?.roll != null) adv.housing_roll = def.housing.roll;
  if (def.housing?.offset != null) adv.emitter_offset = def.housing.offset.map(toSessionUnits) as EmitterOffset;
  if (def.sourceDensity != null) adv.source_density = def.sourceDensity;
  return Object.keys(adv).length > 0 ? adv : null;
}

// Build the updates patch that strips a lamp's photometry. Always clears the
// custom-lamp reference and (when present) queues backend IES/spectrum removal.
// When `clearPreset` is set, also blanks the built-in `preset_id` so a later
// auto-save can't re-send a preset keyword and reload photometry on the backend.
function photometryRemovalUpdates(lamp: LampInstance, clearPreset: boolean): Partial<LampInstance> {
  const updates: Partial<LampInstance> = {
    custom_lamp_id: undefined,
    // Explicitly cancel any pending upload. The sync queue coalesces same-lamp
    // updates by shallow-spreading partials (see syncQueue.mergeInto): if an
    // applyCustomLamp command (carrying these pending_* fields) is still
    // queued when this removal patch merges over it, the merged command would
    // otherwise keep the stale pending upload and re-send the old def's file
    // AFTER the removal runs. Setting these keys to `undefined` here means
    // the merge overwrites them, so the coalesced command can't resurrect a
    // superseded upload.
    pending_ies_file: undefined,
    pending_spectrum_file: undefined,
    pending_spectrum_column_index: undefined,
    pending_intensity_map_file: undefined,
    pending_advanced: undefined,
  };

  if (clearPreset) {
    updates.preset_id = '';
  }

  if (lamp.has_ies_file) {
    updates.pending_remove_ies = true;
    updates.has_ies_file = false;
    updates.ies_filename = undefined;
  }

  if (lamp.has_spectrum_file) {
    updates.pending_remove_spectrum = true;
    updates.has_spectrum_file = false;
    updates.wavelength_from_spectrum = false;
    updates.spectrum_filename = undefined;
  }

  return updates;
}

async function syncUpdateLamp(
  id: string,
  partial: Partial<LampInstance>,
  oldLamp: LampInstance | undefined,
  onIesUploaded?: (filename?: string, hasSpectrum?: boolean) => void,
  onIesUploadError?: () => void,
  onSpectrumUploaded?: (result?: { peak_wavelength?: number }) => void,
  onSpectrumUploadError?: () => void,
  onLampUpdated?: (response: { aimx?: number; aimy?: number; aimz?: number; tilt?: number; orientation?: number; has_ies_file?: boolean }) => void,
  onIntensityMapUploaded?: () => void,
  onIntensityMapUploadError?: () => void,
  onAdvancedUpdated?: () => void,
  onAdvancedUpdateError?: () => void,
  onIesRemoved?: () => void,
  onSpectrumRemoved?: () => void
) {
  // Sync property updates FIRST (excluding file objects).
  // This must happen before file uploads because property updates that include
  // lamp_type may recreate the lamp on the backend.
  // A property-update failure is thrown so the queue can retry (423) or report it.
  // `custom_lamp_id` is frontend-only (never serialized to the backend) and the
  // pending_* fields are handled below, so all are stripped from the payload.
  // The stick state is frontend-only too.
  const {
    pending_ies_file, pending_spectrum_file, pending_spectrum_column_index, pending_intensity_map_file, pending_advanced, pending_remove_ies, pending_remove_spectrum, custom_lamp_id,
    stick_ceiling, ceiling_offset, stick_wall, wall_index, wall_t, wall_offset,
    ...updates
  } = partial;
  if (Object.keys(updates).length > 0) {
    // When info-affecting properties (lamp_type, wavelength) actually changed,
    // re-fetch lamp info in the background. This merges fresh TLVs over existing
    // cached plots rather than clearing the cache (which would cause a visible
    // loading flash in the modal).
    const infoChanged = oldLamp
      ? INFO_AFFECTING_KEYS.some(k => k in updates && updates[k] !== oldLamp[k])
      : true;
    const response = await updateSessionLamp(id, updates);
    // Skip a lamp with nothing to report (no wavelength, IES or spectrum):
    // the backend 400s /info for it, which the browser logs as an error.
    const newLamp = oldLamp ? { ...oldLamp, ...updates } : undefined;
    const hasInfo = !newLamp || lampHasInfoData(newLamp);
    if (infoChanged && hasInfo) {
      prefetchLampInfo(id);
    }
    applyStateHashes(response);
    // If backend returned computed values or state changes, notify the caller
    if (onLampUpdated && response) {
      onLampUpdated({
        aimx: response.aimx,
        aimy: response.aimy,
        aimz: response.aimz,
        tilt: response.tilt,
        orientation: response.orientation,
        has_ies_file: response.has_ies_file,
      });
    }
  }

  // Handle file REMOVALS after property sync but BEFORE any pending uploads, so
  // a detach immediately followed by a re-apply (both pending on the same lamp)
  // ends with the freshly uploaded files rather than a bare lamp. Removal
  // failures are handled locally (surfaced via syncErrors, not queue-retried).
  if (partial.pending_remove_ies) {
    clearLampInfoCache(id);
    try {
      const result = await removeSessionLampIes(id);
      applyStateHashes(result);
      fetchStateHashesDebounced();
      onIesRemoved?.();
    } catch (removeError) {
      console.error('[session] IES removal failed for lamp', id, removeError);
      syncErrors.add('Remove IES file', removeError);
      onIesRemoved?.();
    }
  }

  if (partial.pending_remove_spectrum) {
    invalidateSpectrumCache(id);
    try {
      const result = await removeSessionLampSpectrum(id);
      applyStateHashes(result);
      fetchStateHashesDebounced();
      onSpectrumRemoved?.();
    } catch (removeError) {
      console.error('[session] Spectrum removal failed for lamp', id, removeError);
      syncErrors.add('Remove spectrum file', removeError);
      onSpectrumRemoved?.();
    }
  }

  // Handle IES file upload AFTER property sync. Upload failures are handled
  // locally (not queue-retried) so a bad file doesn't wedge the command.
  if (partial.pending_ies_file) {
    // Clear cache eagerly so modal doesn't serve stale data while upload is in-flight
    clearLampInfoCache(id);
    try {
      const result = await uploadSessionLampIES(id, partial.pending_ies_file);
      if (result.success) {
        onIesUploaded?.(result.filename, result.has_spectrum);
        applyStateHashes(result);
        fetchStateHashesDebounced();
        prefetchLampInfo(id);
      }
    } catch (uploadError) {
      console.error('[session] IES upload failed for lamp', id, uploadError);
      syncErrors.add('Upload IES file', uploadError);
      // Clear pending state on error so user can retry
      onIesUploadError?.();
    }
  }

  // Handle spectrum file upload AFTER property sync
  if (partial.pending_spectrum_file) {
    // Invalidate only spectrum fields — photometric data is unaffected by spectrum upload
    invalidateSpectrumCache(id);
    try {
      const result = await uploadSessionLampSpectrum(id, partial.pending_spectrum_file, false, partial.pending_spectrum_column_index ?? 0);
      if (result.success) {
        onSpectrumUploaded?.(result);
        applyStateHashes(result);
        fetchStateHashesDebounced();
        prefetchLampInfo(id);
      }
    } catch (uploadError) {
      console.error('[session] Spectrum upload failed for lamp', id, uploadError);
      syncErrors.add('Upload spectrum file', uploadError);
      onSpectrumUploadError?.();
    }
  }

  // Handle intensity map upload AFTER IES/spectrum uploads
  if (partial.pending_intensity_map_file) {
    try {
      const result = await uploadSessionLampIntensityMap(id, partial.pending_intensity_map_file);
      if (result.success) {
        onIntensityMapUploaded?.();
        fetchStateHashesDebounced();
        prefetchLampInfo(id);
      }
    } catch (uploadError) {
      console.error('[session] Intensity map upload failed for lamp', id, uploadError);
      syncErrors.add('Upload intensity map', uploadError);
      onIntensityMapUploadError?.();
    }
  }

  // Handle advanced settings AFTER file uploads — load_ies recomputes surface
  // dimensions from the IES photometry, so applying advanced (def-specified)
  // dimensions first would let a later IES upload clobber them.
  if (partial.pending_advanced) {
    try {
      const result = await updateSessionLampAdvanced(id, partial.pending_advanced);
      applyStateHashes(result);
      onAdvancedUpdated?.();
    } catch (advancedError) {
      console.error('[session] Advanced settings update failed for lamp', id, advancedError);
      syncErrors.add('Update lamp advanced settings', advancedError);
      onAdvancedUpdateError?.();
    }
  }
}



/** Create a default project with the user's saved settings applied. */
function defaultProjectFromSettings(): Project {
  const settings = get(userSettings);
  // Switch display units to the user's default for new rooms
  if (settings.defaultUnits !== settings.units) {
    userSettings.update(s => ({ ...s, units: s.defaultUnits }));
  }
  return defaultProject(settingsToRoomOverrides(settings));
}

/**
 * Load project from sessionStorage.
 *
 * Behavior:
 * - Persists while tab is open (survives backend session timeout)
 * - Clears on page refresh (F5) for fresh start
 * - Clears on tab close (sessionStorage is per-tab)
 */
/** A new project: the user's defaults, with the standard zones showing. Loads never use this. */
function newProject(): Project {
  return initializeStandardZones(defaultProjectFromSettings());
}

/** ``hidden`` with ``id`` added or removed; undefined once nothing is hidden. */
function hiddenWith(hidden: HiddenItems | undefined, kind: keyof HiddenItems, id: string, isHidden: boolean): HiddenItems | undefined {
  const next = { lamps: [], zones: [], objects: [], ...hidden };
  next[kind] = next[kind].filter((x) => x !== id);
  if (isHidden) next[kind].push(id);
  return next.lamps.length || next.zones.length || next.objects.length ? next : undefined;
}

function loadFromStorage(): Project {
  if (!browser) return newProject();

  // Detect page reload (F5) - clear ALL storage for fresh start
  const navEntry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
  if (navEntry?.type === 'reload') {
    console.log('[illuminate] Page reload detected, clearing session storage');
    sessionStorage.removeItem(STORAGE_KEY);
    floorplanImage.clear();
    clearSession(); // Also clear session credentials to avoid stale auth on reload
    return newProject();
  }

  // Try to restore from sessionStorage
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      // Basic shape validation - ensure essential properties exist
      if (!parsed || typeof parsed !== 'object' || !parsed.room || !Array.isArray(parsed.lamps) || !Array.isArray(parsed.zones)) {
        console.warn('[illuminate] Invalid project shape in sessionStorage, using default');
        sessionStorage.removeItem(STORAGE_KEY);
        return newProject();
      }
      console.log('[illuminate] Restored project from sessionStorage');
      restoredFromStorage = true;
      // Migrate old short standard names to canonical labels
      const stdMigration: Record<string, string> = {
        'ACGIH': 'ANSI IES RP 27.1-22 (ACGIH Limits)',
        'ACGIH-UL8802': 'UL8802 (ACGIH Limits)',
        'ICNIRP': 'IEC 62471-6:2022 (ICNIRP Limits)',
      };
      if (parsed.room?.standard && stdMigration[parsed.room.standard]) {
        parsed.room.standard = stdMigration[parsed.room.standard];
      }
      // Projects stored before objects existed have no `objects` key
      if (!Array.isArray(parsed.objects)) parsed.objects = [];
      // A missing or malformed ceiling layout falls back to the defaults, alone
      parsed.ceilingLayout = parseCeilingLayout(parsed.ceilingLayout) ?? undefined;
      // Likewise a lamp's malformed stick state drops alone, keeping the lamp
      parsed.lamps = parsed.lamps.map((l: unknown) => (l && typeof l === 'object' ? withValidSticking(l) : l));
      // Labels: only those of structures in the project; a malformed set drops alone
      parsed.labels = parseLabels(parsed.labels, { objects: parsed.objects.filter((o: unknown) => !!o && typeof o === 'object') });
      // Ensure standard zones are present if useStandardZones is enabled
      return initializeStandardZones(parsed as Project);
    }
  } catch (e) {
    console.warn('[illuminate] Failed to restore from sessionStorage:', e);
    sessionStorage.removeItem(STORAGE_KEY);
  }

  return newProject();
}

// Convert backend SessionZoneState to frontend CalcZone format
export function convertSessionZoneState(state: SessionZoneState, outline: [number, number][]): CalcZone {
  const base: CalcZone = {
    id: state.id ?? undefined,
    name: state.name ?? undefined,
    type: state.type ?? undefined,
    enabled: state.enabled ?? undefined,
    isStandard: state.is_standard ?? false,
    dose: state.dose ?? false,
    hours: state.hours ?? 8,
    minutes: state.minutes ?? 0,
    seconds: state.seconds ?? 0,
    offset: state.offset ?? true,
    num_x: state.num_x ?? undefined,
    num_y: state.num_y ?? undefined,
    x_spacing: state.x_spacing ?? undefined,
    y_spacing: state.y_spacing ?? undefined,
    display_mode: (state.display_mode as CalcZone['display_mode']) ?? 'heatmap',
  };

  if (state.type === 'volume') {
    return {
      ...base,
      num_z: state.num_z ?? undefined,
      z_spacing: state.z_spacing ?? undefined,
      x_min: state.x_min ?? undefined,
      x_max: state.x_max ?? undefined,
      y_min: state.y_min ?? undefined,
      y_max: state.y_max ?? undefined,
      z_min: state.z_min ?? undefined,
      z_max: state.z_max ?? undefined,
      vertices: outlineOf(state.vertices),
    };
  }
  if (state.type === 'point') {
    return {
      ...base,
      x: state.x ?? undefined,
      y: state.y ?? undefined,
      z: state.z ?? undefined,
      aim_x: state.aim_x ?? undefined,
      aim_y: state.aim_y ?? undefined,
      aim_z: state.aim_z ?? undefined,
      calc_mode: (state.calc_mode as CalcZone['calc_mode']) ?? 'planar_normal',
      horiz: state.horiz ?? undefined,
      vert: state.vert ?? undefined,
      use_normal: state.use_normal ?? undefined,
      fov_vert: state.fov_vert ?? undefined,
      fov_horiz: state.fov_horiz ?? undefined,
    };
  }
  return {
    ...base,
    height: state.height ?? undefined,
    calc_mode: (state.calc_mode as CalcZone['calc_mode']),
    x1: state.x1 ?? undefined,
    x2: state.x2 ?? undefined,
    y1: state.y1 ?? undefined,
    y2: state.y2 ?? undefined,
    horiz: state.horiz ?? undefined,
    vert: state.vert ?? undefined,
    use_normal: state.use_normal ?? undefined,
    fov_vert: state.fov_vert ?? undefined,
    fov_horiz: state.fov_horiz ?? undefined,
    view_direction: (state.view_direction ?? undefined) as CalcZone['view_direction'],
    view_target: (state.view_target ?? undefined) as CalcZone['view_target'],
    direction: state.direction ?? 1,
    ref_surface: (state.ref_surface as 'xy' | 'xz' | 'yz') ?? 'xy',
    // Normalize null -> undefined so the render-layer `!= null` / `!== undefined`
    // guards fall through to the direction-based fallback. GET /session/zones
    // does not compute v_positive_direction, so it arrives as null here.
    v_positive_direction: state.v_positive_direction ?? undefined,
    // A wall plane's vertices are (along, up) pairs, not a footprint
    vertices: state.wall ? undefined : outlineOf(state.vertices),
    ...wallFieldsOf(state, outline),
  };
}

/** A backend outline as frontend corners (null for a plain rectangle). */
function outlineOf(vertices: number[][] | null | undefined): [number, number][] | undefined {
  return vertices && vertices.length >= 3 ? vertices.map(([x, y]) => [x, y] as [number, number]) : undefined;
}

// Minimal placeholders for standard zones before the backend responds.
// These contain just enough info for the UI to render zone list items and 3D wireframes.
// The backend (via guv_calcs) is the authority for heights, spacing, and directionality.
function getStandardZonePlaceholders(room: RoomConfig): CalcZone[] {
  return [
    {
      id: 'WholeRoomFluence',
      name: 'Whole Room Fluence',
      type: 'volume',
      enabled: true,
      isStandard: true,
      dose: false,
      x_min: 0, x_max: room.x,
      y_min: 0, y_max: room.y,
      z_min: 0, z_max: room.z,
      resolution_mode: 'num_points',
      num_x: 25, num_y: 25, num_z: 25,
      offset: true,
      // guv_calcs creates this zone with display_mode "none"; the app wants it
      // drawn (isosurface by default), so send the volume display default along.
      display_mode: get(userSettings).volumeDisplayMode,
    },
    {
      id: 'EyeLimits',
      name: 'Eye Dose (8 Hours)',
      type: 'plane',
      enabled: true,
      isStandard: true,
      dose: true,
      hours: 8,
      resolution_mode: 'num_points',
      x1: 0, x2: room.x,
      y1: 0, y2: room.y,
      ref_surface: 'xy',
      offset: true,
    },
    {
      id: 'SkinLimits',
      name: 'Skin Dose (8 Hours)',
      type: 'plane',
      enabled: true,
      isStandard: true,
      dose: true,
      hours: 8,
      resolution_mode: 'num_points',
      x1: 0, x2: room.x,
      y1: 0, y2: room.y,
      ref_surface: 'xy',
      offset: true,
    },
  ];
}

// Initialize project with standard zones if enabled, and migrate old projects
function initializeStandardZones(project: Project): Project {
  const d = ROOM_DEFAULTS;

  // Handle projects from before useStandardZones was added
  if (project.room.useStandardZones === undefined) {
    project.room.useStandardZones = d.useStandardZones;
  }

  // Migrate projects from before polygon rooms (shape/vertices added in v0.4)
  if (project.room.shape !== 'polygon' && project.room.shape !== 'rectangle') {
    project.room.shape = 'rectangle';
  }
  if (project.room.shape === 'rectangle') {
    delete project.room.vertices;
  }

  // Migrate projects without reflectances (added in v2)
  if (!project.room.reflectances) {
    project.room.reflectances = uniformReflectances(d.reflectance, project.room);
  }

  // Migrate projects without air quality settings
  if (project.room.air_changes === undefined) {
    project.room.air_changes = d.air_changes;
  }
  if (project.room.ozone_decay_constant === undefined) {
    project.room.ozone_decay_constant = d.ozone_decay_constant;
  }

  // Migrate projects without reflectance spacing settings
  if (!project.room.reflectance_spacings) {
    project.room.reflectance_spacings = defaultSurfaceSpacings();
  }
  if (!project.room.reflectance_num_points) {
    project.room.reflectance_num_points = defaultSurfaceNumPoints();
  }
  if (!project.room.reflectance_resolution_mode) {
    project.room.reflectance_resolution_mode = d.reflectance_resolution_mode;
  }
  if (project.room.reflectance_max_num_passes === undefined) {
    project.room.reflectance_max_num_passes = d.reflectance_max_num_passes;
  }
  if (project.room.reflectance_threshold === undefined) {
    project.room.reflectance_threshold = d.reflectance_threshold;
  }

  // Add standard zones if enabled and not already present
  // Uses fallback for initial sync load; backend fetch happens later via refreshStandardZones
  if (project.room.useStandardZones) {
    const hasStandardZones = project.zones.some(z => z.isStandard);
    if (!hasStandardZones) {
      project.zones = [...project.zones, ...getStandardZonePlaceholders(project.room)];
    }
  }

  return project;
}

/**
 * Save project to sessionStorage.
 * Called automatically on state changes via debounced autosave.
 */
function saveToStorage(project: Project) {
  if (!browser) return;

  try {
    // Strip large values arrays to stay within sessionStorage quota.
    // Values are only needed for plot modals and 3D display (in-memory),
    // and sessionStorage is cleared on refresh anyway.
    const toSave = project.results
      ? {
          ...project,
          results: {
            ...project.results,
            zones: Object.fromEntries(
              Object.entries(project.results.zones).map(([id, z]) => [id, { ...z, values: undefined }])
            )
          }
        }
      : project;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
  } catch (e) {
    console.warn('[illuminate] Failed to save to sessionStorage:', e);
  }
}

/** Convert current user settings to room overrides for defaultProject/defaultRoom */
function settingsToRoomOverrides(s: UserSettings): RoomOverrides {
  return {
    x: s.roomX,
    y: s.roomY,
    z: s.roomZ,
    standard: s.standard,
    reflectance: s.reflectance,
    air_changes: s.airChanges,
    enable_reflectance: s.enableReflectance,
    useStandardZones: s.useStandardZones,
    colormap: s.colormap,
    precision: s.precision,
    showDimensions: s.showDimensions,
    showGrid: s.showGrid,
    showFloorPlanImage: s.showFloorPlanImage,
    showPhotometricWebs: s.showPhotometricWebs,
    showXYZMarker: s.showXYZMarker,
    showLampLabels: s.showLampLabels,
    showCalcPointLabels: s.showCalcPointLabels,
    globalHeatmapNormalization: s.globalHeatmapNormalization,
  };
}

function createProjectStore() {
  const initial = loadFromStorage();
  const { subscribe, set, update } = writable<Project>(initial);

  let saveTimeout: ReturnType<typeof setTimeout>;

  // Ids already handed out but not yet visible in the store, because their
  // create request is still in flight. This is an ALLOCATOR, not a cache: the
  // fact "lamp-3 is taken" lives nowhere else until the response lands, so it
  // must NOT be cleared by the init/reinit/load protocol (pause →
  // markReplayBoundary → snapshot → clearPending → resume). Entries are removed
  // only by the `finally` in mintEntityId that owns them.
  //
  // Without this, two adds issued before the first response returns would both
  // derive their id from the same store state, mint the same id, and the second
  // would 409. (Redundant if optimistic UI ever lands, since the store would
  // then cover in-flight entities itself.)
  const reservedEntityIds = new Set<string>();

  /**
   * Mint a fresh entity id, reserve it for the duration of `run`, and release
   * it once the request settles (successfully or not).
   */
  async function mintEntityId<T>(
    prefix: 'zone' | 'lamp' | 'object',
    run: (id: string) => Promise<T>
  ): Promise<T> {
    const current = get({ subscribe });
    const inUse = prefix === 'zone'
      ? current.zones.map((z) => z.id)
      : prefix === 'lamp'
        ? current.lamps.map((l) => l.id)
        : current.objects.map((o) => o.id);
    const id = nextEntityId([...inUse, ...reservedEntityIds], prefix);
    reservedEntityIds.add(id);
    try {
      return await run(id);
    } finally {
      reservedEntityIds.delete(id);
    }
  }

  // Apply backend-returned (echo) zone values as a plain store write. Sync only
  // fires from explicit enqueue calls, so an echo write can never trigger re-sync.
  function applyZoneServerValues(id: string, values: Partial<CalcZone>) {
    update((p) => ({
      ...p,
      zones: p.zones.map((z) => (z.id === id ? { ...z, ...values } : z))
    }));
  }

  // Apply backend-returned (echo) object state as a plain store write.
  function applyObjectServerValues(id: string, values: Partial<SceneObject>) {
    update((p) => ({
      ...p,
      objects: p.objects.map((o) => (o.id === id ? { ...o, ...values } : o))
    }));
  }

  // Apply a lamp update as a plain, local-only store write (marks the project
  // dirty/autosaved but never enqueues sync). Used for post-load custom-lamp
  // re-linking, where the backend already has the lamp and its files — only
  // the frontend's `custom_lamp_id` needs to catch up.
  function updateLampLocal(id: string, values: Partial<LampInstance>) {
    updateWithTimestamp((p) => ({
      ...p,
      lamps: p.lamps.map((l) => (l.id === id ? { ...l, ...values } : l))
    }));
  }

  // Evict a zone's cached results (e.g. after a type change recreates the zone
  // under the same id — its old results no longer apply).
  function evictZoneResults(id: string) {
    update((p) => {
      if (!p.results?.zones || !p.results.zones[id]) return p;
      const { [id]: _, ...remainingZones } = p.results.zones;
      return { ...p, results: { ...p.results, zones: remainingZones } };
    });
  }

  function scheduleAutosave() {
    if (!browser) return;
    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      const current = get({ subscribe });
      saveToStorage(current);
    }, AUTOSAVE_DELAY_MS);
  }

  /** ``settings`` without ``id``'s entry; undefined once none are left. */
  function withoutPlotSettings(settings: Record<string, ZonePlotSettings> | undefined, id: string): Record<string, ZonePlotSettings> | undefined {
    if (!settings || !(id in settings)) return settings;
    const { [id]: _, ...rest } = settings;
    return Object.keys(rest).length ? rest : undefined;
  }

  /** ``hidden`` with ``id`` added or removed; undefined once nothing is hidden. */
  function withHidden(hidden: HiddenItems | undefined, kind: keyof HiddenItems, id: string, isHidden: boolean): HiddenItems | undefined {
    return hiddenWith(hidden, kind, id, isHidden);
  }

  /**
   * What a zone update sends to the backend. The backend fills an omitted
   * exposure field from its own value, so a time change always carries all
   * three; an all-zero time isn't a valid exposure, so it stays local (the
   * editor flags it) until the time is valid again.
   */
  function zoneSyncPartial(id: string, partial: Partial<CalcZone>): Partial<CalcZone> {
    if (!('hours' in partial || 'minutes' in partial || 'seconds' in partial)) return partial;
    const { hours: _h, minutes: _m, seconds: _s, ...rest } = partial;
    const zone = get({ subscribe }).zones.find((z) => z.id === id);
    const hours = zone?.hours ?? 8;
    const minutes = zone?.minutes ?? 0;
    const seconds = zone?.seconds ?? 0;
    return hours + minutes + seconds > 0 ? { ...rest, hours, minutes, seconds } : rest;
  }

  function updateWithTimestamp(fn: (p: Project) => Project) {
    update((p) => {
      const updated = fn(p);
      updated.lastModified = new Date().toISOString();
      return updated;
    });
    scheduleAutosave();
  }

  // ============================================================
  // Sync command queue — serializes all backend update/delete sync so rapid
  // edits to the same lamp/zone can't race or arrive out of order, and
  // transient 423 ("session busy") responses retry instead of surfacing.
  // Adds and copies stay direct-await (they're awaited by callers).
  // ============================================================

  // Per-lamp side channel for the lamp-update executor. updateLamp captures the
  // old-lamp snapshot + the response callbacks here; the executor reads and
  // clears them when the command runs. Keyed by lamp id (not the command
  // object) because the queue swaps in a new command object when it coalesces
  // same-id updates. Coalesce is last-write-wins for these extras — safe
  // because the callbacks are id-keyed idempotent echo writes (see report).
  interface LampUpdateExtras {
    oldLamp: LampInstance | undefined;
    onIesUploaded?: (filename?: string, hasSpectrum?: boolean) => void;
    onIesUploadError?: () => void;
    onSpectrumUploaded?: (result?: { peak_wavelength?: number }) => void;
    onSpectrumUploadError?: () => void;
    onLampUpdated?: (response: { aimx?: number; aimy?: number; aimz?: number; tilt?: number; orientation?: number; has_ies_file?: boolean }) => void;
    onIntensityMapUploaded?: () => void;
    onIntensityMapUploadError?: () => void;
    onAdvancedUpdated?: () => void;
    onAdvancedUpdateError?: () => void;
    onIesRemoved?: () => void;
    onSpectrumRemoved?: () => void;
  }
  const lampUpdateExtras = new Map<string, LampUpdateExtras>();

  function syncOperationLabel(kind: SyncCommand['kind']): string {
    switch (kind) {
      case 'room-update': return 'Update room';
      case 'lamp-update': return 'Update lamp';
      case 'lamp-delete': return 'Delete lamp';
      case 'zone-update':
      case 'zone-type-change': return 'Update zone';
      case 'zone-delete': return 'Delete zone';
      case 'object-update': return 'Update object';
      case 'object-delete': return 'Delete object';
    }
  }

  /**
   * Re-key a reflectance record onto a new surface id list: floor/ceiling by
   * name, walls by edge index; walls beyond the old count get the most common
   * old wall value (or the project default when there were none).
   */
  function carryReflectances(prev: SurfaceReflectances, newIds: string[]): SurfaceReflectances {
    const oldWallValues = Object.entries(prev)
      .filter(([k]) => !FLOOR_CEILING_IDS.includes(k))
      .map(([, v]) => v);
    let fill: number = ROOM_DEFAULTS.reflectance;
    if (oldWallValues.length > 0) {
      const counts = new Map<number, number>();
      for (const v of oldWallValues) counts.set(v, (counts.get(v) ?? 0) + 1);
      fill = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    const out: SurfaceReflectances = {};
    let wallIndex = 0;
    for (const id of newIds) {
      if (FLOOR_CEILING_IDS.includes(id)) {
        out[id] = prev[id] ?? ROOM_DEFAULTS.reflectance;
      } else {
        out[id] = oldWallValues[wallIndex] ?? fill;
        wallIndex += 1;
      }
    }
    return out;
  }

  /**
   * Adopt the backend's room geometry echo. Reflectance values, spacings and
   * point counts are always taken (they're keyed by the backend's wall ids and
   * carried across shape changes by edge index). The outline (shape, vertices,
   * extents) is only adopted when `outline` is set.
   */
  function applyRoomGeometryEcho(geometry: RoomGeometry, opts: { outline: boolean }) {
    updateWithTimestamp((p) => {
      const reflectance_spacings: SurfaceSpacings = Object.fromEntries(
        Object.entries(geometry.reflectance_spacings).map(([k, v]) => [k, { x: v.x, y: v.y }])
      );
      const reflectance_num_points: SurfaceNumPointsAll = Object.fromEntries(
        Object.entries(geometry.reflectance_num_points).map(([k, v]) => [k, { x: v.x, y: v.y }])
      );
      const outline: Partial<RoomConfig> = opts.outline
        ? {
            x: geometry.x,
            y: geometry.y,
            z: geometry.z,
            shape: geometry.shape,
            vertices: geometry.shape === 'polygon'
              ? geometry.vertices.map(([vx, vy]) => [vx, vy] as [number, number])
              : undefined,
          }
        : {};
      return {
        ...p,
        room: {
          ...p.room,
          ...outline,
          reflectances: { ...geometry.reflectances },
          reflectance_spacings,
          reflectance_num_points,
        },
      };
    });
  }

  const syncQueue = createSyncQueue({
    executors: {
      // ← body of the former syncRoom(); only sends fields the backend cares about.
      'room-update': async (cmd) => {
        const partial = cmd.partial as Partial<RoomConfig>;
        const updates: Record<string, unknown> = {};
        // Floor plan: a shape/vertex change sends the whole outline (the backend
        // takes `polygon` XOR `x`/`y`); otherwise x/y/z pass through as before.
        const outlineChanged = partial.shape !== undefined || partial.vertices !== undefined;
        // The outline as sent: its echo is adopted only if the store still holds it
        const outlineKey = (r: RoomConfig) => JSON.stringify([r.shape, r.vertices ?? null, r.x, r.y]);
        const sentOutline = outlineChanged ? outlineKey(get(room)) : null;
        if (outlineChanged) {
          const current = get(room);
          if (isPolygonRoom(current)) {
            updates.polygon = current.vertices;
          } else {
            updates.x = current.x;
            updates.y = current.y;
          }
          // Carry wall reflectances across the rename by edge index (as the
          // backend does) and give any *new* wall the typical existing wall
          // value rather than guv_calcs' default of 0.
          if (partial.reflectances === undefined) {
            updates.reflectances = carryReflectances(current.reflectances, surfaceIdsFor(current));
          }
        } else {
          if (partial.x !== undefined) updates.x = partial.x;
          if (partial.y !== undefined) updates.y = partial.y;
        }
        if (partial.z !== undefined) updates.z = partial.z;
        if (partial.precision !== undefined) updates.precision = partial.precision;
        if (partial.standard !== undefined) updates.standard = partial.standard;
        if (partial.enable_reflectance !== undefined) updates.enable_reflectance = partial.enable_reflectance;
        if (partial.reflectances !== undefined) updates.reflectances = partial.reflectances;
        // When both spacings and num_points are present, only sync the active mode
        // (the other is a derived display value). Matches projectToSessionInit.
        const bothResolution = partial.reflectance_spacings !== undefined && partial.reflectance_num_points !== undefined;
        const currentMode = get(room).reflectance_resolution_mode;
        if (partial.reflectance_spacings !== undefined && !(bothResolution && currentMode === 'num_points')) {
          const flattened = flattenSpacings(partial.reflectance_spacings);
          updates.reflectance_x_spacings = flattened.reflectance_x_spacings;
          updates.reflectance_y_spacings = flattened.reflectance_y_spacings;
        }
        if (partial.reflectance_num_points !== undefined && !(bothResolution && currentMode === 'spacing')) {
          const flattened = flattenNumPoints(partial.reflectance_num_points);
          updates.reflectance_x_num_points = flattened.reflectance_x_num_points;
          updates.reflectance_y_num_points = flattened.reflectance_y_num_points;
        }
        if (partial.reflectance_max_num_passes !== undefined) updates.reflectance_max_num_passes = partial.reflectance_max_num_passes;
        if (partial.reflectance_threshold !== undefined) updates.reflectance_threshold = partial.reflectance_threshold;
        if (partial.air_changes !== undefined) updates.air_changes = partial.air_changes;
        if (partial.ozone_decay_constant !== undefined) updates.ozone_decay_constant = partial.ozone_decay_constant;
        if (partial.colormap !== undefined) updates.colormap = partial.colormap;

        if (Object.keys(updates).length > 0) {
          const geometryTouched = outlineChanged || updates.x !== undefined
            || updates.y !== undefined || updates.z !== undefined;
          try {
            const result = await updateSessionRoom(updates);
            applyStateHashes(result);
            // Echo application (plain store write): the backend is authoritative
            // for wall ids and the reflectance state it carried across a shape
            // change. The outline itself is only re-adopted when this command
            // changed it and no newer local edit has landed since (that edit is
            // queued behind this one and echoes for itself), so a stale echo
            // can't clobber it.
            const outlineCurrent = sentOutline !== null && outlineKey(get(room)) === sentOutline;
            if (result.room) applyRoomGeometryEcho(result.room, { outline: outlineCurrent });
          } catch (e) {
            // A rejected outline (e.g. edges cross) leaves the store ahead of the
            // backend. Re-sync from the backend's geometry so the two agree.
            if (geometryTouched) {
              try {
                const current = await updateSessionRoom({});
                if (current.room) applyRoomGeometryEcho(current.room, { outline: true });
              } catch { /* original error is reported below */ }
            }
            throw e;
          }
        }
      },
      // ← calls syncUpdateLamp(); extras carry oldLamp + response callbacks.
      'lamp-update': async (cmd) => {
        const extras = lampUpdateExtras.get(cmd.id);
        lampUpdateExtras.delete(cmd.id);
        await syncUpdateLamp(
          cmd.id,
          cmd.partial as Partial<LampInstance>,
          extras?.oldLamp,
          extras?.onIesUploaded,
          extras?.onIesUploadError,
          extras?.onSpectrumUploaded,
          extras?.onSpectrumUploadError,
          extras?.onLampUpdated,
          extras?.onIntensityMapUploaded,
          extras?.onIntensityMapUploadError,
          extras?.onAdvancedUpdated,
          extras?.onAdvancedUpdateError,
          extras?.onIesRemoved,
          extras?.onSpectrumRemoved,
        );
      },
      'lamp-delete': async (cmd) => {
        const result = await deleteSessionLamp(cmd.id);
        applyStateHashes(result);
      },
      // ← body of the former syncUpdateZone() non-type-change branch.
      'zone-update': async (cmd) => {
        // Wall planes are edited through `wall` only, built from the zone and room as they are now
        const zone = get({ subscribe }).zones.find((z) => z.id === cmd.id);
        const wall = zone ? wallBlockOf(zone, roomVertices(get({ subscribe }).room)) : undefined;
        const result = await syncZoneToBackend(cmd.id, cmd.partial as Partial<CalcZone>, wall);
        applyStateHashes(result.rawResponse);
        if (Object.keys(result.computedValues).length > 0) {
          applyZoneServerValues(cmd.id, result.computedValues);
        }
      },
      // ← body of the former syncUpdateZone() type-change branch. Delete + recreate
      // under the SAME id preserves identity; evict stale results; apply grid.
      'zone-type-change': async (cmd) => {
        const deleteResult = await deleteSessionZone(cmd.id);
        applyStateHashes(deleteResult);
        const addResult = await addSessionZone(cmd.snapshot as unknown as SessionZoneInput);
        applyStateHashes(addResult);
        if (addResult.zone_id !== cmd.id) {
          console.warn(`[session] backend zone id ${addResult.zone_id} != requested ${cmd.id} on type change`);
        }
        evictZoneResults(cmd.id);
        const computed: Partial<CalcZone> = {};
        if (addResult.num_x != null) computed.num_x = addResult.num_x;
        if (addResult.num_y != null) computed.num_y = addResult.num_y;
        if (addResult.num_z != null) computed.num_z = addResult.num_z;
        if (addResult.x_spacing != null) computed.x_spacing = addResult.x_spacing;
        if (addResult.y_spacing != null) computed.y_spacing = addResult.y_spacing;
        if (addResult.z_spacing != null) computed.z_spacing = addResult.z_spacing;
        if (Object.keys(computed).length > 0) {
          applyZoneServerValues(cmd.id, computed);
        }
      },
      'zone-delete': async (cmd) => {
        const result = await deleteSessionZone(cmd.id);
        applyStateHashes(result);
      },
      // The echo carries the authoritative state (e.g. an extrusion's bounding
      // width/length and vertices after a width-only change). It is applied as
      // a plain write, but only for fields the user has not edited since this
      // command was sent: the queued partials for this id are newer than the
      // echo and must win.
      'object-update': async (cmd) => {
        const result = await updateSessionObject(cmd.id, cmd.partial as Partial<SceneObject>);
        applyStateHashes(result);
        if (result.state) {
          const { id: _id, ...state } = sessionObjectStateToSceneObject(result.state);
          const skip = new Set(syncQueue.pendingPartialKeys('object-update', cmd.id));
          const echo: Partial<SceneObject> = {};
          for (const [k, v] of Object.entries(state)) {
            if (!skip.has(k)) (echo as Record<string, unknown>)[k] = v;
          }
          if (Object.keys(echo).length > 0) applyObjectServerValues(cmd.id, echo);
        }
      },
      'object-delete': async (cmd) => {
        const result = await deleteSessionObject(cmd.id);
        applyStateHashes(result);
      },
    },
    onError: (cmd, error) => {
      const op = syncOperationLabel(cmd.kind);
      // Unified budget handling for ALL kinds (room/lamp used to skip this).
      const budget = parseBudgetError(error);
      if (budget) {
        syncErrors.add(op, budget.message, 'warning');
      } else {
        syncErrors.add(op, error);
      }
    },
  });

  // The queue starts paused and drains only while the session is live.
  // initSession/reinitializeSession run the pause → markReplayBoundary →
  // snapshot → init → clearPending → resume protocol; a failed (re)init leaves
  // it paused so queued commands survive for the next attempt.
  syncQueue.pause();

  // ============================================================
  // Undo/redo. Store mutations a user makes record a scene snapshot first;
  // backend echoes, loads and replays never do. Follow-up work an edit kicks
  // off (nudge into bounds, standard-zone refresh) is tracked so undo can wait
  // for the scene to settle before capturing or diffing it.
  const followUps = new Set<Promise<unknown>>();
  function trackFollowUp(p: Promise<unknown>) {
    followUps.add(p);
    p.finally(() => followUps.delete(p)).catch(() => {});
  }
  async function waitIdle(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      if (_sessionInitialized) await syncQueue.drained();
      if (followUps.size === 0) return;
      await Promise.allSettled([...followUps]);
    }
  }
  function captureScene(): SceneSnapshot {
    const p = get({ subscribe });
    return { room: p.room, lamps: p.lamps, zones: p.zones, objects: p.objects, image: get(floorplanImage), ceiling: p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT, labels: p.labels?.objects ?? [] };
  }
  const history: History<SceneSnapshot> = createHistory<SceneSnapshot>({
    capture: captureScene,
    restore: async (target: SceneSnapshot): Promise<void> => { await store.restoreScene(target); },
    waitIdle,
    equals: sceneEquals,
  });
  function setCeiling(fn: (layout: CeilingLayout) => CeilingLayout) {
    updateWithTimestamp((p) => ({ ...p, ceilingLayout: fn(p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT) }));
  }
  /** How far apart (project units) two wall positions may be and still match: 0.1 mm, above backend rounding. */
  function stickTolerance(): number {
    return fromMeters(1e-4, get(userSettings).units);
  }
  /** Record an undo step for a field update, unless it changes nothing. */
  function recordUpdate<T extends object>(label: string, kind: string, id: string, current: T | undefined, partial: Partial<T>, ignore: readonly string[] = []) {
    if (!partialChanges(current, partial, ignore)) return;
    history.record(label, `${kind}:${id}:${Object.keys(partial).sort().join(',')}`);
  }

  const store = {
    subscribe,

    /** Undo/redo over scene edits (room, lamps, zones, obstacles, floor-plan image). */
    history,

    /** Resolve once queued sync and edit follow-ups (nudges, zone refreshes) have landed. */
    waitIdle,

    /**
     * Make the scene match a snapshot (undo/redo). The room goes first and is
     * allowed to settle, because an outline change nudges entities; entities
     * are then diffed against what the backend left and replayed through the
     * ordinary mutations, re-adding deleted ones under their original ids.
     */
    async restoreScene(target: SceneSnapshot) {
      const before = captureScene();
      if ((target.image?.id ?? null) !== (before.image?.id ?? null)) {
        if (target.image) floorplanImage.set(target.image);
        else floorplanImage.clear();
      }
      // The ceiling layout is frontend-only: put its content back, keep its eyes as they are
      const ceiling = target.ceiling;
      if (ceiling && !deepEqual(ceilingContent(ceiling), ceilingContent(before.ceiling ?? DEFAULT_CEILING_LAYOUT))) {
        update((p) => ({ ...p, ceilingLayout: withViewOf(ceiling, p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT) }));
      }
      const roomPartial = roomPartialFor(before.room, target.room);
      if (Object.keys(roomPartial).length > 0) {
        this.updateRoom(roomPartial);
        await waitIdle();
      }
      const now = captureScene();
      const run = async (what: string, fn: () => unknown) => {
        try { await fn(); } catch (e) { syncErrors.add(what, e); }
      };

      const objectDiff = diffEntities(now.objects, target.objects);
      for (const id of objectDiff.removes) this.removeObject(id);
      for (const { id, partial } of objectDiff.updates) this.updateObject(id, partial);
      for (const obj of objectDiff.adds) await run('Restore structure', () => restoreObject(obj));

      const lampDiff = diffEntities(now.lamps, target.lamps, LAMP_RUNTIME_KEYS);
      for (const id of lampDiff.removes) this.removeLamp(id);
      for (const { id, partial } of lampDiff.updates) this.updateLamp(id, partial);
      for (const lamp of lampDiff.adds) await run('Restore lamp', () => restoreLamp(lamp));

      const zoneDiff = diffEntities(userZones(now.zones), userZones(target.zones));
      for (const id of zoneDiff.removes) this.removeZone(id);
      // Undoing an orphan's re-bind is skipped: the backend has no geometry for the gone wall,
      // so the plane stays where it was re-bound, in the store as on the backend. A diff that
      // orphans a plane still on a wall applies only with a room change (a redo of the one that orphaned it).
      const roomChanged = Object.keys(roomPartial).length > 0;
      const skipped = new Set<string>();
      for (const { id, partial } of zoneDiff.updates) {
        const current = now.zones.find((z) => z.id === id);
        const offWall = !current?.surface || wallIndex(current.surface) == null;
        if (partial.wall_orphan === true && current && (offWall || !roomChanged)) {
          skipped.add(id);
          continue;
        }
        this.updateZone(id, partial);
      }
      // A restored outline renames walls (cardinal <-> wall_n), so wall planes the diff left alone resend theirs
      if (roomPartial.shape !== undefined || roomPartial.vertices !== undefined) {
        const updated = new Set(zoneDiff.updates.map((u) => u.id));
        for (const z of userZones(target.zones)) {
          if (z.surface && !z.wall_orphan && wallIndex(z.surface) != null && !updated.has(z.id) && !skipped.has(z.id) && now.zones.some((n) => n.id === z.id)) {
            // A whole-wall plane is sent the whole wall, not the backend's old outline
            this.updateZone(z.id, z.fit_room || !z.wall_vertices ? { surface: z.surface, wall_vertices: undefined } : { surface: z.surface });
          }
        }
      }
      for (const zone of zoneDiff.adds) await run('Restore zone', () => restoreZone(zone));

      // Re-added entities were appended; put everything back in its old order
      update((p) => ({
        ...p,
        lamps: orderLike(p.lamps, target.lamps),
        zones: orderLike(p.zones, target.zones),
        objects: orderLike(p.objects, target.objects),
      }));
      // Labels last, once deleted structures are back (frontend-only)
      if (target.labels && !sameLabels(target.labels, get({ subscribe }).labels?.objects)) {
        update((p) => ({ ...p, labels: parseLabels({ objects: target.labels }, p) }));
      }
      scheduleAutosave();
    },

    // Initialize backend session with current project state
    async initSession() {
      let resolveReady!: () => void;
      _sessionReadyPromise = new Promise<void>((r) => { resolveReady = r; });
      _sessionInitialized = false;

      // Queue replay protocol. Pause so no mutation races the (re)build, then mark
      // the replay boundary: the snapshot taken immediately below carries every
      // edit made so far, so those pre-boundary commands are redundant and get
      // dropped by clearPending() on success. Any edit enqueued AFTER this point
      // (e.g. the user tweaks room dimensions while init is in flight) is
      // post-boundary — it is NOT in the snapshot, survives clearPending(), and
      // drains in order once the queue resumes.
      syncQueue.pause();
      syncQueue.markReplayBoundary();

      // Snapshot AFTER the boundary mark so any later edit is post-boundary.
      const current = get({ subscribe });

      // Always create fresh credentials to avoid stale credential issues
      // (e.g., navigating away and back with browser back button)
      try {
        await apiCreateSession();
        console.log('[session] Created secure session with server-generated credentials');
      } catch (e) {
        // Fall back to client-generated session ID (for DEV_MODE or offline)
        // Always clear stale credentials first so we don't reuse an expired session
        console.warn('[session] Failed to create secure session, using client-generated ID:', e);
        clearSession();
        generateSessionId();
      }

      try {
        const result = await apiInitSession(projectToSessionInit(current));
        _sessionInitialized = result.success;
        _sessionLoadedFromFile = false; // Fresh session, not loaded from file

        if (result.success) {
          // The snapshot we just pushed supersedes every pre-boundary command;
          // drop them, then resume to drain any edits made while init was in
          // flight (post-boundary commands the snapshot didn't capture).
          syncQueue.clearPending();
          syncQueue.resume();
        }

        console.log('[session] Initialized:', result.message, `(${result.lamp_count} lamps, ${result.zone_count} zones)`);

        // Fetch initial state hashes from backend
        if (result.success) {
          fetchStateHashesDebounced();
        }

        // Refresh standard zones from backend to get correct heights for current standard
        if (result.success && current.room.useStandardZones) {
          this.refreshStandardZones();
        }

        // Re-upload custom files from the lamp library for lamps with file references
        if (result.success) {
          reuploadCustomFiles(current.lamps).catch((e) =>
            console.warn('[session] File re-upload failed during init:', e)
          );
        }

        return result;
      } catch (e) {
        console.error('[session] Failed to initialize:', e);
        _sessionInitialized = false;
        // Leave the queue PAUSED. Commands enqueued during this attempt stay
        // queued (nothing cleared, nothing resumed); the next successful init's
        // snapshot supersedes the pre-boundary ones and its resume drains the
        // rest. Resuming now would drain commands against a session that doesn't
        // exist on the backend.
        throw e;
      } finally {
        resolveReady();
      }
    },

    // Resolves once the initial session init has settled (success or failure).
    // Await before any operation that must not race init (e.g. loading a file).
    sessionReady(): Promise<void> {
      return _sessionReadyPromise ?? Promise.resolve();
    },

    // Reinitialize session after expiration
    // Called automatically when session timeout is detected
    async reinitializeSession() {
      console.log('[session] Reinitializing expired session...');
      _sessionInitialized = false;

      // Same replay protocol as initSession (see there for the full rationale).
      // Reinit is triggered from client.ts recovery while a command may be IN
      // FLIGHT — that in-flight command is not cleared by clearPending(); after
      // recovery it retries once (client.ts `_isRetry`) and lands on the fresh
      // session. Only pre-boundary QUEUED commands are superseded by the snapshot.
      syncQueue.pause();
      syncQueue.markReplayBoundary();

      // Snapshot AFTER the boundary mark so any later edit is post-boundary.
      const current = get({ subscribe });

      // Create new session credentials (old session expired on backend)
      try {
        await apiCreateSession();
        console.log('[session] Created new secure session for reinitialization');
      } catch (e) {
        // Fall back to client-generated session ID (for DEV_MODE)
        // Always clear stale credentials first so we don't reuse an expired session
        console.warn('[session] Failed to create secure session, using client-generated ID:', e);
        clearSession();
        generateSessionId();
      }

      try {
        const result = await apiInitSession(projectToSessionInit(current));
        _sessionInitialized = result.success;
        _sessionLoadedFromFile = false;

        if (result.success) {
          syncQueue.clearPending();
          syncQueue.resume();
        }

        console.log('[session] Reinitialized:', result.message, `(${result.lamp_count} lamps, ${result.zone_count} zones)`);

        // Fetch state hashes from backend
        if (result.success) {
          fetchStateHashesDebounced();
        }

        // Refresh standard zones from backend
        if (result.success && current.room.useStandardZones) {
          this.refreshStandardZones();
        }

        // Re-upload custom files from the lamp library (fixes file loss on session timeout)
        if (result.success) {
          reuploadCustomFiles(current.lamps).catch((e) =>
            console.warn('[session] File re-upload failed during reinit:', e)
          );
        }

        return result;
      } catch (e) {
        console.error('[session] Failed to reinitialize:', e);
        _sessionInitialized = false;
        // Leave the queue PAUSED on failure — commands stay queued for the next
        // successful reinit, whose snapshot supersedes the pre-boundary ones.
        syncErrors.add('Session reinitialize', e);
        throw e;
      }
    },

    // Check if session is initialized
    isSessionInitialized() {
      return _sessionInitialized;
    },

    // Check if session was loaded from a .guv file (has embedded IES data)
    isLoadedFromFile() {
      return _sessionLoadedFromFile;
    },

    // Change units — calls backend set_units() and batch-updates all coordinates
    async changeUnits(newUnits: LengthUnit) {
      if (!_sessionInitialized) return;
      const oldUnits = get(userSettings).units;
      if (newUnits === oldUnits) return;

      // Flush pending edits before converting — a retry-parked command landing
      // after the switch would write old-unit values. drained() resolves even
      // on terminal failure, which is fine here (failed commands are already
      // toasted; proceeding matches the pre-queue status quo).
      await syncQueue.drained();

      try {
        const response = await setSessionUnits(newUnits);
        if (!response.success) return;
        // Snapshots hold old-unit values; they can't be replayed after a switch
        history.clear();

        // Echo application: apply the backend's converted coordinates as a plain
        // store write. Sync fires only from explicit enqueue calls, so this can
        // never trigger a re-sync round-trip.
        {
          updateWithTimestamp((p) => {
            // Update room dimensions
            let newRoom: RoomConfig = {
              ...p.room,
              x: response.room.x,
              y: response.room.y,
              z: response.room.z,
              shape: response.room.shape,
              vertices: response.room.shape === 'polygon'
                ? response.room.vertices.map(([vx, vy]) => [vx, vy] as [number, number])
                : undefined,
              reflectances: { ...response.room.reflectances },
            };

            // Update lamp positions
            // The stick offsets are frontend-only, so they convert here
            const stickFactor = lengthFactor(oldUnits, newUnits);
            const newLamps = p.lamps.map(l => {
              const lamp = scaleLampSticking(l, stickFactor);
              const coords = response.lamps[lamp.id];
              if (!coords) return lamp;
              return {
                ...lamp,
                x: coords.x,
                y: coords.y,
                z: coords.z,
                aimx: coords.aimx,
                aimy: coords.aimy,
                aimz: coords.aimz,
                ...(coords.source_width != null && { source_width: coords.source_width }),
                ...(coords.source_length != null && { source_length: coords.source_length }),
                ...(coords.source_depth != null && { source_depth: coords.source_depth }),
                ...(coords.housing_width != null && { housing_width: coords.housing_width }),
                ...(coords.housing_length != null && { housing_length: coords.housing_length }),
                ...(coords.housing_height != null && { housing_height: coords.housing_height }),
                ...(coords.emitter_offset != null && { emitter_offset: coords.emitter_offset as EmitterOffset }),
              };
            });

            // Update zone bounds
            const newZones = p.zones.map(zone => {
              const coords = response.zones[zone.id];
              if (!coords) return zone;
              if (zone.type === 'plane' && zone.surface && wallIndex(zone.surface) != null) {
                // Wall planes keep their outline in wall coordinates: scale those here
                const f = lengthFactor(oldUnits, newUnits);
                return {
                  ...zone,
                  num_x: coords.num_x ?? zone.num_x,
                  num_y: coords.num_y ?? zone.num_y,
                  x_spacing: coords.x_spacing ?? zone.x_spacing,
                  y_spacing: coords.y_spacing ?? zone.y_spacing,
                  normal_offset: zone.normal_offset != null ? zone.normal_offset * f : undefined,
                  wall_vertices: zone.wall_vertices?.map(([a, u]) => [a * f, u * f] as [number, number]),
                };
              }
              if (zone.type === 'plane') {
                return {
                  ...zone,
                  height: coords.height ?? zone.height,
                  x1: coords.x1 ?? zone.x1,
                  x2: coords.x2 ?? zone.x2,
                  y1: coords.y1 ?? zone.y1,
                  y2: coords.y2 ?? zone.y2,
                  num_x: coords.num_x ?? zone.num_x,
                  num_y: coords.num_y ?? zone.num_y,
                  x_spacing: coords.x_spacing ?? zone.x_spacing,
                  y_spacing: coords.y_spacing ?? zone.y_spacing,
                  vertices: outlineOf(coords.vertices),
                };
              } else if (zone.type === 'point') {
                return {
                  ...zone,
                  x: coords.x ?? zone.x,
                  y: coords.y ?? zone.y,
                  z: coords.z ?? zone.z,
                  aim_x: coords.aim_x ?? zone.aim_x,
                  aim_y: coords.aim_y ?? zone.aim_y,
                  aim_z: coords.aim_z ?? zone.aim_z,
                };
              } else {
                return {
                  ...zone,
                  x_min: coords.x_min ?? zone.x_min,
                  x_max: coords.x_max ?? zone.x_max,
                  y_min: coords.y_min ?? zone.y_min,
                  y_max: coords.y_max ?? zone.y_max,
                  z_min: coords.z_min ?? zone.z_min,
                  z_max: coords.z_max ?? zone.z_max,
                  num_x: coords.num_x ?? zone.num_x,
                  num_y: coords.num_y ?? zone.num_y,
                  num_z: coords.num_z ?? zone.num_z,
                  x_spacing: coords.x_spacing ?? zone.x_spacing,
                  y_spacing: coords.y_spacing ?? zone.y_spacing,
                  z_spacing: coords.z_spacing ?? zone.z_spacing,
                  vertices: outlineOf(coords.vertices),
                };
              }
            });

            const objectCoords = response.objects ?? {};
            const newObjects = (p.objects ?? []).map(obj => {
              const coords = objectCoords[obj.id];
              if (!coords) return obj;
              return {
                ...obj,
                x: coords.x, y: coords.y, z: coords.z,
                width: coords.width, length: coords.length, height: coords.height,
                vertices: coords.vertices
                  ? coords.vertices.map(([vx, vy]) => [vx, vy] as [number, number])
                  : obj.vertices,
              };
            });

            // Update reflectance spacings and num_points if provided
            if (response.reflectance_spacings) {
              const spacings = response.reflectance_spacings;
              newRoom = {
                ...newRoom,
                reflectance_spacings: {
                  ...newRoom.reflectance_spacings,
                  ...Object.fromEntries(
                    Object.entries(spacings).map(([k, v]) => [k, { x: v.x, y: v.y }])
                  ),
                },
              };
            }
            if (response.reflectance_num_points) {
              const numPoints = response.reflectance_num_points;
              newRoom = {
                ...newRoom,
                reflectance_num_points: {
                  ...newRoom.reflectance_num_points,
                  ...Object.fromEntries(
                    Object.entries(numPoints).map(([k, v]) => [k, { x: v.x, y: v.y }])
                  ),
                },
              };
            }

            // Update dimensionSnapshots in results so 3D heatmaps stay visible
            // (the values grid hasn't changed, just the coordinate labels)
            let newResults = p.results;
            if (newResults?.zones) {
              const updatedZones: Record<string, typeof newResults.zones[string]> = {};
              for (const [zoneId, result] of Object.entries(newResults.zones)) {
                if (!result.dimensionSnapshot) {
                  updatedZones[zoneId] = result;
                  continue;
                }
                const coords = response.zones[zoneId];
                if (!coords) {
                  updatedZones[zoneId] = result;
                  continue;
                }
                const zone = newZones.find(z => z.id === zoneId);
                if (!zone) {
                  updatedZones[zoneId] = result;
                  continue;
                }
                let newSnapshot;
                if (zone.type === 'volume') {
                  newSnapshot = {
                    ...result.dimensionSnapshot,
                    x_min: coords.x_min ?? result.dimensionSnapshot.x_min,
                    x_max: coords.x_max ?? result.dimensionSnapshot.x_max,
                    y_min: coords.y_min ?? result.dimensionSnapshot.y_min,
                    y_max: coords.y_max ?? result.dimensionSnapshot.y_max,
                    z_min: coords.z_min ?? result.dimensionSnapshot.z_min,
                    z_max: coords.z_max ?? result.dimensionSnapshot.z_max,
                  };
                } else if (zone.type === 'point') {
                  newSnapshot = {
                    ...result.dimensionSnapshot,
                    x: coords.x ?? result.dimensionSnapshot.x,
                    y: coords.y ?? result.dimensionSnapshot.y,
                    z: coords.z ?? result.dimensionSnapshot.z,
                    aim_x: coords.aim_x ?? result.dimensionSnapshot.aim_x,
                    aim_y: coords.aim_y ?? result.dimensionSnapshot.aim_y,
                    aim_z: coords.aim_z ?? result.dimensionSnapshot.aim_z,
                  };
                } else {
                  newSnapshot = {
                    ...result.dimensionSnapshot,
                    x1: coords.x1 ?? result.dimensionSnapshot.x1,
                    x2: coords.x2 ?? result.dimensionSnapshot.x2,
                    y1: coords.y1 ?? result.dimensionSnapshot.y1,
                    y2: coords.y2 ?? result.dimensionSnapshot.y2,
                    height: coords.height ?? result.dimensionSnapshot.height,
                  };
                }
                updatedZones[zoneId] = { ...result, dimensionSnapshot: newSnapshot };
              }
              newResults = { ...newResults, zones: updatedZones };
            }

            // The ceiling layout is frontend-only, so it converts here
            const scaled = p.ceilingLayout ? scaleCeilingLayout(p.ceilingLayout, lengthFactor(oldUnits, newUnits)) : undefined;
            const ceilingLayout = scaled ? { ...scaled, offset: normalizeOffset(scaled.offset, newUnits) } : undefined;

            return { ...p, room: newRoom, lamps: newLamps, zones: newZones, objects: newObjects, results: newResults, ceilingLayout };
          });
        }

        // Update state hashes from the response — update both current and
        // lastCalculated so that a unit-only change doesn't trigger recalculation
        // (fluence values are unit-independent, so results remain valid)
        if (response.state_hashes) {
          stateHashes.update(h => ({
            ...h,
            current: response.state_hashes ?? null,
            // Preserve lastCalculated as-is if no calculation has happened yet
            lastCalculated: h.lastCalculated ? (response.state_hashes ?? null) : null,
          }));
        }

        // Update userSettings
        userSettings.update(s => ({ ...s, units: newUnits }));

        // A precision left at the old unit's default follows the new unit
        // (2 decimals in meters is 1 in centimeters, 0 in millimeters);
        // a precision the user chose is kept.
        const precision = get(room).precision;
        const nextPrecision = precisionAfterUnitChange(precision, oldUnits, newUnits);
        if (nextPrecision !== precision) this.updateRoom({ precision: nextPrecision });
      } catch (e) {
        console.error('[session] changeUnits failed:', e);
      }
    },

    // Reset to default project (using user settings for defaults)
    // Pass skipBackendSync: true when you plan to call initSession() yourself afterward
    reset({ skipBackendSync = false }: { skipBackendSync?: boolean } = {}) {
      const fresh = newProject();
      history.clear();
      set(fresh);
      floorplanImage.clear();
      _sessionLoadedFromFile = false;
      stateHashes.set({ current: null, lastCalculated: null });
      scheduleAutosave();
      // Reinitialize session with fresh state and refresh standard zones
      if (_sessionInitialized && !skipBackendSync) {
        apiInitSession(projectToSessionInit(fresh))
          .then(async () => {
            fetchStateHashesDebounced();
            if (fresh.room.useStandardZones) {
              await this.refreshStandardZones();
            }
          })
          .catch(async e => {
            if (isSessionExpiredError(e)) {
              console.log('[session] Session expired during reset, reinitializing...');
              try {
                await this.reinitializeSession();
              } catch (reinitError) {
                console.error('[session] Reinit after reset failed:', reinitError);
              }
            } else {
              console.warn('[session] Failed to reinit on reset:', e);
              syncErrors.add('Reset session', e);
            }
          });
      }
    },

    // Load from .guv file (legacy - direct project data)
    loadFromFile(data: Project) {
      const initialized = initializeStandardZones({ ...data, objects: data.objects ?? [] });
      history.clear();
      floorplanImage.clear();
      set(initialized);
      scheduleAutosave();
      // Reinitialize session with loaded state and refresh standard zones
      if (_sessionInitialized) {
        apiInitSession(projectToSessionInit(initialized))
          .then(async () => {
            if (initialized.room.useStandardZones) {
              await this.refreshStandardZones();
            }
          })
          .catch(async e => {
            if (isSessionExpiredError(e)) {
              console.log('[session] Session expired during load, reinitializing...');
              try {
                await this.reinitializeSession();
              } catch (reinitError) {
                console.error('[session] Reinit after load failed:', reinitError);
              }
            } else {
              console.warn('[session] Failed to reinit on load:', e);
              syncErrors.add('Load session', e);
            }
          });
      }
    },

    // Load from API response (after Project.load() on backend)
    // Called BEFORE the loadSession HTTP round-trip (see +page.svelte) so any
    // command still queued from the PREVIOUS project can't drain against the
    // freshly loaded session. Standard zones share ids across projects
    // (EyeLimits, SkinLimits, WholeRoomFluence), so a stale queued zone-update
    // would otherwise silently overwrite the loaded project's zone. Same replay
    // protocol as init: pause + mark the boundary; on success loadFromApiResponse
    // clears the pre-boundary commands and resumes, on failure abortLoad resumes
    // without clearing.
    beginLoad() {
      syncQueue.pause();
      syncQueue.markReplayBoundary();
    },

    // Load failed: unlike a failed init (where the backend session doesn't
    // exist), the pre-load session is still live and its queued commands are
    // still valid — resume WITHOUT clearing so they drain against it.
    abortLoad() {
      syncQueue.resume();
    },

    loadFromApiResponse(response: LoadSessionResponse, projectName?: string) {
      const d = ROOM_DEFAULTS;
      history.clear();

      // Convert loaded room to RoomConfig
      const loadedShape = response.room.shape === 'polygon' ? 'polygon' : 'rectangle';
      const loadedVertices = loadedShape === 'polygon' && response.room.vertices
        ? response.room.vertices.map(([vx, vy]) => [vx, vy] as [number, number])
        : undefined;
      const outline = { x: response.room.x, y: response.room.y, shape: loadedShape as RoomConfig['shape'], vertices: loadedVertices };
      const roomConfig: RoomConfig = {
        x: response.room.x,
        y: response.room.y,
        z: response.room.z,
        shape: outline.shape,
        vertices: loadedVertices,
        standard: response.room.standard as RoomConfig['standard'],
        precision: response.room.precision,
        enable_reflectance: response.room.enable_reflectance,
        // Backend surface ids are authoritative; fill any missing surface with the default
        reflectances: {
          ...uniformReflectances(d.reflectance, outline),
          ...(response.room.reflectances ?? {}),
        },
        // Reflectance resolution uses defaults (10x10 per surface);
        // actual values are fetched from backend when the modal is opened
        reflectance_spacings: defaultSurfaceSpacings(response.room.x, response.room.y, response.room.z, outline),
        reflectance_num_points: defaultSurfaceNumPoints(outline),
        reflectance_resolution_mode: d.reflectance_resolution_mode,
        reflectance_max_num_passes: d.reflectance_max_num_passes,
        reflectance_threshold: d.reflectance_threshold,
        air_changes: response.room.air_changes,
        ozone_decay_constant: response.room.ozone_decay_constant,
        colormap: response.room.colormap ?? d.colormap,
        useStandardZones: d.useStandardZones,
        showDimensions: d.showDimensions,
        showPhotometricWebs: d.showPhotometricWebs,
        showGrid: d.showGrid,
        showFloorPlanImage: d.showFloorPlanImage,
        showXYZMarker: d.showXYZMarker,
        showLampLabels: d.showLampLabels,
        showCalcPointLabels: d.showCalcPointLabels,
        globalHeatmapNormalization: d.globalHeatmapNormalization,
      };

      // Convert loaded lamps to LampInstance[]
      // Loaded lamps have embedded IES/photometry data even without a preset_id
      const lamps: LampInstance[] = response.lamps.map(lamp => ({
        id: lamp.id,
        lamp_type: lamp.lamp_type as 'krcl_222' | 'lp_254' | 'other',
        preset_id: lamp.preset_id ?? undefined,
        name: lamp.name ?? undefined,
        x: lamp.x,
        y: lamp.y,
        z: lamp.z,
        angle: lamp.angle ?? 0,
        aimx: lamp.aimx,
        aimy: lamp.aimy,
        aimz: lamp.aimz,
        scaling_factor: lamp.scaling_factor,
        enabled: lamp.enabled,
        has_ies_file: lamp.has_ies_file ?? true,
        has_spectrum_file: lamp.has_spectrum_file ?? false,
        photometric_axis: isPhotometricAxis(lamp.photometric_axis) ? lamp.photometric_axis : undefined,
        mount_face: (HOUSING_FACES as readonly string[]).includes(lamp.mount_face ?? '')
          ? (lamp.mount_face as HousingFaceToken) : undefined,
        housing_roll: (HOUSING_ROLLS as readonly number[]).includes(lamp.housing_roll ?? -1)
          ? (lamp.housing_roll as HousingRoll) : undefined,
        // the backend folds legacy depths into the offset; null = front face
        emitter_offset: (lamp.emitter_offset as EmitterOffset | null | undefined) ?? undefined,
      }));

      // Convert loaded zones to CalcZone[]
      const zones: CalcZone[] = response.zones.map(zone => ({
        id: zone.id,
        name: zone.name ?? undefined,
        type: zone.type as CalcZone['type'],
        enabled: zone.enabled,
        isStandard: zone.is_standard ?? false,
        resolution_mode: 'num_points' as const,
        num_x: zone.num_x ?? undefined,
        num_y: zone.num_y ?? undefined,
        num_z: zone.num_z ?? undefined,
        x_spacing: zone.x_spacing ?? undefined,
        y_spacing: zone.y_spacing ?? undefined,
        z_spacing: zone.z_spacing ?? undefined,
        offset: zone.offset ?? undefined,
        calc_mode: (zone.calc_mode ?? undefined) as CalcZone['calc_mode'],
        height: zone.height ?? undefined,
        x1: zone.x1 ?? undefined,
        x2: zone.x2 ?? undefined,
        y1: zone.y1 ?? undefined,
        y2: zone.y2 ?? undefined,
        ref_surface: (zone.ref_surface ?? undefined) as 'xy' | 'xz' | 'yz' | undefined,
        direction: zone.direction ?? undefined,
        horiz: zone.horiz ?? undefined,
        vert: zone.vert ?? undefined,
        fov_vert: zone.fov_vert ?? undefined,
        fov_horiz: zone.fov_horiz ?? undefined,
        view_direction: (zone.view_direction ?? undefined) as [number, number, number] | undefined,
        view_target: (zone.view_target ?? undefined) as [number, number, number] | undefined,
        v_positive_direction: zone.v_positive_direction ?? undefined,
        dose: zone.dose ?? undefined,
        hours: zone.hours ?? undefined,
        minutes: zone.minutes ?? undefined,
        seconds: zone.seconds ?? undefined,
        x_min: zone.x_min ?? undefined,
        x_max: zone.x_max ?? undefined,
        y_min: zone.y_min ?? undefined,
        y_max: zone.y_max ?? undefined,
        z_min: zone.z_min ?? undefined,
        z_max: zone.z_max ?? undefined,
        // Point-specific
        x: zone.x ?? undefined,
        y: zone.y ?? undefined,
        z: zone.z ?? undefined,
        aim_x: zone.aim_x ?? undefined,
        aim_y: zone.aim_y ?? undefined,
        aim_z: zone.aim_z ?? undefined,
        vertices: zone.wall ? undefined : outlineOf(zone.vertices),
        ...wallFieldsOf(zone, roomVertices(outline)),
        display_mode: (zone.display_mode ?? undefined) as CalcZone['display_mode'],
      }));

      const objects: SceneObject[] = (response.objects ?? []).map(sessionObjectStateToSceneObject);

      // Check if any standard zones were loaded and update room config
      const hasStandardZones = zones.some(z => z.isStandard);
      roomConfig.useStandardZones = hasStandardZones;

      // Create the project
      const project: Project = {
        version: '1.0',
        name: projectName || 'loaded project',
        room: roomConfig,
        lamps,
        zones,
        objects,
        lastModified: new Date().toISOString(),
      };

      // The session is already initialized on the backend (Project.load was called)
      // Mark as loaded from file - this session has embedded IES data that would be lost on reinit
      _sessionInitialized = true;
      _sessionLoadedFromFile = true;
      floorplanImage.clear();
      set(project);
      // The loaded state is now authoritative. Drop any command queued from the
      // previous project (pre-boundary, marked in beginLoad) so a stale
      // zone-update to a shared standard-zone id can't overwrite the loaded
      // zone; then resume to drain edits made during the load round-trip
      // (post-boundary, which survive clearPending).
      syncQueue.clearPending();
      syncQueue.resume();
      scheduleAutosave();

      // Fetch state hashes for the loaded session
      fetchStateHashesDebounced();

      console.log('[session] Loaded from API:', response.lamps.length, 'lamps,', response.zones.length, 'zones');

      // Adopt the file's units — don't convert to user defaults
      const loadedUnits = toLengthUnit(response.room.units);
      userSettings.update(s => ({ ...s, units: loadedUnits }));
    },

    // After a .guv file loads, re-link its embedded custom lamps to library
    // definitions by content hash: a lamp whose file content hash matches an
    // existing definition (library-wide) is linked without creating anything;
    // an unmatched lamp gets a new project-scoped definition. Identical
    // hashes within this one load collapse to a single new definition. A
    // per-lamp failure is logged and skipped so one bad lamp can't abort the
    // rest of the load. Returns the count of NEWLY CREATED project-scoped
    // definitions (for the caller's toast).
    async linkLoadedCustomLamps(): Promise<number> {
      const candidates = get({ subscribe }).lamps.filter(
        (l) => l.has_ies_file && (!l.preset_id || l.preset_id === 'custom')
      );
      let created = 0;
      // Collapses duplicate hashes within this single load to one new def.
      const newDefsByHash = new Map<string, string>();
      for (const l of candidates) {
        try {
          const files = await getSessionLampFiles(l.id);
          if (!files.content_hash || !files.ies_filedata) continue;
          const existingDef = lampLibrary.findByHash(files.content_hash);
          let defId = existingDef?.id ?? newDefsByHash.get(files.content_hash);
          if (!defId) {
            defId = await lampLibrary.add({
              name: l.name || files.ies_filename || 'Custom lamp',
              lampType: l.lamp_type,
              wavelength: l.lamp_type === 'other' ? (l.wavelength ?? undefined) : undefined,
              ies: {
                filename: (files.ies_filename || 'custom') + '.ies',
                dataBase64: textToBase64(files.ies_filedata),
              },
              spectrum: files.spectrum ? spectrumDictToEmbedded(files.spectrum) : undefined,
              scope: 'project',
              contentHash: files.content_hash,
              photometricAxis: l.photometric_axis,
              housing: (l.mount_face && l.mount_face !== 'top') || l.housing_roll || l.emitter_offset
                ? {
                    mountFace: l.mount_face,
                    roll: l.housing_roll,
                    offset: l.emitter_offset?.map((v) => convertLength(v, get(userSettings).units, 'meters')) as EmitterOffset | undefined,
                  }
                : undefined,
            });
            newDefsByHash.set(files.content_hash, defId);
            created++;
          }
          updateLampLocal(l.id, { custom_lamp_id: defId });
        } catch (e) {
          console.warn('[illuminate] custom lamp link failed for', l.id, e);
        }
      }
      return created;
    },

    // Export current state (for saving to .guv file)
    export(): Project {
      return get({ subscribe });
    },

    // Room operations
    updateRoom(partial: Partial<RoomConfig>) {
      const currentProject = get({ subscribe });
      recordUpdate('Edit room', 'room', 'room', currentProject.room, partial, ROOM_VIEW_KEYS as readonly string[]);
      const oldStandard = currentProject.room.standard;
      const newStandard = partial.standard;
      const standardChanged = newStandard !== undefined && newStandard !== oldStandard;
      // Setting X or Y on a polygon room resizes its outline to the new extent
      // (each axis independently), so the fields mean "overall size" for every shape.
      if (partial.shape === undefined && partial.vertices === undefined
          && (partial.x !== undefined || partial.y !== undefined)
          && isPolygonRoom(currentProject.room)) {
        partial = {
          ...partial,
          shape: 'polygon',
          vertices: scaleOutlineTo(currentProject.room.vertices!, partial.x, partial.y),
        };
      }
      const outlineChanged = partial.shape !== undefined || partial.vertices !== undefined;
      const dimensionsChanged = partial.x !== undefined || partial.y !== undefined || partial.z !== undefined || outlineChanged;

      // Keep the outline self-consistent: polygon vertices are stored CCW and
      // x/y always carry the bounding-box extents; a rectangle has no vertices.
      if (outlineChanged) {
        const shape = partial.shape ?? currentProject.room.shape;
        const vertices = partial.vertices ?? currentProject.room.vertices;
        if (shape === 'polygon' && vertices && vertices.length >= 3 && !isOriginRectangle(vertices)) {
          const ccw = normalizeCCW(vertices);
          const ext = roomExtents(ccw);
          partial = { ...partial, shape: 'polygon', vertices: ccw, x: ext.x, y: ext.y };
        } else if (shape === 'polygon' && vertices && vertices.length >= 3) {
          // An axis-aligned rectangle at the origin is just a rectangle
          const ext = roomExtents(vertices);
          partial = { ...partial, shape: 'rectangle', vertices: undefined, x: ext.x, y: ext.y };
        } else {
          partial = { ...partial, shape: 'rectangle', vertices: undefined };
        }
      }

      // Only UL8802 has different zone heights, so only refresh zones when switching to/from UL8802
      const ul8802Involved = standardChanged && (oldStandard === 'UL8802 (ACGIH Limits)' || newStandard === 'UL8802 (ACGIH Limits)');

      // Collect zones that need syncing — sync happens after state update
      let zonesToAdd: CalcZone[] = [];
      let zoneIdsToDelete: string[] = [];

      updateWithTimestamp((p) => {
        const newRoom = { ...p.room, ...partial };
        let newZones = p.zones;
        let newResults: Project['results'] | undefined;
        let newHidden = p.hidden;

        // Handle useStandardZones toggle
        if (partial.useStandardZones !== undefined) {
          if (partial.useStandardZones) {
            // Add fresh standard zones
            const standardZones = getStandardZonePlaceholders(newRoom);
            newZones = [...p.zones, ...standardZones];
            zonesToAdd = standardZones;
            // Fresh standard zones start showing (same undo step as the toggle)
            for (const z of standardZones) newHidden = hiddenWith(newHidden, 'zones', z.id, false);
          } else {
            // Delete standard zones entirely
            const standardZones = p.zones.filter(z => z.isStandard);
            newZones = p.zones.filter(z => !z.isStandard);
            zoneIdsToDelete = standardZones.map(z => z.id);

            // Clear standard zone results, safety, and checkLamps
            if (p.results) {
              const remainingZoneResults = { ...p.results.zones };
              for (const z of standardZones) {
                delete remainingZoneResults[z.id];
              }
              newResults = {
                ...p.results,
                zones: remainingZoneResults,
                safety: undefined,
                checkLamps: undefined,
              };
            }
          }

          // When zones are re-added with the same IDs/config, backend hashes
          // end up identical to lastCalculated, but results have been cleared.
          // Clear lastCalculated so needsCalculation detects the change.
          // (When removing zones with none remaining, hasZones=false keeps
          // the button neutral instead — no point calculating without zones.)
          if (partial.useStandardZones) {
            stateHashes.update(sh => ({ ...sh, lastCalculated: null }));
          }
        }

        // Don't clear results - staleness overlay will grey out stale sections
        return {
          ...p,
          room: newRoom,
          zones: newZones,
          hidden: newHidden,
          ...(newResults !== undefined ? { results: newResults } : {})
        };
      });

      // Skip backend sync for ACGIH↔ICNIRP standard-only changes -
      // handleStandardChange syncs the standard directly and re-fetches checkLamps.
      // Only UL8802 switches need a room patch (to trigger zone geometry updates + hash refresh).
      const standardOnlyNoSync = standardChanged && !ul8802Involved
        && Object.keys(partial).length === 1;

      // Serialize the room patch through the sync queue (coalesces rapid edits,
      // retries transient 423s). refreshStandardZones now waits on queue.drained()
      // rather than this specific promise. The .catch keeps a terminal failure —
      // already toasted via onError — from becoming an unhandled rejection on the
      // paths where roomSyncPromise isn't awaited (no zone add/delete below).
      let roomSyncPromise: Promise<void> | undefined;
      if (!standardOnlyNoSync) {
        roomSyncPromise = syncQueue.enqueue({ kind: 'room-update', partial });
        roomSyncPromise.catch(() => {});
      }

      // Lamps stuck to the ceiling or a wall follow it, in this same undo step
      // and synced like any lamp move. Undo restores lamps itself, so a replay skips this.
      if (dimensionsChanged && !history.isReplaying()) {
        const after = get({ subscribe });
        for (const { id, ...move } of applySticking(after.lamps, after.room, currentProject.room, stickTolerance())) {
          const lamp = after.lamps.find((l) => l.id === id)!;
          // The flags are passed as they stand, so the move doesn't read as a manual one
          this.updateLamp(id, { stick_ceiling: lamp.stick_ceiling, stick_wall: lamp.stick_wall, ...move });
        }
        // Ceiling and wall planes follow their surface the same way
        for (const { id, partial } of followSurfaces(after.zones, currentProject.room, after.room, stickTolerance())) {
          this.updateZone(id, partial);
        }
      }

      // A new outline can strand lamps/zones outside the room. Once the patch
      // has landed, pull them back in (backend-computed) and adopt the result.
      if (outlineChanged && roomSyncPromise && _sessionInitialized) {
        trackFollowUp(roomSyncPromise.then(() => this.nudgeEntitiesIntoBounds()).catch(() => {}));
      }

      // "Floor to ceiling" is derived from an object's extent, not stored, so
      // objects that spanned the old room height follow the new one.
      if (partial.z !== undefined && partial.z !== currentProject.room.z) {
        const newZ = partial.z;
        for (const obj of currentProject.objects) {
          if (isFloorToCeiling(obj, currentProject.room.z)) {
            this.updateObject(obj.id, floorToCeilingUpdate(newZ));
          }
        }
        // Volumes spanning floor to ceiling keep doing so
        for (const zone of currentProject.zones) {
          if (!zone.isStandard && isFloorToCeilingVolume(zone, currentProject.room.z)) {
            this.updateZone(zone.id, { z_min: 0, z_max: newZ });
          }
        }
      }

      // Whole-room planes and volumes follow a new outline. Queued right after
      // the room patch, so they land before the nudge-into-bounds pass reads them.
      if (outlineChanged || partial.x !== undefined || partial.y !== undefined) {
        const newRoom = get({ subscribe }).room;
        for (const zone of currentProject.zones) {
          if (zone.isStandard || !zone.fit_room || !zoneHasFootprint(zone) || zone.type === 'point') continue;
          if (fillsRoom(zone, newRoom)) continue;
          this.updateZone(zone.id, roomFillGeometry(zone.type, newRoom));
        }
      }

      // Standard-zone add/delete round-trip stays a direct await (adds/copies are
      // not queued) but is ordered AFTER the room patch lands, so backend geometry
      // is current before zones are (re)created. Only run it when the session is
      // live — matches the old session-initialized sync guard behavior.
      let zoneChangePromise: Promise<unknown> | undefined;
      if ((zonesToAdd.length > 0 || zoneIdsToDelete.length > 0) && _sessionInitialized) {
        zoneChangePromise = (async () => {
          if (roomSyncPromise) {
            try { await roomSyncPromise; } catch { /* already reported via onError */ }
          }
          if (zonesToAdd.length > 0) {
            await Promise.all(zonesToAdd.map(async (z) => {
              try {
                const result = await addSessionZone(zoneToSessionZone(z, roomVertices(get({ subscribe }).room)));
                applyStateHashes(result);
              } catch (e) {
                const budget = parseBudgetError(e);
                if (budget) syncErrors.add('Add zone', budget.message, 'warning');
                else syncErrors.add('Add zone', e);
              }
            }));
          }
          if (zoneIdsToDelete.length > 0) {
            await Promise.all(zoneIdsToDelete.map(async (id) => {
              try {
                const result = await deleteSessionZone(id);
                applyStateHashes(result);
              } catch (e) {
                syncErrors.add('Delete zone', e);
              }
            }));
          }
        })();
      }

      // Refresh standard zones from backend when relevant properties change
      // The backend's property setters (x, y, z, units) and set_standard() automatically
      // update zones via guv_calcs, so we just need to fetch the updated definitions.
      // Must wait for zone adds to complete first, otherwise getSessionZones() may
      // return empty and the fallback zones (with potentially wrong spacing) persist.
      if (get({ subscribe }).room.useStandardZones) {
        const needsRefresh = dimensionsChanged || ul8802Involved ||
          partial.useStandardZones === true;
        if (needsRefresh) {
          if (zoneChangePromise) {
            trackFollowUp(zoneChangePromise.then(() => this.refreshStandardZones()));
          } else {
            trackFollowUp(this.refreshStandardZones());
          }
        }
      }
    },

    // Adopt lamp positions from a nudge-into-bounds result. A stuck lamp the
    // backend moved re-attaches where it now stands, so the next Height or
    // outline edit keeps it there.
    applyNudgedLamps(nudged: NudgeIntoBoundsResponse['lamps']) {
      const p = get({ subscribe });
      for (const lamp of nudged) {
        const pos = { x: lamp.x, y: lamp.y, z: lamp.z, aimx: lamp.aimx, aimy: lamp.aimy, aimz: lamp.aimz };
        const old = p.lamps.find((l) => l.id === lamp.id);
        const ceiling = old?.stick_ceiling ? { ceiling_offset: Math.max(0, p.room.z - pos.z) } : {};
        const wall = old?.stick_wall ? attachWall(pos, roomVertices(p.room)) : {};
        this.updateLampFromAdvanced(lamp.id, { ...pos, ...ceiling, ...wall });
      }
    },

    // Ask the backend to move any lamp/zone that lies outside the room
    // outline back inside, and adopt the moved positions as plain store writes.
    async nudgeEntitiesIntoBounds() {
      if (!_sessionInitialized) return;
      try {
        await syncQueue.drained();
        const result = await nudgeIntoBounds();
        this.applyNudgedLamps(result.lamps);
        for (const zone of result.zones) {
          // A wall plane is never nudged: a drawn outline that no longer fits stays as drawn, flagged
          const current = get({ subscribe }).zones.find((z) => z.id === zone.id);
          if ((zone as { wall?: unknown }).wall || (current?.surface && wallIndex(current.surface) != null)) continue;
          if (zone.type === 'plane') {
            this.updateZoneFromBackend(zone.id, {
              x1: zone.x1 ?? undefined, x2: zone.x2 ?? undefined,
              y1: zone.y1 ?? undefined, y2: zone.y2 ?? undefined,
              height: zone.height ?? undefined,
              vertices: outlineOf(zone.vertices),
            });
          } else if (zone.type === 'point') {
            this.updateZoneFromBackend(zone.id, {
              x: zone.x ?? undefined, y: zone.y ?? undefined, z: zone.z ?? undefined,
              aim_x: zone.aim_x ?? undefined, aim_y: zone.aim_y ?? undefined, aim_z: zone.aim_z ?? undefined,
            });
          } else {
            this.updateZoneFromBackend(zone.id, {
              x_min: zone.x1 ?? undefined, x_max: zone.x2 ?? undefined,
              y_min: zone.y1 ?? undefined, y_max: zone.y2 ?? undefined,
              z_min: zone.z_min ?? undefined, z_max: zone.z_max ?? undefined,
              vertices: outlineOf(zone.vertices),
            });
          }
        }
        for (const obj of result.objects ?? []) {
          applyObjectServerValues(obj.id, { x: obj.x, y: obj.y, z: obj.z });
        }
        applyStateHashes(result);
      } catch (e) {
        console.warn('[illuminate] nudge-into-bounds after outline change failed:', e);
      }
    },

    // Fetch zone state from backend and update frontend store.
    // Standard zones are fully replaced (backend is authoritative for heights,
    // calc_mode, etc). Custom zones get grid values (num_points, spacing) merged
    // so the store stays in sync after reinit or room resize.
    async refreshStandardZones() {
      // Consistent with the other sync guards: don't hit the backend before the
      // session exists (no credentials yet → "Missing X-Session-ID"). initSession
      // calls this again once ready, so nothing is lost by skipping it now.
      if (!_sessionInitialized) return;
      const current = get({ subscribe });
      if (!current.room.useStandardZones) return;

      // Capture counter at start to detect if a newer request supersedes this one
      const requestId = ++_refreshStandardZonesCounter;

      try {
        // Wait for the queue to drain so any pending room PATCH has landed
        // (guv_calcs updates zone geometry as a side effect of the room patch).
        // drained() resolves even if a command terminally FAILED; we proceed
        // unconditionally anyway. This preserves the prior behavior of awaiting
        // the room-sync promise (syncRoom caught its own errors and resolved),
        // and a failed room PATCH has already surfaced a toast via onError.
        await syncQueue.drained();

        // Fetch current zone state from backend (guv_calcs has already updated them)
        const response = await getSessionZones();

        // Check if this request was superseded by a newer one
        if (requestId !== _refreshStandardZonesCounter) {
          return;
        }

        // Re-check current state after async operation to avoid race conditions
        const latestState = get({ subscribe });
        if (!latestState.room.useStandardZones) return;

        const backendZones = response.zones.map((z) => convertSessionZoneState(z, roomVertices(latestState.room)));
        const backendById = new Map(backendZones.map(z => [z.id, z]));

        // Merge backend state into all zones. Backend values override store
        // values, but frontend-only fields (resolution_mode, display_mode)
        // are preserved from the existing store entry.
        update((p) => ({
          ...p,
          zones: p.zones.map(zone => {
            const backend = backendById.get(zone.id);
            if (!backend) return zone;
            return { ...zone, ...backend, resolution_mode: zone.resolution_mode };
          }),
          lastModified: new Date().toISOString()
        }));

        scheduleAutosave();
      } catch (e) {
        console.error('[illuminate] Failed to refresh zones from backend:', e);
        syncErrors.add('Refresh safety zones', e, 'warning');
      }
    },

    /** Install a floor-plan reference image: image bytes first, then the placement that points at it. */
    setFloorPlan(placement: FloorPlanPlacement, image: FloorPlanImage) {
      history.record('Set floor plan');
      floorplanImage.set(image);
      this.updateRoom({ floorplan: placement });
    },

    clearFloorPlan() {
      history.record('Remove floor plan');
      this.updateRoom({ floorplan: undefined });
      floorplanImage.clear();
    },

    // Lamp operations - don't clear results, let CalculateButton detect staleness
    async addLamp(lamp: Omit<LampInstance, 'id'>): Promise<string> {
      history.record('Add lamp');
      // Frontend mints the id; backend echoes it back (409 on collision).
      return mintEntityId('lamp', async (id) => {
        const response = await addSessionLamp(lampToSessionLamp({ ...lamp, id }));
        if (response.lamp_id !== id) {
          console.warn(`[session] backend lamp id ${response.lamp_id} != requested ${id}`);
        }
        const newLamp = { ...lamp, id, has_ies_file: response.has_ies_file ?? lamp.has_ies_file };
        updateWithTimestamp((p) => ({
          ...p,
          lamps: [...p.lamps, newLamp]
        }));
        applyStateHashes(response);
        return id;
      });
    },

    updateLamp(id: string, partial: Partial<LampInstance>) {
      // Capture old lamp state BEFORE updating so syncUpdateLamp can detect
      // whether info-affecting properties (lamp_type, wavelength) actually changed
      const oldLamp = get({ subscribe }).lamps.find(l => l.id === id);
      // The backend rebuilds a lamp on a type change and can't know the
      // wavelength the UI still shows, so a switch to 'other' carries it
      // (absent = none set). Otherwise the server kept the old 222/254.
      if (partial.lamp_type === 'other' && oldLamp && oldLamp.lamp_type !== 'other' && !('wavelength' in partial)) {
        partial = { ...partial, wavelength: oldLamp.wavelength };
      }
      // A built-in preset brings its own photometric frame and fixture; drop a
      // previous custom lamp's so a session re-init doesn't re-apply them.
      if (partial.preset_id && partial.preset_id !== 'custom' && partial.preset_id !== oldLamp?.preset_id) {
        partial = {
          photometric_axis: undefined, photometric_depth: undefined,
          mount_face: undefined, housing_roll: undefined, emitter_offset: undefined,
          ...partial,
        };
      }
      // A manual move off the ceiling or the wall unchecks the matching box
      // rather than snapping back (undo replays restore the flags themselves)
      if (oldLamp && !history.isReplaying()) partial = { ...partial, ...unstickFor(oldLamp, partial) };
      recordUpdate('Edit lamp', 'lamp', id, oldLamp, partial, LAMP_RUNTIME_KEYS);
      updateWithTimestamp((p) => ({
        ...p,
        lamps: p.lamps.map((l) => (l.id === id ? { ...l, ...partial } : l))
      }));
      // Stash the old-lamp snapshot + response callbacks for the lamp-update
      // executor, then serialize the backend sync through the queue (coalesces
      // rapid edits, retries transient 423s). Fire-and-forget: the .catch keeps
      // a terminal failure (already toasted via onError) from becoming an
      // unhandled rejection.
      lampUpdateExtras.set(id, {
        oldLamp,
        // IES success callback: update has_ies_file, store filename, and clear spectrum if backend cleared it
        onIesUploaded: (filename, hasSpectrum) => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => {
              if (l.id !== id) return l;
              const updates: Partial<LampInstance> = {
                has_ies_file: true,
                pending_ies_file: undefined,
                ies_filename: filename || l.ies_filename,
              };
              // Backend clears spectrum on IES upload — reflect that in frontend state
              if (hasSpectrum === false) {
                updates.has_spectrum_file = false;
                updates.wavelength_from_spectrum = false;
              }
              return { ...l, ...updates };
            })
          }));
        },
        // IES error callback: clear pending state so user can retry
        onIesUploadError: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? {
              ...l,
              pending_ies_file: undefined
            } : l))
          }));
        },
        // Spectrum success callback: update has_spectrum_file and optionally set wavelength from peak
        onSpectrumUploaded: (result) => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => {
              if (l.id !== id) return l;
              const updates: Partial<LampInstance> = {
                has_spectrum_file: true,
                pending_spectrum_file: undefined,
                spectrum_filename: partial.pending_spectrum_file?.name,
              };
              // For "other" lamps, set wavelength from spectrum peak
              if (l.lamp_type === 'other' && result?.peak_wavelength != null) {
                updates.wavelength = result.peak_wavelength;
                updates.wavelength_from_spectrum = true;
              }
              return { ...l, ...updates };
            })
          }));
        },
        // Spectrum error callback: clear pending state so user can retry
        onSpectrumUploadError: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? {
              ...l,
              pending_spectrum_file: undefined
            } : l))
          }));
        },
        // Lamp updated callback: apply backend-computed values (echo) to stay in
        // sync. Plain store write — sync fires only from enqueue, so no re-sync.
        onLampUpdated: (response) => {
          const needsUpdate = (response.aimx != null && response.aimy != null && response.aimz != null)
            || response.has_ies_file !== undefined;
          if (needsUpdate) {
            updateWithTimestamp((p) => ({
              ...p,
              lamps: p.lamps.map((l) => {
                if (l.id !== id) return l;
                const updates: Partial<LampInstance> = {};
                if (response.aimx != null && response.aimy != null && response.aimz != null) {
                  updates.aimx = response.aimx!;
                  updates.aimy = response.aimy!;
                  updates.aimz = response.aimz!;
                  updates.tilt = response.tilt;
                  updates.orientation = response.orientation;
                }
                if (response.has_ies_file !== undefined) {
                  updates.has_ies_file = response.has_ies_file;
                }
                return { ...l, ...updates };
              })
            }));
          }
        },
        // Intensity map success/error callbacks: clear pending state either way
        // so a stale File reference doesn't linger on the instance.
        onIntensityMapUploaded: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_intensity_map_file: undefined } : l))
          }));
        },
        onIntensityMapUploadError: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_intensity_map_file: undefined } : l))
          }));
        },
        // Advanced settings success/error callbacks: clear pending state either way.
        onAdvancedUpdated: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_advanced: undefined } : l))
          }));
        },
        onAdvancedUpdateError: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_advanced: undefined } : l))
          }));
        },
        // Removal success/error callbacks: clear the pending_remove flag either
        // way so it doesn't linger on the instance (or get re-serialized).
        onIesRemoved: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_remove_ies: undefined } : l))
          }));
        },
        onSpectrumRemoved: () => {
          updateWithTimestamp((p) => ({
            ...p,
            lamps: p.lamps.map((l) => (l.id === id ? { ...l, pending_remove_spectrum: undefined } : l))
          }));
        },
      });
      syncQueue.enqueue({ kind: 'lamp-update', id, partial }).catch(() => {});
    },

    removeLamp(id: string) {
      history.record('Delete lamp');
      updateWithTimestamp((p) => ({
        ...p,
        lamps: p.lamps.filter((l) => l.id !== id),
        hidden: withHidden(p.hidden, 'lamps', id, false),
      }));
      // Sync to backend (delete supersedes any queued update for this lamp).
      // Drop any callback extras a superseded lamp-update left behind — its
      // executor never runs, so it can't consume them itself.
      lampUpdateExtras.delete(id);
      syncQueue.enqueue({ kind: 'lamp-delete', id }).catch(() => {});
    },

    async copyLamp(id: string): Promise<string> {
      history.record('Copy lamp');
      const current = get({ subscribe });
      const lamp = current.lamps.find((l) => l.id === id);
      if (!lamp) throw new Error(`Lamp ${id} not found`);

      // Frontend mints the copy's id too; backend echoes it back (409 on collision).
      return mintEntityId('lamp', async (newId) => {
        const response = await copySessionLamp(id, newId);
        if (response.lamp_id !== newId) {
          console.warn(`[session] backend lamp id ${response.lamp_id} != requested ${newId}`);
        }
        const copyName = `${lamp.name || 'Lamp'} (Copy)`;
        const copy = { ...lamp, id: newId, name: copyName, has_ies_file: response.has_ies_file ?? lamp.has_ies_file };
        updateWithTimestamp((p) => ({
          ...p,
          lamps: [...p.lamps, copy]
        }));
        applyStateHashes(response);

        // Sync copy name to backend so compliance checks use the correct name
        // (through the queue, ordered after any prior lamp sync).
        syncQueue.enqueue({ kind: 'lamp-update', id: newId, partial: { name: copyName } }).catch(() => {});

        return newId;
      });
    },

    // Choose a built-in preset for a lamp. A preset made for another surface (a
    // portable unit standing on the floor, an upper-room wall fixture) moves the
    // lamp there with the preset's own placement; otherwise the lamp stays put.
    async choosePreset(lampId: string, presetId: string, lampType: LampType, placement: PlacementMode = 'downlight'): Promise<void> {
      const before = get({ subscribe }).lamps.find((l) => l.id === lampId);
      this.updateLamp(lampId, { lamp_type: lampType, preset_id: presetId, custom_lamp_id: undefined });
      // Only a lamp's first fixture places it; changing fixtures never moves it
      if (!before || !isFreshLamp(before) || lampSurface(before) === placementSurface(placement)) return;
      try {
        // /place reads the backend lamp, whose housing decides the height: let the preset land first
        await syncQueue.drained();
        const r = await this.placeLamp(lampId, placement);
        this.applyPlacement(lampId, placement, {
          x: r.x, y: r.y, z: r.z, aimx: r.aimx, aimy: r.aimy, aimz: r.aimz, angle: r.angle ?? 0,
        });
      } catch (e) {
        console.warn('[session] placement after choosing a preset failed', e);
      }
    },

    // Apply a custom lamp definition's photometry/spectrum/product fields to a
    // placed lamp instance, through the sync queue (updateLamp). Marks the
    // instance as referencing the definition (`custom_lamp_id`) and switches
    // it to the 'custom' preset.
    async applyCustomLamp(lampId: string, defId: string): Promise<void> {
      const def = lampLibrary.get(defId);
      if (!def) return;
      const partial: Partial<LampInstance> = {
        custom_lamp_id: defId,
        preset_id: 'custom',
        lamp_type: def.lampType,
        pending_ies_file: lampLibrary.toIesFile(defId)!,
      };
      if (def.spectrum) {
        partial.pending_spectrum_file = lampLibrary.toSpectrumFile(defId)!;
        partial.pending_spectrum_column_index = def.spectrum.columnIndex ?? 0;
      }
      if (def.lampType === 'other' && def.wavelength != null) {
        partial.wavelength = def.wavelength;
      } else if (def.lampType === 'other') {
        // Spectrum-derived wavelength — clear any stale numeric wavelength
        // left over from a previously applied definition.
        partial.wavelength = undefined;
      }
      if (def.intensityMap) partial.pending_intensity_map_file = lampLibrary.toIntensityMapFile(defId)!;
      // Photometric frame travels with the property update (before the IES
      // upload) so load_ies permutes the file's dimensions through it.
      partial.photometric_axis = def.photometricAxis ?? 'down';
      const defUnits = toLengthUnit(def.surface?.units);
      partial.photometric_depth = undefined;
      partial.mount_face = def.housing?.mountFace ?? 'top';
      partial.housing_roll = def.housing?.roll ?? 0;
      // null resets an earlier definition's offset: emitter on the front face
      partial.emitter_offset = def.housing?.offset
        ? (def.housing.offset.map((v) => convertLength(v, defUnits, get(userSettings).units)) as EmitterOffset)
        : null;
      const adv = advancedFieldsFromDef(def, get(userSettings).units);
      if (adv) partial.pending_advanced = adv;

      const before = get({ subscribe }).lamps.find((l) => l.id === lampId);
      this.updateLamp(lampId, partial);

      // A wall-mounted (horizontal) definition as a new lamp's first fixture:
      // put it on a wall aiming across the room. Changing an existing lamp's
      // fixture never moves it.
      const isHorizontal = (def.photometricAxis ?? 'down').startsWith('horizontal');
      const aimedDown = !!before && before.aimx === before.x && before.aimy === before.y && before.aimz < before.z;
      if (before && isFreshLamp(before) && isHorizontal && aimedDown) {
        try {
          // /place reads the backend lamp as it is now; wait for the queued
          // definition update (axis, type, preset) to land first.
          await syncQueue.drained();
          const r = await this.placeLamp(lampId, 'horizontal');
          this.applyPlacement(lampId, 'horizontal', {
            x: r.x, y: r.y, z: r.z, aimx: r.aimx, aimy: r.aimy, aimz: r.aimz, angle: r.angle ?? 0,
          });
        } catch (e) {
          console.warn('[session] horizontal placement after applying definition failed', e);
        }
      }
    },

    // Re-apply a custom lamp definition's files + product fields to every
    // placed instance referencing it (`custom_lamp_id === defId`) after an
    // edit to the definition in the library.
    async propagateCustomLampEdit(defId: string): Promise<void> {
      const affected = get({ subscribe }).lamps.filter((l) => l.custom_lamp_id === defId);
      for (const l of affected) {
        await this.applyCustomLamp(l.id, defId);
      }
    },

    // Resolves once every queued session mutation has been sent (or terminally
    // failed), so a view can re-read backend-derived data after an edit lands.
    whenSynced(): Promise<void> {
      return syncQueue.drained();
    },

    // Clear `custom_lamp_id` and remove the instance's photometry/spectrum. The
    // removals ride the sync queue (pending_remove_ies/spectrum handled in
    // syncUpdateLamp) rather than firing DELETEs directly — this serializes them
    // behind any queued upload from propagateCustomLampEdit and gives them the
    // same 423 retry / syncErrors discipline as every other session mutation.
    detachCustomLamp(lampId: string): void {
      const lamp = get({ subscribe }).lamps.find((l) => l.id === lampId);
      if (!lamp) return;
      this.updateLamp(lampId, photometryRemovalUpdates(lamp, false));
    },

    // Zone operations
    async addZone(zone: Omit<CalcZone, 'id'>): Promise<string> {
      history.record('Add zone');
      // Frontend mints the id; backend echoes it back (409 on collision).
      return mintEntityId('zone', async (id) => {
        const normalized = zoneToSessionZone({ ...zone, id }, roomVertices(get({ subscribe }).room));
        const response = await addSessionZone(normalized);
        if (response.zone_id !== id) {
          console.warn(`[session] backend zone id ${response.zone_id} != requested ${id}`);
        }
        // Store normalized values so store matches backend
        const newZone = {
          ...zone,
          id,
          x1: normalized.x1 ?? undefined, x2: normalized.x2 ?? undefined,
          y1: normalized.y1 ?? undefined, y2: normalized.y2 ?? undefined,
          x_min: normalized.x_min ?? undefined, x_max: normalized.x_max ?? undefined,
          y_min: normalized.y_min ?? undefined, y_max: normalized.y_max ?? undefined,
          z_min: normalized.z_min ?? undefined, z_max: normalized.z_max ?? undefined,
          // Use backend-computed grid values (authoritative)
          num_x: response.num_x ?? zone.num_x,
          num_y: response.num_y ?? zone.num_y,
          num_z: response.num_z ?? zone.num_z,
          x_spacing: response.x_spacing ?? zone.x_spacing,
          y_spacing: response.y_spacing ?? zone.y_spacing,
          z_spacing: response.z_spacing ?? zone.z_spacing,
        };
        updateWithTimestamp((p) => ({
          ...p,
          zones: [...p.zones, newZone]
          // Don't clear results - new zone just won't have results yet
        }));
        applyStateHashes(response);
        return id;
      });
    },

    updateZone(id: string, partial: Partial<CalcZone>) {
      const before = get({ subscribe }).zones.find((z) => z.id === id);
      // A plane whose wall is gone shows on Floor. Choosing a surface, Fit, Draw or a
      // floor geometry edit puts it back on one (the floor unless a surface is chosen);
      // its wall-only fields are kept and not sent until then.
      if (before?.wall_orphan && !('wall_orphan' in partial) && ORPHAN_REBIND_KEYS.some((k) => k in partial)) {
        const sameWall = partial.surface !== undefined && partial.surface === before.surface;
        partial = {
          wall_orphan: undefined,
          ...('surface' in partial ? {} : { surface: 'floor' as const }),
          ...(sameWall ? { wall_vertices: before.wall_vertices } : {}),
          ...partial,
        };
      }
      // A plane leaving its wall (or moving to another) drops that wall's outline, so an
      // undo diff carries it back; leaving for floor or ceiling drops the offset and flip too
      const fromWall = before?.surface ? wallIndex(before.surface) : null;
      const toWall = partial.surface ? wallIndex(partial.surface) : null;
      const leavesWall = 'surface' in partial && fromWall != null && toWall == null;
      if ('surface' in partial && fromWall != null && fromWall !== toWall) {
        partial = {
          wall_vertices: undefined,
          ...(toWall == null ? { normal_offset: undefined, flip: undefined, ref_surface: 'xy' as const } : {}),
          ...partial,
        };
      }
      recordUpdate('Edit zone', 'zone', id, get({ subscribe }).zones.find((z) => z.id === id), partial);
      updateWithTimestamp((p) => {
        const newZones = p.zones.map((z) => (z.id === id ? { ...z, ...partial } : z));

        // Don't delete zone results on grid change - staleness overlay will grey them out
        return { ...p, zones: newZones };
      });
      // Serialize the backend sync through the queue, which coalesces rapid edits. Type changes
      // are a delete+recreate — never coalesced — carrying a full snapshot so the
      // recreated zone preserves its identity and config.
      // A plane leaving a wall for the floor or ceiling cannot be patched flat: it is recreated too
      if (partial.type != null || leavesWall) {
        const zone = get({ subscribe }).zones.find(z => z.id === id);
        if (zone) {
          syncQueue.enqueue({
            kind: 'zone-type-change',
            id,
            snapshot: zoneToSessionZone(zone, roomVertices(get({ subscribe }).room)) as unknown as Record<string, unknown>,
          }).catch(() => {});
          return;
        }
      }
      syncQueue.enqueue({ kind: 'zone-update', id, partial: zoneSyncPartial(id, partial) }).catch(() => {});
    },

    removeZone(id: string) {
      history.record('Delete zone');
      updateWithTimestamp((p) => {
        // Remove zone's results if they exist
        let newResults = p.results;
        if (newResults?.zones && newResults.zones[id]) {
          const { [id]: _, ...remainingZones } = newResults.zones;
          newResults = { ...newResults, zones: remainingZones };
        }

        return {
          ...p,
          zones: p.zones.filter((z) => z.id !== id),
          results: newResults,
          hidden: withHidden(p.hidden, 'zones', id, false),
          plotSettings: withoutPlotSettings(p.plotSettings, id),
        };
      });
      // Sync to backend (delete supersedes any queued update for this zone)
      syncQueue.enqueue({ kind: 'zone-delete', id }).catch(() => {});
    },

    async copyZone(id: string): Promise<string> {
      history.record('Copy zone');
      const current = get({ subscribe });
      const zone = current.zones.find((z) => z.id === id);
      if (!zone) throw new Error(`Zone ${id} not found`);

      // Frontend mints the copy's id too; backend echoes it back (409 on collision).
      return mintEntityId('zone', async (newId) => {
        const response = await copySessionZone(id, newId);
        if (response.zone_id !== newId) {
          console.warn(`[session] backend zone id ${response.zone_id} != requested ${newId}`);
        }
        const copy = { ...zone, id: newId, name: `${zone.name || 'Zone'} (Copy)`, isStandard: false };
        updateWithTimestamp((p) => ({
          ...p,
          zones: [...p.zones, copy]
        }));
        applyStateHashes(response);
        return newId;
      });
    },

    // ---- Objects (obstacles) ----

    async addObject(obj: Omit<SceneObject, 'id'>): Promise<string> {
      history.record('Add structure');
      // Frontend mints the id; backend echoes it back (409 on collision).
      return mintEntityId('object', async (id) => {
        const response = await addSessionObject(objectToSessionObject({ ...obj, id }));
        if (response.object_id !== id) {
          console.warn(`[session] backend object id ${response.object_id} != requested ${id}`);
        }
        // The backend state is authoritative (it fills in the name and, for
        // extrusions, the bounding width/length).
        const newObject: SceneObject = response.state
          ? sessionObjectStateToSceneObject(response.state)
          : { ...obj, id };
        updateWithTimestamp((p) => ({
          ...p,
          objects: [...p.objects, newObject]
        }));
        applyStateHashes(response);
        return id;
      });
    },

    updateObject(id: string, partial: Partial<SceneObject>) {
      recordUpdate('Edit structure', 'object', id, get({ subscribe }).objects.find((o) => o.id === id), partial);
      updateWithTimestamp((p) => ({
        ...p,
        objects: p.objects.map((o) => (o.id === id ? { ...o, ...partial } : o))
      }));
      // A shape or footprint change travels with its vertices (the backend
      // rebuilds the object in place). A cleared name falls back to the id
      // (guv_calcs names are plain strings), and undefined values are dropped
      // so an empty PATCH is never sent.
      const { id: _id, face_spacings, face_num_points, ...rest } = partial;
      const sendable: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (v === undefined) {
          if (k === 'name') sendable.name = id;
          continue;
        }
        sendable[k] = v;
      }
      // Per-face grids go as the backend's flat per-axis dicts.
      if (face_spacings) {
        sendable.face_x_spacings = axisOf(face_spacings, 'x');
        sendable.face_y_spacings = axisOf(face_spacings, 'y');
      }
      if (face_num_points) {
        sendable.face_x_num_points = axisOf(face_num_points, 'x');
        sendable.face_y_num_points = axisOf(face_num_points, 'y');
      }
      if (sendable.shape === 'extrusion' && sendable.vertices === undefined) {
        const current = get({ subscribe }).objects.find((o) => o.id === id);
        if (current?.vertices) sendable.vertices = current.vertices;
      }
      if (Object.keys(sendable).length === 0) return;
      syncQueue.enqueue({ kind: 'object-update', id, partial: sendable }).catch(() => {});
    },

    /**
     * Set one reflectance on every room surface and every object face. Object
     * transmittance is untouched; face overrides keep their own T and are
     * dropped when they end up equal to the new baseline.
     */
    setAllReflectances(value: number) {
      history.record('Set reflectance');
      const current = get({ subscribe });
      this.updateRoom({ reflectances: uniformReflectances(value, current.room) });
      for (const obj of current.objects) {
        this.updateObject(obj.id, {
          reflectance: value,
          transmittance: obj.transmittance,
          face_properties: overridesWithReflectance(obj, value),
        });
      }
    },

    /**
     * Set one transmittance on every object face. Room surfaces never
     * transmit, so only objects change; face overrides keep their own R.
     */
    setAllTransmittances(value: number) {
      history.record('Set transmittance');
      const current = get({ subscribe });
      for (const obj of current.objects) {
        this.updateObject(obj.id, {
          reflectance: obj.reflectance,
          transmittance: value,
          face_properties: overridesWithTransmittance(obj, value),
        });
      }
    },

    removeObject(id: string) {
      history.record('Delete structure');
      updateWithTimestamp((p) => ({
        ...p,
        objects: p.objects.filter((o) => o.id !== id),
        hidden: withHidden(p.hidden, 'objects', id, false),
        labels: withLabel(p.labels, 'objects', id, false),
      }));
      // Delete supersedes any queued update for this object
      syncQueue.enqueue({ kind: 'object-delete', id }).catch(() => {});
    },

    // Echo application for objects (plain write, never re-syncs).
    updateObjectFromBackend(id: string, values: Partial<SceneObject>) {
      applyObjectServerValues(id, values);
    },

    /**
     * Ask the backend where a lamp goes. It knows the room and its structures;
     * the ceiling layout is kept here, so it rides along once one has been
     * designed (keep-out areas, ceiling items and the tile grid).
     */
    placeLamp(lampId: string, mode?: PlacementMode, positionIndex?: number) {
      const p = get({ subscribe });
      const ceiling = p.ceilingLayout ? placementCeiling(p.ceilingLayout, roomVertices(p.room), get(userSettings).units) : undefined;
      return placeSessionLamp(lampId, mode, positionIndex, ceiling);
    },

    /**
     * Put a lamp where a placement (Downlight, Corner, Edge, Upper-room) put it,
     * stuck to the surfaces that placement mounts it on, at the distances it has.
     */
    applyPlacement(id: string, mode: PlacementMode, position: Partial<LampInstance> & Pick<LampInstance, 'x' | 'y' | 'z' | 'aimx' | 'aimy' | 'aimz'>) {
      const p = get({ subscribe });
      const { stick_ceiling, stick_wall } = stickByPlacement(mode);
      this.updateLamp(id, {
        ...position,
        ...(stick_ceiling ? attachCeiling(position, p.room.z) : { stick_ceiling: false }),
        ...(stick_wall ? attachWall(position, roomVertices(p.room)) : { stick_wall: false }),
      });
    },

    /** Restore the stick state saved with a project file (lamps it doesn't name keep theirs). */
    setLampSticking(sticking: Record<string, unknown> | null) {
      if (!sticking) return;
      updateWithTimestamp((p) => ({
        ...p,
        lamps: p.lamps.map((l) => {
          const s = Object.hasOwn(sticking, l.id) ? parseLampSticking(sticking[l.id]) : null;
          return s ? { ...l, ...s } : l;
        }),
      }));
    },

    /**
     * Restore the surfaces saved with a project file. Only floor and ceiling
     * apply, and only to zones the backend did not already place on a wall:
     * a wall always comes from the backend.
     */
    setZoneSurfaces(surfaces: Record<string, Surface> | null) {
      if (!surfaces) return;
      updateWithTimestamp((p) => ({
        ...p,
        zones: p.zones.map((z) => {
          const s = Object.hasOwn(surfaces, z.id) ? surfaces[z.id] : null;
          return s && !z.surface && wallIndex(s) == null && z.type === 'plane' ? { ...z, surface: s } : z;
        }),
      }));
    },

    // Update lamp with values from advanced settings. Echo application: the
    // modal already saved via its own API endpoint, so this is a plain store
    // write. Sync fires only from enqueue, so it can't trigger a re-sync.
    updateLampFromAdvanced(id: string, values: Partial<LampInstance>) {
      updateWithTimestamp((p) => ({
        ...p,
        lamps: p.lamps.map((l) => (l.id === id ? { ...l, ...values } : l))
      }));
    },

    // Update zone with backend-computed values (echo application — plain write).
    // Called by AuditModal after fetching authoritative values.
    updateZoneFromBackend(id: string, values: Partial<CalcZone>) {
      applyZoneServerValues(id, values);
    },

    // Results - don't update lastModified, results have their own calculatedAt
    setResults(newResults: Project['results']) {
      update((p) => ({ ...p, results: newResults }));
      scheduleAutosave();
    },

    clearResults() {
      update((p) => ({ ...p, results: undefined }));
      scheduleAutosave();
    },

    // Project metadata
    setName(name: string) {
      updateWithTimestamp((p) => ({ ...p, name }));
    },

    // Report details (title, client, preparer, notes). A plain store write: the
    // backend only sees these in the report request itself.
    updateReportMeta(partial: Partial<ReportMeta>) {
      updateWithTimestamp((p) => ({
        ...p,
        reportMeta: { title: p.name, client: '', prepared_by: '', notes: '', ...(p.reportMeta ?? {}), ...partial },
      }));
    },

    // Items hidden from the 3D view. A plain store write: saved in the file's
    // app-owned block, never sent to the backend.
    setHidden(kind: keyof HiddenItems, id: string, isHidden: boolean) {
      updateWithTimestamp((p) => ({ ...p, hidden: withHidden(p.hidden, kind, id, isHidden) }));
    },

    /** Show or hide a structure's name label in the 3D view. One undo step; frontend-only. */
    setLabel(kind: keyof LabelSet, id: string, on: boolean) {
      const p = get({ subscribe });
      if (!p.objects.some((o) => o.id === id)) return;
      if ((p.labels?.[kind] ?? []).includes(id) === on) return;
      history.record(on ? 'Show label' : 'Hide label');
      updateWithTimestamp((q) => ({ ...q, labels: withLabel(q.labels, kind, id, on) }));
    },

    /** Restore a loaded label set (null: none), keeping only ids of structures in the project. Not an undo step. */
    setLabels(labels: LabelSet | null) {
      updateWithTimestamp((p) => ({ ...p, labels: parseLabels(labels ?? {}, p) }));
    },

    /** Restore a loaded list, keeping only the ids of items in the project. */
    setHiddenItems(hidden: HiddenItems | null) {
      updateWithTimestamp((p) => {
        const exists = { lamps: p.lamps, zones: p.zones, objects: p.objects };
        let next: HiddenItems | undefined;
        for (const kind of ['lamps', 'zones', 'objects'] as const) {
          for (const id of hidden?.[kind] ?? []) {
            if (exists[kind].some((item) => item.id === id)) next = withHidden(next, kind, id, true);
          }
        }
        return { ...p, hidden: next };
      });
    },

    // A zone's plot view and color scale. A plain store write: saved in the
    // file's app-owned block, never sent to the backend.
    updatePlotSettings(zoneId: string, partial: Partial<ZonePlotSettings>) {
      updateWithTimestamp((p) => ({
        ...p,
        plotSettings: { ...p.plotSettings, [zoneId]: { ...p.plotSettings?.[zoneId], ...partial } },
      }));
    },

    /** Restore loaded settings, keeping only those of zones in the project. */
    setPlotSettings(settings: Record<string, ZonePlotSettings> | null) {
      updateWithTimestamp((p) => {
        const kept = Object.entries(settings ?? {}).filter(([id]) => p.zones.some((z) => z.id === id));
        return { ...p, plotSettings: kept.length ? Object.fromEntries(kept) : undefined };
      });
    },

    // --- Ceiling designer. Frontend-only: plain store writes, saved in the
    // autosave and the file's app-owned block. Each edit is one undo step; the
    // eyes (ceiling, tiles, items, an item's hidden) are view state and are not.

    /** Change the tile grid or the eyes. */
    updateCeiling(partial: Partial<Omit<CeilingLayout, 'items'>>) {
      const current = get({ subscribe }).ceilingLayout ?? DEFAULT_CEILING_LAYOUT;
      recordUpdate('Edit ceiling', 'ceiling', 'grid', current, partial as Partial<CeilingLayout>, CEILING_VIEW_KEYS);
      // The offset is kept as its phase (within 4 ft), so it never grows
      const next = partial.offset ? { ...partial, offset: normalizeOffset(partial.offset, get(userSettings).units) } : partial;
      setCeiling((l) => ({ ...l, ...next }));
    },

    /** Add a detector, vent, sensor or keep-out area in the middle of the room; returns its id (null when the layout is full). */
    addCeilingItem(kind: CeilingKind): string | null {
      const p = get({ subscribe });
      if ((p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT).items.length >= MAX_CEILING_ITEMS) return null;
      const item = newCeilingItem(kind, roomVertices(p.room), p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT, get(userSettings).units);
      history.record('Add ceiling item');
      // A new item is shown, even when the items were hidden
      setCeiling((l) => ({ ...l, itemsShown: true, items: [...l.items, item] }));
      return item.id;
    },

    updateCeilingItem(id: string, partial: Partial<CeilingItem>) {
      const item = (get({ subscribe }).ceilingLayout ?? DEFAULT_CEILING_LAYOUT).items.find((i) => i.id === id);
      if (!item) return;
      // A rotation is kept within (-180, 180], inside what a saved file may hold
      if ('yaw' in partial && typeof partial.yaw === 'number') partial = { ...partial, yaw: normalizeYaw(partial.yaw) };
      recordUpdate('Edit ceiling item', 'ceiling', id, item, partial, ['hidden']);
      setCeiling((l) => ({ ...l, items: l.items.map((i) => (i.id === id ? ({ ...i, ...partial } as CeilingItem) : i)) }));
    },

    removeCeilingItem(id: string) {
      if (!(get({ subscribe }).ceilingLayout ?? DEFAULT_CEILING_LAYOUT).items.some((i) => i.id === id)) return;
      history.record('Delete ceiling item');
      setCeiling((l) => ({ ...l, items: l.items.filter((i) => i.id !== id) }));
    },

    /** Copy an item one tile along (a keep-out area one tile along and up); returns the copy's id (null when the layout is full). */
    copyCeilingItem(id: string): string | null {
      const layout = get({ subscribe }).ceilingLayout ?? DEFAULT_CEILING_LAYOUT;
      const item = layout.items.find((i) => i.id === id);
      if (!item) return id;
      return this.pasteCeilingItem(item, 1, 'Copy ceiling item');
    },

    /** Add a copy of an item (a snapshot, its original may be gone), `n` tiles along; null when the layout is full. */
    pasteCeilingItem(item: CeilingItem, n = 1, label = 'Paste ceiling item'): string | null {
      const p = get({ subscribe });
      const layout = p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT;
      if (layout.items.length >= MAX_CEILING_ITEMS) return null;
      const units = get(userSettings).units;
      const g = tileGrid(layout, roomVertices(p.room), units);
      const step = unitSnap(units) * 2;
      // n tiles along, or another way when that would leave the room
      const copy = copyCeilingItemInside(item, layout, roomVertices(p.room), (g.tw || step) * n, item.kind === 'keep' ? (g.th || step) * n : 0);
      history.record(label);
      setCeiling((l) => ({ ...l, items: [...l.items, copy] }));
      return copy.id;
    },

    /** Restore a loaded layout (null: the defaults). Not an undo step. */
    setCeilingLayout(layout: CeilingLayout | null) {
      updateWithTimestamp((p) => ({ ...p, ceilingLayout: layout ?? undefined }));
    },

    // Lamp info cache (prefetched on file upload)
    getLampInfoCache,
    clearLampInfoCache,
  };

  // Re-create entities a restore needs back, under their original ids (no minting).
  async function restoreLamp(lamp: LampInstance) {
    const response = await addSessionLamp(lampToSessionLamp(lamp));
    const restored: LampInstance = { ...lamp, has_ies_file: response.has_ies_file ?? lamp.has_ies_file };
    for (const k of ['pending_ies_file', 'pending_spectrum_file', 'pending_intensity_map_file', 'pending_advanced', 'pending_remove_ies', 'pending_remove_spectrum'] as const) {
      delete restored[k];
    }
    updateWithTimestamp((p) => ({ ...p, lamps: [...p.lamps, restored] }));
    applyStateHashes(response);
    if (lamp.custom_lamp_id && lampLibrary.get(lamp.custom_lamp_id)) {
      await store.applyCustomLamp(lamp.id, lamp.custom_lamp_id);
    } else if (lamp.has_ies_file && !response.has_ies_file) {
      // An uploaded file lives only on the backend, and the delete dropped it
      syncErrors.add('Restore lamp', `${lamp.name || lamp.id} is back, but its photometry file must be uploaded again.`, 'warning');
    }
  }

  async function restoreZone(zone: CalcZone) {
    const response = await addSessionZone(zoneToSessionZone(zone, roomVertices(get({ subscribe }).room)));
    const restored: CalcZone = {
      ...zone,
      num_x: response.num_x ?? zone.num_x,
      num_y: response.num_y ?? zone.num_y,
      num_z: response.num_z ?? zone.num_z,
      x_spacing: response.x_spacing ?? zone.x_spacing,
      y_spacing: response.y_spacing ?? zone.y_spacing,
      z_spacing: response.z_spacing ?? zone.z_spacing,
    };
    updateWithTimestamp((p) => ({ ...p, zones: [...p.zones, restored] }));
    applyStateHashes(response);
  }

  async function restoreObject(obj: SceneObject) {
    const response = await addSessionObject(objectToSessionObject(obj));
    const restored: SceneObject = response.state ? { ...sessionObjectStateToSceneObject(response.state), name: obj.name } : obj;
    updateWithTimestamp((p) => ({ ...p, objects: [...p.objects, restored] }));
    applyStateHashes(response);
  }

  return store;
}

export const project = createProjectStore();

// Keep hasValidLamps in sync with project state.
/** True once the backend has photometry for the lamp (preset applied or file uploaded). */
export function lampHasPhotometry(l: LampInstance): boolean {
  return !!l.has_ies_file;
}

/** A lamp that has no fixture yet (just added): its first fixture may place it. */
export function isFreshLamp(l: LampInstance): boolean {
  return !l.preset_id && !l.custom_lamp_id && !l.has_ies_file;
}
project.subscribe((p) => hasValidLamps.set(p.lamps.some(lampHasPhotometry)));
project.subscribe((p) => hasZones.set(p.zones.length > 0));

// Register session expiration handler
// When the backend session times out, this will reinitialize with current frontend state
setSessionExpiredHandler(async () => {
  await project.reinitializeSession();
});

// Derived stores for convenience
export const room = {
  subscribe: (fn: (value: RoomConfig) => void) => {
    return project.subscribe((p) => fn(p.room));
  }
};

export const lamps = {
  subscribe: (fn: (value: LampInstance[]) => void) => {
    return project.subscribe((p) => fn(p.lamps));
  }
};

export const zones = {
  subscribe: (fn: (value: CalcZone[]) => void) => {
    return project.subscribe((p) => fn(
      p.zones.filter(z => !(z.isStandard && !p.room.useStandardZones))
    ));
  }
};

export const objects = {
  subscribe: (fn: (value: SceneObject[]) => void) => {
    return project.subscribe((p) => fn(p.objects ?? []));
  }
};

export const results = {
  subscribe: (fn: (value: Project['results']) => void) => {
    return project.subscribe((p) => fn(p.results));
  }
};

/** Report details with defaults filled in: the title follows the project name until typed. */
/** The ceiling designer's layout, with the defaults until it is changed. */
export const ceilingLayout = derived(project, ($p): CeilingLayout => $p.ceilingLayout ?? DEFAULT_CEILING_LAYOUT);
export const plotSettings = derived(project, ($p): Record<string, ZonePlotSettings> => $p.plotSettings ?? {});

export const reportMeta = derived(project, ($p): ReportMeta => ({
  title: $p.name,
  client: '',
  prepared_by: '',
  notes: '',
  ...($p.reportMeta ?? {}),
}));

// Expose store state for e2e test access (dev only)
if (import.meta.env.DEV) {
  import('$lib/stores/sessionState').then(({ sessionState }) => {
    project.subscribe((state) => {
      (window as any).__illuminate_store__ = {
        lamps: state.lamps,
        zones: state.zones,
        objects: state.objects,
        labels: state.labels,
        results: state.results,
        sessionId: sessionState.getSessionId(),
        token: sessionState.getToken(),
      };
    });
  });
}
