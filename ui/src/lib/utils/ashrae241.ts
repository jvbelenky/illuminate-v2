/**
 * ASHRAE 241 helpers shared by the results-panel section: defaults that mirror
 * guv-calcs `Ashrae241Inputs.default`, Table 7-1 filter removal, labels and
 * number formatting. Flows are stored in L/s and shown in the airflow unit.
 */
import type { Ashrae241Inputs, Ashrae241Result, Ashrae241SpaceType, CleanAirSource } from '$lib/api/contract';
import { LPS_PER_CFM, lpsTo, type AirflowUnit } from './unitConversion';

export type Organism = NonNullable<Ashrae241Inputs['reference']>['organism'];
export type Statistic = NonNullable<Ashrae241Inputs['reference']>['statistic'];
export type SourceKind = CleanAirSource['kind'];
export type FilterRating = number | 'HEPA';

export const ORGANISMS: readonly Organism[] = ['Human coronavirus', 'Phage MS2'];
export const STATISTICS: readonly Statistic[] = ['low', 'median', 'high'];
export const DEFAULT_REFERENCE = { organism: 'Phage MS2', statistic: 'median' } as const;

export const ORGANISM_SHORT: Record<Organism, string> = {
  'Human coronavirus': 'HCoV',
  'Phage MS2': 'MS2',
};

export const SOURCE_LABELS: Record<SourceKind, string> = {
  outdoor_air: 'Outdoor air',
  filtration: 'Filter',
  air_cleaner: 'Air cleaner',
  natural_ventilation: 'Natural vent',
};

export const SOURCE_KINDS: readonly SourceKind[] = ['outdoor_air', 'filtration', 'air_cleaner', 'natural_ventilation'];

/** guv-calcs caps a room at 20 sources. */
export const MAX_SOURCES = 20;

export function defaultOutdoorAir(): CleanAirSource {
  return { kind: 'outdoor_air', basis: 'std621_min', value: null, zf: 1 };
}

/** A new source of `kind`; outdoor air is the 62.1 minimum where the row has one, else empty. */
export function newSource(kind: SourceKind, spaceType: Ashrae241SpaceType | null): CleanAirSource {
  switch (kind) {
    case 'outdoor_air':
      return spaceType?.rp_cfm != null ? defaultOutdoorAir() : { kind, basis: 'flow', value: 0, zf: 1 };
    case 'filtration':
      return { kind, ratings: [13], recirc_flow: 0, zf: 1 };
    case 'air_cleaner':
      return { kind, v_acs_lps: 0, label: '' };
    case 'natural_ventilation':
      return { kind, flow: 0 };
  }
}

/**
 * The Std 62.1 minimum outdoor air in L/s before the zone fraction
 * (Rp·P + Ra·A), counting area only without occupants; null where the row has none.
 */
export function std621MinLps(
  spaceType: Ashrae241SpaceType | null,
  occupants: number | null,
  areaFt2: number,
): number | null {
  if (spaceType?.rp_cfm == null || spaceType.ra_cfm_ft2 == null) return null;
  const p = occupants != null && occupants > 0 ? occupants : 0;
  return (spaceType.rp_cfm * p + spaceType.ra_cfm_ft2 * areaFt2) * LPS_PER_CFM;
}

/** Mirrors guv-calcs `Ashrae241Inputs.default(space_type)`. */
export function defaultInputs(spaceType: Ashrae241SpaceType): Ashrae241Inputs {
  return {
    space_type: spaceType.name,
    occupants: null,
    vocalization: null,
    sources: spaceType.rp_cfm != null ? [defaultOutdoorAir()] : [],
    reference: { ...DEFAULT_REFERENCE },
  };
}

/**
 * Inputs after switching space type: overrides and sources are kept, except
 * that a 62.1-minimum outdoor air becomes an empty flow on a row without one.
 */
export function withSpaceType(inputs: Ashrae241Inputs, spaceType: Ashrae241SpaceType): Ashrae241Inputs {
  const sources = (inputs.sources ?? []).map((s) =>
    s.kind === 'outdoor_air' && s.basis === 'std621_min' && spaceType.rp_cfm == null
      ? { ...s, basis: 'flow' as const, value: 0 }
      : s,
  );
  return { ...inputs, space_type: spaceType.name, sources };
}

// Table 7-1 particle removal by MERV rating; below 11 counts as nothing.
const MERV_PR: Record<number, number> = { 11: 0.6, 12: 0.71, 13: 0.77, 14: 0.88, 15: 0.91, 16: 0.95 };
const HEPA_PR = 0.99;

/** Choices for the rating select: `≤10` stands for every rating below 11. */
export const RATING_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '10', label: '≤10' },
  ...[11, 12, 13, 14, 15, 16].map((m) => ({ value: String(m), label: String(m) })),
  { value: 'HEPA', label: 'HEPA' },
];

export function ratingOption(rating: FilterRating): string {
  if (rating === 'HEPA') return 'HEPA';
  return rating <= 10 ? '10' : String(rating);
}

export function parseRating(option: string): FilterRating {
  return option === 'HEPA' ? 'HEPA' : Number(option);
}

export function mervPr(rating: FilterRating): number {
  return rating === 'HEPA' ? HEPA_PR : (MERV_PR[rating] ?? 0);
}

/** Filters in series: 1 − ∏(1 − PR). */
export function filterPr(ratings: readonly FilterRating[]): number {
  return 1 - ratings.reduce<number>((rest, r) => rest * (1 - mervPr(r)), 1);
}

const intFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function formatNumber(value: number | null | undefined, decimals = 0): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (decimals === 0) return intFormat.format(value);
  return value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** A flow in L/s, shown in the airflow unit without the unit. */
export function formatFlow(lps: number | null | undefined, unit: AirflowUnit): string {
  return lps == null ? '—' : formatNumber(lpsTo(lps, unit));
}

/** Signed flow with a true minus: `+120`, `−1,202`. */
export function formatSignedFlow(lps: number | null | undefined, unit: AirflowUnit): string {
  if (lps == null || !Number.isFinite(lps)) return '—';
  const v = Math.round(lpsTo(lps, unit));
  if (v === 0) return '0';
  return (v > 0 ? '+' : '−') + intFormat.format(Math.abs(v));
}

export type VerdictTone = 'pass' | 'fail' | 'warn' | 'none';

export function verdict(result: Ashrae241Result): { title: string; word: string; tone: VerdictTone } {
  if (result.airflow_status === 'compliant') return { title: 'Meets ASHRAE 241', word: 'Meets', tone: 'pass' };
  if (result.airflow_status === 'non_compliant') {
    return { title: 'Does not meet ASHRAE 241', word: 'Does not meet', tone: 'fail' };
  }
  if (result.incomplete_reason === 'not_calculated') return { title: 'Not calculated', word: 'Not calculated', tone: 'none' };
  return { title: 'Incomplete', word: 'Incomplete', tone: 'warn' };
}

export function uvSafetyLabel(status: Ashrae241Result['uv_safety_status']): string {
  return status === 'pass' ? 'Pass' : status === 'fail' ? 'Fail' : '—';
}

/** Wavelengths (nm) the `no_kdata` assumptions name. */
export function missingWavelengths(result: Ashrae241Result): number[] {
  return result.assumptions
    .filter((a) => a.code === 'no_kdata' && a.params?.wavelength != null)
    .map((a) => Number(a.params!.wavelength));
}
