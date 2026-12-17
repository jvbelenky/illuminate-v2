/**
 * User settings store for persistent preferences across sessions.
 * Backed by localStorage (separate from per-project sessionStorage).
 */

import { writable } from 'svelte/store';
import { browser } from '$app/environment';
import type { LampType, PlaneCalcMode, ZoneDisplayMode } from '$lib/types/project';
import { ROOM_DEFAULTS } from '$lib/types/project';
import type { PlacementMode } from '$lib/utils/lampPlacement';
import type { GuvStandard } from '$lib/api/contract';
import { DEFAULT_DOCK, openingDock, type DockLayout } from '$lib/workspace/dockLayout';
import { DEFAULT_UNITS, toLengthUnit, type LengthUnit } from '$lib/utils/unitConversion';

/** What scrolling and a drag on empty space do in the 2D plan. */
export type PlanNavMode = 'hand' | 'zoom';

export interface UserSettings {
  // Zone defaults
  zoneType: 'plane' | 'volume' | 'point';
  planeDisplayMode: ZoneDisplayMode;
  volumeDisplayMode: ZoneDisplayMode;
  zoneOffset: boolean;
  zoneCalcMode: PlaneCalcMode;
  zoneDose: boolean;
  zoneHours: number;
  zoneMinutes: number;
  zoneSeconds: number;

  // Display defaults
  colormap: string;
  precision: number;
  showDimensions: boolean;
  showGrid: boolean;
  showFloorPlanImage: boolean;
  showPhotometricWebs: boolean;
  showXYZMarker: boolean;
  showLampLabels: boolean;
  showCalcPointLabels: boolean;
  globalHeatmapNormalization: boolean;

  // Room defaults
  units: LengthUnit;       // Live display preference (set via sidebar)
  defaultUnits: LengthUnit; // Default units for new rooms (set via Settings)
  standard: GuvStandard;
  roomX: number;
  roomY: number;
  roomZ: number;
  reflectance: number;
  airChanges: number;
  enableReflectance: boolean;
  useStandardZones: boolean;

  // Behavior
  autoRecalculate: boolean;
  /** Show the "how do you want to start" chooser on a fresh project. */
  showStartChooser: boolean;
  /** Warn before reflections are turned on. */
  warnEnableReflections: boolean;

  // Lamp defaults
  lampType: LampType;
  lampPlacement: PlacementMode;
  lampPreset: string;  // preset_id for new lamps of lampType ('' = none, or a preset id of that type)

  // Results defaults
  resultSpecies: string[];  // species names for results figure
  summarySpecies: string;   // pathogen shown in the Results summary

  // PDF report dialog
  reportCoverView: 'current' | 'iso-front-left' | 'top' | 'front';

  // Workspace layout
  workspaceDock: DockLayout;

  // 2D plan navigation
  planNavMode: PlanNavMode;
}

export const SETTINGS_DEFAULTS: UserSettings = {
  // Zone defaults
  zoneType: 'plane',
  planeDisplayMode: 'heatmap',
  volumeDisplayMode: 'heatmap',
  zoneOffset: true,
  zoneCalcMode: 'planar_normal',
  zoneDose: false,
  zoneHours: 8,
  zoneMinutes: 0,
  zoneSeconds: 0,

  // Display defaults
  colormap: ROOM_DEFAULTS.colormap,
  precision: ROOM_DEFAULTS.precision,
  showDimensions: ROOM_DEFAULTS.showDimensions,
  showGrid: ROOM_DEFAULTS.showGrid,
  showFloorPlanImage: ROOM_DEFAULTS.showFloorPlanImage,
  showPhotometricWebs: ROOM_DEFAULTS.showPhotometricWebs,
  showXYZMarker: ROOM_DEFAULTS.showXYZMarker,
  showLampLabels: ROOM_DEFAULTS.showLampLabels,
  showCalcPointLabels: ROOM_DEFAULTS.showCalcPointLabels,
  globalHeatmapNormalization: ROOM_DEFAULTS.globalHeatmapNormalization,

  // Room defaults
  units: DEFAULT_UNITS,
  defaultUnits: DEFAULT_UNITS,
  standard: ROOM_DEFAULTS.standard,
  roomX: ROOM_DEFAULTS.x,
  roomY: ROOM_DEFAULTS.y,
  roomZ: ROOM_DEFAULTS.z,
  reflectance: ROOM_DEFAULTS.reflectance,
  airChanges: ROOM_DEFAULTS.air_changes,
  enableReflectance: ROOM_DEFAULTS.enable_reflectance,
  useStandardZones: ROOM_DEFAULTS.useStandardZones,

  // Behavior
  autoRecalculate: false,
  showStartChooser: true,
  warnEnableReflections: true,

  // Lamp defaults
  lampType: 'krcl_222',
  lampPlacement: 'downlight',
  lampPreset: '',  // None selected

  // Results defaults
  resultSpecies: ['Human coronavirus', 'Influenza virus', 'Staphylococcus aureus'],
  summarySpecies: 'Human coronavirus',

  // PDF report dialog
  reportCoverView: 'current',

  // Workspace layout
  workspaceDock: DEFAULT_DOCK,

  // 2D plan navigation
  planNavMode: 'hand',
};

