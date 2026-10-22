<script lang="ts">
	import { onMount } from 'svelte';
	import type { Ashrae241Inputs, Ashrae241SpaceTypes } from '$lib/api/contract';
	import { getAshrae241SpaceTypes } from '$lib/api/client';
	import { room, lamps, project } from '$lib/stores/project';
	import { userSettings } from '$lib/stores/settings';
	import { ashrae241Result, ashrae241Error } from '$lib/stores/ashrae241';
	import { roomFloorArea } from '$lib/utils/roomGeometry';
	import { UNIT_INFO, LPS_PER_CFM, densityPer, floorAreaDensityLabel, metersPerUnit, roomVolumeM3 } from '$lib/utils/unitConversion';
	import { lampWavelength, wavelengthToColor } from '$lib/utils/wavelengthColor';
	import { DEFAULT_REFERENCE, defaultInputs, formatNumber, withSpaceType } from '$lib/utils/ashrae241';
	import SpaceTypeCombobox from './SpaceTypeCombobox.svelte';
	import Ashrae241Sources from './Ashrae241Sources.svelte';
	import Ashrae241Verdict from './Ashrae241Verdict.svelte';

	interface Props {
		open: boolean;
		ontoggle: () => void;
		stale: boolean;
	}

	let { open, ontoggle, stale }: Props = $props();

	// Static tables from the API (not store state)
	let tables = $state<Ashrae241SpaceTypes | null>(null);
	onMount(() => {
		getAshrae241SpaceTypes().then((t) => (tables = t), () => {});
	});

	const units = $derived($userSettings.units);
	const metric = $derived(UNIT_INFO[units].metric);
	const inputs = $derived($room.ashrae241 ?? null);
	const result = $derived(inputs ? $ashrae241Result : null);

	const spaceType = $derived(tables?.space_types.find((s) => s.name === inputs?.space_type) ?? null);
	const category = $derived(tables?.categories.find((c) => c.name === spaceType?.category) ?? null);

	const areaM2 = $derived(roomFloorArea($room) * metersPerUnit(units) ** 2);
	const areaFt2 = $derived(areaM2 / UNIT_INFO.feet.metersPerUnit ** 2);
	const volumeM3 = $derived(roomVolumeM3($room, units));

	// Occupants: the user's count, else the 62.1 default density times the floor area
	const defaultOccupants = $derived(
		spaceType?.density_per_1000ft2 ? (spaceType.density_per_1000ft2 * areaFt2) / 1000 : null,
	);
	const occupants = $derived(inputs?.occupants ?? defaultOccupants);
	const occupantsRequired = $derived(occupants == null || occupants <= 0);
	const occupantsDisplay = $derived(
		inputs?.occupants != null ? inputs.occupants : defaultOccupants != null ? Math.round(defaultOccupants * 10) / 10 : '',
	);
	const occupantsChanged = $derived(
		inputs?.occupants != null && defaultOccupants != null && Math.abs(inputs.occupants - defaultOccupants) > 0.05,
	);
	const density = $derived(occupants != null && occupants > 0 && areaM2 > 0 ? densityPer(occupants, areaM2, units) : null);

	const vocalDefault = $derived(spaceType?.vocalization ?? false);
	const vocalOn = $derived(inputs?.vocalization ?? vocalDefault);

	const ecaiLabel = $derived.by(() => {
		if (!category) return '241: —';
		const cfm = category.ecai_cfm * (vocalOn ? 2 : 1);
		return metric
			? `241: ${category.name} · ${formatNumber(cfm * LPS_PER_CFM, 1)} L/s/p`
			: `241: ${category.name} · ${formatNumber(cfm)} cfm/p`;
	});

	const uvColor = $derived.by(() => {
		const lamp = $lamps.find((l) => l.enabled !== false);
		const wl = lamp ? lampWavelength(lamp) : null;
		return wl == null ? undefined : wavelengthToColor(wl);
	});

	function write(next: Partial<Ashrae241Inputs>) {
		const cur = $room.ashrae241;
		if (!cur) return;
		project.updateRoom({ ashrae241: { ...cur, ...next } });
	}

	function selectSpaceType(name: string) {
		const st = tables?.space_types.find((s) => s.name === name);
		if (!st) return;
		const cur = $room.ashrae241;
		if (!cur) project.updateRoom({ ashrae241: defaultInputs(st) });
		else if (cur.space_type !== name) project.updateRoom({ ashrae241: withSpaceType(cur, st) });
	}

	function onOccupantsInput(e: Event) {
		const v = parseFloat((e.currentTarget as HTMLInputElement).value);
		if (Number.isFinite(v) && v >= 0) write({ occupants: v });
	}

	function onOccupantsChange(e: Event) {
		const raw = (e.currentTarget as HTMLInputElement).value.trim();
		if (raw === '') write({ occupants: null });
	}

	function toggleVocalization() {
		const next = !vocalOn;
		write({ vocalization: next === vocalDefault ? null : next });
	}

	function formatDensity(d: number): string {
		return formatNumber(d, d < 10 ? 1 : 0);
	}
