<script lang="ts">
	import type { Ashrae241Result } from '$lib/api/contract';
	import { airflowUnit, type LengthUnit } from '$lib/utils/unitConversion';
	import {
		ORGANISM_SHORT,
		formatFlow,
		formatNumber,
		formatSignedFlow,
		missingWavelengths,
		uvSafetyLabel,
		verdict,
		type Organism,
	} from '$lib/utils/ashrae241';

	interface Props {
		result: Ashrae241Result;
		units: LengthUnit;
		/** One line for the Summary: status word, margin, UV safety. */
		compact?: boolean;
		/** Reference organism for the low–high range. */
		organism?: Organism;
		/** Fill of the UV share of the bar (the lamps' wavelength color). */
		uvColor?: string;
	}

	let { result, units, compact = false, organism = 'Phage MS2', uvColor }: Props = $props();

	const unit = $derived(airflowUnit(units));
	const v = $derived(verdict(result));
	const missing = $derived(missingWavelengths(result));
	const range = $derived(result.v_uv_ranges?.[organism] ?? null);

	// Bar scale: the larger of required and supplied, with headroom so the marker never sits on the edge
	const nonUv = $derived(Math.max(0, result.v_supplied - (result.v_uv ?? 0)));
	const scale = $derived(Math.max(result.v_ecai ?? 0, result.v_supplied) * 1.1 || 1);
	const pct = (x: number) => Math.min(100, (x / scale) * 100);
</script>

{#if compact}
	<div class="compact">
		<span class="c-label">ASHRAE 241</span>
		<span class="c-value">
			<span class="c-word tone-{v.tone}">{v.word}</span>
			{#if result.margin != null}<span class="sep">{' · '}</span><span>{formatSignedFlow(result.margin, unit)} {unit}</span>{/if}
			{#if result.uv_safety_status !== 'not_calculated'}<span class="sep">{' · '}</span><span class="tone-{result.uv_safety_status === 'pass' ? 'pass' : 'fail'}">UV {uvSafetyLabel(result.uv_safety_status)}</span>{/if}
		</span>
	</div>
{:else}
	<div class="verdict-box">
		<div class="bar" role="img" aria-label="Required {formatFlow(result.v_ecai, unit)} {unit}, supplied {formatFlow(result.v_supplied, unit)} {unit}">
			<i class="seg air" style:width="{pct(nonUv)}%"></i>
			{#if result.v_uv}<i class="seg uv" style:width="{pct(result.v_uv)}%" style:background={uvColor}></i>{/if}
			{#if result.v_ecai != null}<span class="req" style:left="{pct(result.v_ecai)}%"></span>{/if}
		</div>
		<div class="tot">
			<span>Required <b>{formatFlow(result.v_ecai, unit)}</b></span>
			<span>Supplied <b>{formatFlow(result.v_supplied, unit)}</b> {unit}</span>
		</div>

		<div class="verdict tone-{v.tone}">
			<div class="title">{v.title}</div>
			<div class="vgrid">
				<div>Airflow margin<b class="tone-{result.margin == null ? 'none' : result.margin >= 0 ? 'pass' : 'fail'}">{result.margin == null ? '—' : `${formatSignedFlow(result.margin, unit)} ${unit}`}</b></div>
				<div>UV safety (ACGIH)<b class="tone-{result.uv_safety_status === 'pass' ? 'pass' : result.uv_safety_status === 'fail' ? 'fail' : 'none'}">{uvSafetyLabel(result.uv_safety_status)}</b></div>
				<div>eACH-UV needed<b data-testid="each-uv-needed">{formatNumber(result.required_each_uv, 1)}</b></div>
				<div>{ORGANISM_SHORT[organism]} low–high<b>{range ? `${formatFlow(range[0], unit)}–${formatFlow(range[2], unit)}` : '—'}</b></div>
			</div>
			{#if missing.length > 0}
				<div class="chips">
					{#each missing as wl (wl)}
						<span class="chip warn">{formatNumber(wl, Number.isInteger(wl) ? 0 : 1)} nm: no data</span>
					{/each}
				</div>
			{/if}
		</div>
	</div>
{/if}

<style>
	.verdict-box {
		margin-top: var(--spacing-sm);
	}

	.bar {
		position: relative;
		display: flex;
		height: 10px;
		margin: var(--spacing-sm) 0 4px;
		border-radius: 5px;
		background: var(--color-bg-input);
		border: 1px solid var(--color-border);
	}

	.seg {
		display: block;
		height: 100%;
	}

	.seg:first-child {
		border-radius: 4px 0 0 4px;
	}

	.seg.air {
		background: var(--color-text-muted);
	}

	.seg.uv {
		background: var(--color-info);
	}

	.req {
		position: absolute;
		top: -4px;
		bottom: -4px;
		width: 2px;
		margin-left: -1px;
		background: var(--color-text);
	}

	.tot {
		display: flex;
		justify-content: space-between;
		font-size: var(--font-size-sm);
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums;
	}

	.tot b {
		color: var(--color-text);
	}

	.verdict {
		margin-top: var(--spacing-sm);
		padding: var(--spacing-sm);
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		background: var(--color-bg);
		text-align: center;
	}

	.verdict.tone-pass {
		border-color: color-mix(in srgb, var(--color-success) 45%, transparent);
		background: color-mix(in srgb, var(--color-success) 10%, var(--color-bg));
	}

	.verdict.tone-fail {
		border-color: color-mix(in srgb, var(--color-non-compliant) 45%, transparent);
		background: color-mix(in srgb, var(--color-non-compliant) 10%, var(--color-bg));
	}

	.verdict.tone-warn {
		border-color: color-mix(in srgb, var(--color-near-limit) 45%, transparent);
	}

	.title {
		font-weight: 700;
		font-size: var(--font-size-base);
		color: var(--color-text-muted);
	}

	.verdict.tone-pass .title {
		color: var(--color-success);
	}

	.verdict.tone-fail .title {
		color: var(--color-non-compliant);
	}

	.verdict.tone-warn .title {
		color: var(--color-near-limit);
	}

	.vgrid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 6px 8px;
		margin-top: 6px;
		font-size: var(--font-size-sm);
		color: var(--color-text-muted);
	}

	.vgrid b {
		display: block;
		font-size: 15px;
		color: var(--color-text);
		font-variant-numeric: tabular-nums;
	}

	.vgrid b.tone-pass,
	.c-value .tone-pass {
		color: var(--color-success);
	}

	.vgrid b.tone-fail,
	.c-value .tone-fail {
		color: var(--color-non-compliant);
	}

	.chips {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 4px;
		margin-top: 6px;
	}

	.chip {
		font-size: 10.5px;
		padding: 2px 7px;
		border-radius: 10px;
		white-space: nowrap;
	}

	.chip.warn {
		background: var(--color-warning-bg);
		color: var(--color-near-limit);
	}

	.compact {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: var(--spacing-sm);
		padding: var(--spacing-xs) 0;
	}

	.c-label {
		font-size: var(--font-size-base);
		color: var(--color-text);
		white-space: nowrap;
	}

	.c-value {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		font-family: var(--font-mono);
		font-size: var(--font-size-sm);
		font-variant-numeric: tabular-nums;
	}

	.c-word {
		font-weight: 600;
	}

	.c-word.tone-none {
		color: var(--color-text-muted);
	}

	.c-word.tone-warn {
		color: var(--color-near-limit);
	}

	.sep {
		color: var(--color-text-muted);
		white-space: pre;
	}
</style>
