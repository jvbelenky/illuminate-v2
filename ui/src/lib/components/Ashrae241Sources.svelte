<script lang="ts">
	import type { Ashrae241Inputs, Ashrae241Result, Ashrae241SpaceType, CleanAirSource } from '$lib/api/contract';
	import { room, project } from '$lib/stores/project';
	import { airflowUnit, lpsTo, toLps, type LengthUnit } from '$lib/utils/unitConversion';
	import {
		DEFAULT_REFERENCE,
		MAX_SOURCES,
		ORGANISMS,
		ORGANISM_SHORT,
		RATING_OPTIONS,
		SOURCE_KINDS,
		SOURCE_LABELS,
		STATISTICS,
		filterPr,
		formatFlow,
		formatNumber,
		newSource,
		parseRating,
		std621MinLps,
		ratingOption,
		type Organism,
		type SourceKind,
		type Statistic,
	} from '$lib/utils/ashrae241';

	interface Props {
		result: Ashrae241Result | null;
		units: LengthUnit;
		spaceType: Ashrae241SpaceType | null;
		volumeM3: number;
		/** Occupants the section uses (the user's count or the 62.1 default). */
		occupants: number | null;
		areaFt2: number;
		uvColor?: string;
	}

	let { result, units, spaceType, volumeM3, occupants, areaFt2, uvColor }: Props = $props();

	// UI-only state: which source row is open, whether the organism menu is open
	let expanded = $state<number | null>(null);
	let menuOpen = $state(false);
	let menuEl = $state<HTMLDivElement | undefined>(undefined);

	const unit = $derived(airflowUnit(units));
	const inputs = $derived($room.ashrae241 ?? null);
	const sources = $derived(inputs?.sources ?? []);
	const reference = $derived(inputs?.reference ?? DEFAULT_REFERENCE);
	const hasMinimum = $derived(spaceType?.rp_cfm != null);

	// Result rows line up with the inputs only once the result has caught up
	const resultSources = $derived.by(() => {
		const rs = result?.sources ?? [];
		return rs.length === sources.length && rs.every((r, i) => r.kind === sources[i].kind) ? rs : null;
	});

	const STAT_LABEL: Record<Statistic, string> = { low: 'Low', median: 'Median', high: 'High' };

	function write(next: Partial<Ashrae241Inputs>) {
		const cur = $room.ashrae241;
		if (!cur) return;
		project.updateRoom({ ashrae241: { ...cur, ...next } });
	}

	function writeSources(next: CleanAirSource[]) {
		write({ sources: next });
	}

	function patchSource(i: number, patch: Partial<CleanAirSource>) {
		const cur = $room.ashrae241?.sources ?? [];
		writeSources(cur.map((s, k) => (k === i ? ({ ...s, ...patch } as CleanAirSource) : s)));
	}

	function addSource(kind: SourceKind) {
		const cur = $room.ashrae241?.sources ?? [];
		if (cur.length >= MAX_SOURCES) return;
		writeSources([...cur, newSource(kind, spaceType)]);
		expanded = cur.length;
	}

	function removeSource(i: number) {
		const cur = $room.ashrae241?.sources ?? [];
		writeSources(cur.filter((_, k) => k !== i));
		if (expanded === i) expanded = null;
		else if (expanded != null && expanded > i) expanded -= 1;
	}

	function pickReference(organism: Organism, statistic: Statistic) {
		menuOpen = false;
		write({ reference: { organism, statistic } });
	}

	function onWindowPointerDown(e: PointerEvent) {
		if (menuOpen && menuEl && !menuEl.contains(e.target as Node)) menuOpen = false;
	}

	function num(e: Event): number | null {
		const v = parseFloat((e.currentTarget as HTMLInputElement).value);
		return Number.isFinite(v) && v >= 0 ? v : null;
	}

	/** Like `num`, but an empty field reads as 0. */
	function numOrZero(e: Event): number | null {
		return (e.currentTarget as HTMLInputElement).value.trim() === '' ? 0 : num(e);
	}

	function isEmpty(e: Event): boolean {
		return (e.currentTarget as HTMLInputElement).value.trim() === '';
	}

	/** Display number: one decimal at most, no trailing zero. */
	function short(x: number): string {
		return String(Math.round(x * 10) / 10);
	}

	// --- outdoor air ---
	type OutdoorAir = Extract<CleanAirSource, { kind: 'outdoor_air' }>;

	function oaUnit(s: OutdoorAir): 'ach' | 'flow' {
		return s.basis === 'ach' ? 'ach' : 'flow';
	}

	/** Current outdoor-air flow in L/s, before the zone fraction. */
	function oaLps(s: OutdoorAir, i: number): number | null {
		if (s.basis === 'flow') return s.value ?? null;
		if (s.basis === 'ach') return ((s.value ?? $room.air_changes ?? 0) * volumeM3) / 3.6;
		const v = resultSources?.[i]?.v_acs;
		return v == null ? std621MinLps(spaceType, occupants, areaFt2) : v / (s.zf || 1);
	}

	function oaDisplay(s: OutdoorAir, i: number): string {
		if (s.basis === 'ach') return short(s.value ?? $room.air_changes ?? 0);
		if (s.basis === 'flow' && !s.value) return '';
		const lps = oaLps(s, i);
		return lps == null ? '' : short(lpsTo(lps, unit));
	}

	function setOaValue(i: number, s: OutdoorAir, e: Event) {
		if (isEmpty(e) && hasMinimum) {
			patchSource(i, { basis: 'std621_min', value: null });
			return;
		}
		const v = numOrZero(e);
		if (v == null) return;
		if (oaUnit(s) === 'ach') patchSource(i, { basis: 'ach', value: v });
		else patchSource(i, { basis: 'flow', value: toLps(v, unit) });
	}

	function setOaUnit(i: number, s: OutdoorAir, e: Event) {
		const next = (e.currentTarget as HTMLSelectElement).value;
		const lps = oaLps(s, i);
		if (next === 'ach') {
			// Without a flow to convert, ACH follows the room's air changes
			const ach = lps != null && volumeM3 > 0 ? Math.round(((lps * 3.6) / volumeM3) * 100) / 100 : null;
			patchSource(i, { basis: 'ach', value: ach });
		} else if (s.basis === 'ach') {
			patchSource(i, { basis: 'flow', value: lps ?? 0 });
		}
	}

	// --- filtration ---
	type Filtration = Extract<CleanAirSource, { kind: 'filtration' }>;

	function setRating(i: number, s: Filtration, k: number, e: Event) {
		const r = parseRating((e.currentTarget as HTMLSelectElement).value);
		patchSource(i, { ratings: s.ratings.map((x, j) => (j === k ? r : x)) });
	}

	function sourceLabel(s: CleanAirSource): string {
		return s.kind === 'air_cleaner' && s.label ? s.label : SOURCE_LABELS[s.kind];
	}
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