</script>

<section class="a241-section stale-wrapper">
	{#if stale}<div class="stale-overlay"></div>{/if}
	<button type="button" class="section-toggle" aria-expanded={open} onclick={ontoggle}>
		<span class="chevron">{open ? '▼' : '▶'}</span>
		<h4 class="section-title">ASHRAE 241</h4>
	</button>

	{#if open}
		<div class="field">
			<label class="lbl" for="a241-space-type">Space type (ASHRAE 62.1 Category)</label>
			<div class="st-row">
				<SpaceTypeCombobox
					id="a241-space-type"
					value={inputs?.space_type ?? null}
					spaceTypes={tables?.space_types ?? []}
					onselect={selectSpaceType}
				/>
				<span class="x-slot">
					{#if inputs}
						<button type="button" class="x" aria-label="Remove ASHRAE 241 inputs" onclick={() => project.updateRoom({ ashrae241: null })}>✕</button>
					{/if}
				</span>
			</div>
		</div>
		<div class="chip-line"><span class="chip">{ecaiLabel}</span></div>

		{#if inputs}
			<div class="grid4 rows">
				<div class="row" data-row="occupants">
					<label class="lbl" for="a241-occupants">Occupants</label>
					<input
						id="a241-occupants"
						class="num"
						class:need={occupantsRequired}
						type="number"
						min="0"
						step="1"
						value={occupantsDisplay}
						oninput={onOccupantsInput}
						onchange={onOccupantsChange}
					/>
					<span class="rs">
						{#if occupantsChanged}
							<button type="button" class="reset" title="Reset" aria-label="Reset occupants" onclick={() => write({ occupants: null })}>↺</button>
						{/if}
					</span>
					<span class="unit"></span>
					<span class="slot">
						{#if occupantsRequired}
							<span class="chip warn">required</span>
						{:else if density != null}
							<span class="chip">{formatDensity(density)} {floorAreaDensityLabel(units)}</span>
						{/if}
					</span>
				</div>

				<div class="row" data-row="vocalization">
					<span class="lbl" id="a241-voc-label">Group vocalization</span>
					<button type="button" class="chip toggle" aria-labelledby="a241-voc-label" aria-pressed={vocalOn} onclick={toggleVocalization}>
						{vocalOn ? '×2' : '×1'}
					</button>
					<span class="rs">
						{#if inputs.vocalization != null}
							<button type="button" class="reset" title="Reset" aria-label="Reset group vocalization" onclick={() => write({ vocalization: null })}>↺</button>
						{/if}
					</span>
					<span class="unit"></span>
					<span class="slot"></span>
				</div>
			</div>

			<Ashrae241Sources {result} {units} {spaceType} {volumeM3} occupants={occupants ?? null} {areaFt2} {uvColor} />

			{#if result}
				<div class="stale-wrapper" data-testid="a241-verdict">
					{#if $ashrae241Error}<div class="stale-overlay"></div>{/if}
					<Ashrae241Verdict {result} {units} organism={inputs.reference?.organism ?? DEFAULT_REFERENCE.organism} {uvColor} />
				</div>
			{/if}
			{#if $ashrae241Error}
				<div class="chip-line"><span class="chip bad" title={$ashrae241Error}>Error</span></div>
			{/if}
		{/if}
	{/if}
</section>

<style>
	/* Section frame: matches the other ZoneStatsPanel sections */
	.a241-section {
		margin-bottom: var(--spacing-lg);
		padding-bottom: var(--spacing-md);
		border-bottom: 1px solid var(--color-border);
	}

	.stale-wrapper {
		position: relative;
	}

	.stale-overlay {
		position: absolute;
		inset: 0;
		background: var(--color-bg);
		opacity: 0.7;
		z-index: 10;
		pointer-events: none;
		border-radius: var(--radius-sm);
	}

	.section-toggle {
		display: flex;
		align-items: center;
		gap: var(--spacing-xs);
		background: none;
		border: none;
		padding: 0;
		cursor: pointer;
		color: inherit;
		text-align: left;
	}

	.section-toggle[aria-expanded='true'] {
		margin-bottom: var(--spacing-md);
	}

	.section-title {
		margin: 0;
		font-size: var(--font-size-sm);
		font-weight: 600;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.chevron {
		font-size: 0.65em;
		color: var(--color-text-muted);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.lbl {
		display: block;
		margin: 0;
		font-size: 11px;
		color: var(--color-text-muted);
		min-width: 0;
		overflow-wrap: break-word;
	}

	/* combobox | remove: the ✕ column is reserved so the field never resizes */
	.st-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 16px;
		gap: 6px;
		align-items: center;
	}

	.x-slot {
		display: flex;
		justify-content: center;
	}

	.x {
		background: none;
		border: 0;
		padding: 0;
		color: var(--color-text-muted);
		cursor: pointer;
		font-size: 12px;
		line-height: 1;
	}

	.x:hover {
		color: var(--color-text);
	}

	.chip-line {
		display: flex;
		margin-top: 6px;
	}

	.chip {
		font-size: 10.5px;
		padding: 2px 7px;
		border-radius: 10px;
		border: 0;
		background: color-mix(in srgb, var(--color-info) 18%, var(--color-bg-secondary));
		color: var(--color-text);
		white-space: nowrap;
		font-family: var(--font-sans);
		font-variant-numeric: tabular-nums;
	}

	.chip.warn {
		background: var(--color-warning-bg);
		color: var(--color-near-limit);
	}

	.chip.bad {
		background: var(--color-error-bg);
		color: var(--color-non-compliant);
	}

	.chip.toggle {
		justify-self: start;
		cursor: pointer;
	}

	/* label | value | reset | unit | tag: fixed tracks so a reset or chip never shifts the other columns */
	.grid4 {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 72px 16px 58px 108px;
		gap: 6px;
		align-items: center;
	}

	.rows {
		margin-top: 10px;
	}

	.row {
		display: contents;
	}

	.rs {
		display: flex;
		justify-content: center;
	}

	.slot {
		display: flex;
		align-items: center;
		gap: 2px;
		min-width: 0;
		overflow: hidden;
	}

	input.num {
		width: 100%;
		min-width: 0;
		margin: 0;
		padding: 4px 6px;
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font: 13px var(--font-sans);
		text-align: right;
		font-variant-numeric: tabular-nums;
	}

	input.num.need {
		border-color: var(--color-near-limit);
	}

	.reset {
		background: none;
		border: 0;
		padding: 0 2px;
		color: var(--color-text-muted);
		cursor: pointer;
		font-size: 13px;
		line-height: 1;
	}

	.reset:hover {
		color: var(--color-text);
	}
</style>