const STORAGE_KEY = 'illuminate-settings';

function loadSettings(): UserSettings {
  if (!browser) return { ...SETTINGS_DEFAULTS };

  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      // Migrate old single zoneDisplayMode to separate plane/volume modes
      if (parsed.zoneDisplayMode && !parsed.planeDisplayMode) {
        parsed.planeDisplayMode = parsed.zoneDisplayMode;
        parsed.volumeDisplayMode = parsed.zoneDisplayMode;
        delete parsed.zoneDisplayMode;
      }
      // Migrate standalone autorecalculate localStorage key
      if (parsed.autoRecalculate === undefined) {
        const legacyAutoRecalc = localStorage.getItem('illuminate_autorecalculate');
        if (legacyAutoRecalc !== null) {
          parsed.autoRecalculate = legacyAutoRecalc === 'true';
          localStorage.removeItem('illuminate_autorecalculate');
        }
      }
      // Migrate old short standard names to canonical PhotStandard labels
      const standardMigration: Record<string, string> = {
        'ACGIH': 'ANSI IES RP 27.1-22 (ACGIH Limits)',
        'ACGIH-UL8802': 'UL8802 (ACGIH Limits)',
        'ICNIRP': 'IEC 62471-6:2022 (ICNIRP Limits)',
      };
      if (parsed.standard && standardMigration[parsed.standard]) {
        parsed.standard = standardMigration[parsed.standard];
      }
      // The default preset was 222 nm only (lampPreset222); it now covers every lamp type
      if (parsed.lampPreset222 !== undefined) {
        if (parsed.lampPreset === undefined) parsed.lampPreset = parsed.lampPreset222;
        delete parsed.lampPreset222;
      }
      if (parsed.lampPreset === 'nukit_torch') parsed.lampPreset = 'nukit_torch_v1';
      // Ensure defaultUnits exists (backfill from units)
      if (parsed.defaultUnits === undefined && parsed.units) {
        parsed.defaultUnits = parsed.units;
      }
      // Unknown unit strings (an old build, a hand-edited value) fall back to meters
      if (parsed.units !== undefined) parsed.units = toLengthUnit(parsed.units);
      if (parsed.defaultUnits !== undefined) parsed.defaultUnits = toLengthUnit(parsed.defaultUnits);
      // An unknown navigation mode falls back to Hand
      if (parsed.planNavMode !== undefined && parsed.planNavMode !== 'hand' && parsed.planNavMode !== 'zoom') parsed.planNavMode = 'hand';

      // The old layout keys are dropped; the dock is validated whole, and opens on 2D
      // unless the user chose the main view
      for (const k of ['workspaceLayout', 'workspaceSwap', 'workspaceSplit', 'workspaceInset', 'workspaceInsetHidden']) delete parsed[k];
      parsed.workspaceDock = openingDock(parsed.workspaceDock);

      // Merge with defaults for forward compatibility (new settings get defaults)
      const result = { ...SETTINGS_DEFAULTS, ...parsed };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(result));
      return result;
    }
  } catch (e) {
    console.warn('[settings] Failed to load from localStorage:', e);
  }

  return { ...SETTINGS_DEFAULTS };
}

function saveSettings(settings: UserSettings) {
  if (!browser) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.warn('[settings] Failed to save to localStorage:', e);
  }
}

function createSettingsStore() {
  const { subscribe, set, update } = writable<UserSettings>(loadSettings());

  return {
    subscribe,
    set: (settings: UserSettings) => {
      saveSettings(settings);
      set(settings);
    },
    update: (fn: (settings: UserSettings) => UserSettings) => {
      update(current => {
        const updated = fn(current);
        saveSettings(updated);
        return updated;
      });
    },
    reset: () => {
      const defaults = { ...SETTINGS_DEFAULTS };
      saveSettings(defaults);
      set(defaults);
    },
  };
}

export const userSettings = createSettingsStore();