<div class="sources">
	<div class="lbl head-lbl">Clean air sources</div>

	<!-- GUV: always present -->
	<div class="src uv" style:border-left-color={uvColor}>
		<div class="src-head">
			<span class="src-name static">GUV</span>
			<div class="menu-wrap" bind:this={menuEl}>
				<button
					type="button"
					class="chip"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					onclick={() => (menuOpen = !menuOpen)}
				>{ORGANISM_SHORT[reference.organism]} · {reference.statistic} ▾</button>
				{#if menuOpen}
					<div class="menu" role="menu" tabindex="-1" onkeydown={(e) => { if (e.key === 'Escape') menuOpen = false; }}>
						{#each ORGANISMS as org (org)}
							<div class="grp" role="presentation">{org}</div>
							{#each STATISTICS as stat, k (stat)}
								{@const on = reference.organism === org && reference.statistic === stat}
								<button
									type="button"
									role="menuitemradio"
									aria-checked={on}
									aria-label="{ORGANISM_SHORT[org]} · {stat}"
									class="opt"
									class:on
									onclick={() => pickReference(org, stat)}
								>
									<span>{STAT_LABEL[stat]}</span>
									<span class="opt-v">{formatFlow(result?.v_uv_ranges?.[org]?.[k], unit)}</span>
								</button>
							{/each}
						{/each}
					</div>
				{/if}
			</div>
			<span class="v" class:muted={result?.v_uv == null}>{formatFlow(result?.v_uv, unit)}</span>
			<span class="x-slot"></span>
		</div>
	</div>

	{#each sources as s, i (i)}
		{@const open = expanded === i}
		<div class="src" class:open>
			<div class="src-head">
				<button type="button" class="src-name" aria-expanded={open} onclick={() => (expanded = open ? null : i)}>{sourceLabel(s)}</button>
				{#if !open && s.kind === 'outdoor_air' && s.basis === 'std621_min'}<span class="chip warn">62.1 min</span>{/if}
				<span class="v">{formatFlow(resultSources?.[i]?.v_acs, unit)}</span>
				<button type="button" class="x" aria-label="Remove {sourceLabel(s).toLowerCase()}" onclick={() => removeSource(i)}>✕</button>
			</div>

			{#if open}
				<div class="grid4 editor">
					{#if s.kind === 'outdoor_air'}
						<span class="lbl">Flow</span>
						<input
							class="num"
							type="number"
							min="0"
							step={oaUnit(s) === 'ach' ? 0.1 : 1}
							placeholder="0"
							aria-label="Outdoor air flow"
							value={oaDisplay(s, i)}
							onchange={(e) => setOaValue(i, s, e)}
						/>
						<span class="rs">
							{#if hasMinimum && s.basis !== 'std621_min'}
								<button type="button" class="reset" title="Reset" aria-label="Reset outdoor air" onclick={() => patchSource(i, { basis: 'std621_min', value: null })}>↺</button>
							{/if}
						</span>
						<select aria-label="Outdoor air unit" value={oaUnit(s)} onchange={(e) => setOaUnit(i, s, e)}>
							<option value="flow">{unit}</option>
							<option value="ach">ACH</option>
						</select>
						<span class="slot">{#if s.basis === 'std621_min'}<span class="chip warn">62.1 min</span>{/if}</span>
						<span class="lbl">Zone fraction</span>
						<input
							class="num"
							type="number"
							min="0.05"
							max="1"
							step="0.05"
							aria-label="Outdoor air zone fraction"
							value={s.zf}
							onchange={(e) => { const v = num(e); if (v != null && v > 0 && v <= 1) patchSource(i, { zf: v }); }}
						/>
						<span class="rs"></span>
						<span></span>
						<span class="slot"></span>
					{:else if s.kind === 'filtration'}
						{#each s.ratings as r, k (k)}
							<span class="lbl">MERV</span>
							<select aria-label="Filter rating {k + 1}" value={ratingOption(r)} onchange={(e) => setRating(i, s, k, e)}>
								{#each RATING_OPTIONS as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
							</select>
							<span class="rs"></span>
							<span class="slot-unit">
								{#if k > 0}
									<button type="button" class="x" aria-label="Remove filter {k + 1}" onclick={() => patchSource(i, { ratings: s.ratings.filter((_, j) => j !== k) })}>✕</button>
								{/if}
							</span>
							<span class="slot">{#if k === 0}<span class="chip">PR {formatNumber(filterPr(s.ratings) * 100)}%</span>{/if}</span>
						{/each}
						<span class="span-all">
							<button type="button" class="link" onclick={() => patchSource(i, { ratings: [...s.ratings, 13] })}>+ Filter in series</button>
						</span>
						<span class="lbl">Recirculated</span>
						<input
							class="num"
							type="number"
							min="0"
							step="1"
							aria-label="Recirculated flow"
							value={short(lpsTo(s.recirc_flow, unit))}
							onchange={(e) => { const v = numOrZero(e); if (v != null) patchSource(i, { recirc_flow: toLps(v, unit) }); }}
						/>
						<span class="rs"></span>
						<span class="unit">{unit}</span>
						<span class="slot"></span>
						<span class="lbl">Zone fraction</span>
						<input
							class="num"
							type="number"
							min="0.05"
							max="1"
							step="0.05"
							aria-label="Zone fraction"
							value={s.zf}
							onchange={(e) => { const v = num(e); if (v != null && v > 0 && v <= 1) patchSource(i, { zf: v }); }}
						/>
						<span class="rs"></span>
						<span></span>
						<span class="slot"></span>
					{:else if s.kind === 'air_cleaner'}
						<span class="lbl">Label</span>
						<input
							class="text span-value"
							type="text"
							maxlength="80"
							aria-label="Air cleaner label"
							value={s.label}
							onchange={(e) => patchSource(i, { label: (e.currentTarget as HTMLInputElement).value.trim() })}
						/>
						<span class="lbl">Clean airflow</span>
						<input
							class="num"
							type="number"
							min="0"
							step="1"
							aria-label="Air cleaner clean airflow"
							value={short(lpsTo(s.v_acs_lps, unit))}
							onchange={(e) => { const v = numOrZero(e); if (v != null) patchSource(i, { v_acs_lps: toLps(v, unit) }); }}
						/>
						<span class="rs"></span>
						<span class="unit">{unit}</span>
						<span class="slot"></span>
					{:else if s.kind === 'natural_ventilation'}
						<span class="lbl">Flow</span>
						<input
							class="num"
							type="number"
							min="0"
							step="1"
							aria-label="Natural vent flow"
							value={short(lpsTo(s.flow, unit))}
							onchange={(e) => { const v = numOrZero(e); if (v != null) patchSource(i, { flow: toLps(v, unit) }); }}
						/>
						<span class="rs"></span>
						<span class="unit">{unit}</span>
						<span class="slot"></span>
					{/if}
				</div>
			{/if}
		</div>
	{/each}

	{#if sources.length < MAX_SOURCES}
		<div class="add">
			<span class="plus">+</span>
			{#each SOURCE_KINDS as kind, k (kind)}
				{#if k > 0}<span class="sep">·</span>{/if}
				<button type="button" class="link" aria-label="Add {SOURCE_LABELS[kind].toLowerCase()}" onclick={() => addSource(kind)}>{SOURCE_LABELS[kind]}</button>
			{/each}
		</div>
	{/if}
</div>

<style>
	.sources {
		margin-top: 10px;
	}

	.lbl {
		font-size: 11px;
		color: var(--color-text-muted);
		margin: 0;
		min-width: 0;
		overflow-wrap: break-word;
	}

	.head-lbl {
		margin-bottom: 4px;
	}

	.src {
		background: var(--color-bg-tertiary);
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		padding: 6px 8px;
		margin: 5px 0;
		font-size: 13px;
	}

	.src.uv {
		border-left: 3px solid var(--color-info);
	}

	.src.open {
		border-color: var(--color-border);
	}

	.src-head {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 22px;
	}

	.src-name {
		background: none;
		border: 0;
		padding: 0;
		color: var(--color-text);
		font: inherit;
		cursor: pointer;
		text-align: left;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.src-name.static {
		cursor: default;
	}

	.v {
		margin-left: auto;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}

	.v.muted {
		color: var(--color-text-muted);
	}

	.x,
	.x-slot {
		width: 16px;
		flex: none;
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

	button.chip {
		cursor: pointer;
	}

	.chip.warn {
		background: var(--color-warning-bg);
		color: var(--color-near-limit);
	}

	.menu-wrap {
		position: relative;
	}

	.menu {
		position: absolute;
		z-index: 20;
		top: calc(100% + 3px);
		left: 0;
		width: 180px;
		padding-bottom: 4px;
		background: var(--color-bg-input);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
		font-size: 12.5px;
	}

	.grp {
		padding: 6px 8px 2px;
		font-size: 10.5px;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--color-text-muted);
	}

	.opt {
		display: flex;
		justify-content: space-between;
		width: 100%;
		padding: 4px 8px;
		background: none;
		border: 0;
		color: var(--color-text);
		font: inherit;
		cursor: pointer;
		text-align: left;
	}

	.opt:hover,
	.opt.on {
		background: var(--color-bg-tertiary);
	}

	.opt.on {
		font-weight: 700;
	}

	.opt-v {
		font-variant-numeric: tabular-nums;
		color: var(--color-text-muted);
	}

	/* label | value | reset | unit | tag: fixed tracks so a reset or chip never shifts the other columns */
	.grid4 {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 72px 16px 58px 108px;
		gap: 6px;
		align-items: center;
	}

	.editor {
		margin-top: 6px;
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

	.slot-unit {
		display: flex;
		justify-content: center;
	}

	.span-all {
		grid-column: 1 / -1;
	}

	.span-value {
		grid-column: 2 / -1;
	}

	.unit {
		font-size: 12px;
		color: var(--color-text-muted);
	}

	input.num,
	input.text,
	select {
		width: 100%;
		min-width: 0;
		margin: 0;
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
	}

	input.num,
	input.text {
		padding: 4px 6px;
		font: 13px var(--font-sans);
	}

	input.num {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}

	select {
		padding: 3px 4px;
		font: 12px var(--font-sans);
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

	.add {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		padding: 4px 0;
		font-size: 12px;
		color: var(--color-text-muted);
	}

	.link {
		background: none;
		border: 0;
		padding: 0;
		color: var(--color-highlight);
		font: inherit;
		font-size: 12px;
		cursor: pointer;
	}

	.link:hover {
		text-decoration: underline;
	}
</style>
