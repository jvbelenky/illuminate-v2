<script lang="ts">
	// The read-only summary shown after Done: room facts and the item lists, each
	// under a section heading (plain text on a rule, with a chevron) that reopens the
	// editor at that step. Rows are the editor's filled rows with nothing to open; only
	// the eye and calculator work.
	import { tick } from 'svelte';
	import './parts/parts.css';
	import ItemRow from './parts/ItemRow.svelte';
	import CalcTypeIllustration from '$lib/components/CalcTypeIllustration.svelte';
	import EnableReflectionsDialog from '$lib/components/EnableReflectionsDialog.svelte';
	import { ReflectionsToggle } from '$lib/components/reflectionsToggle.svelte';
	import { lampColor, lampWavelength } from '$lib/utils/wavelengthColor';
	import { DISABLED_COLOR } from '$lib/utils/sceneColors';
	import { fixtureKeyOf } from '$lib/utils/lampFixture';
	import { polygonArea } from '$lib/utils/roomGeometry';
	import { unitAbbrev } from '$lib/utils/unitConversion';
	import { displayQuantity } from '$lib/utils/formatting';
	import type { CalcZone, LampInstance } from '$lib/types/project';
	import { results } from '$lib/stores/project';
	import { requestPlot } from '$lib/stores/plotRequest';
	import type { PlanScene, PlanActions } from '$lib/plan/planActions';
	import type { EditorStage, RoomPart } from './editorNav';

	interface Props {
		scene: PlanScene;
		actions: PlanActions;
		onEdit: (stage: EditorStage, part?: RoomPart) => void;
		/** The pointer entered or left an item's row. */
		onHover?: (kind: 'lamps' | 'zones' | 'objects', id: string, hovered: boolean) => void;
		/** A standard zone's row was clicked: open the Zones step with it selected. */
		onSelectZone?: (id: string) => void;
		onSelectLamp?: (id: string) => void;
		onSelectObject?: (id: string) => void;
		/** The item picked in a view: its row is lit and brought into sight. */
		selection?: { type: 'lamp' | 'zone' | 'object'; id: string } | null;
		/** A lamp row's details button: open that lamp's details window. Without it the rows have none. */
		onLampDetails?: (id: string) => void;
	}

	let { scene, actions, onEdit, onHover = () => {}, onSelectZone = () => {}, onSelectLamp = () => {}, onSelectObject = () => {}, onLampDetails, selection = null }: Props = $props();
	const picked = (type: 'lamp' | 'zone' | 'object', id: string) => selection?.type === type && selection.id === id;

	/** A zone's plot window needs its results: a point's value, a plane's or volume's grid. */
	function plottable(z: CalcZone): boolean {
		const r = $results?.zones?.[z.id];
		if (!r || z.enabled === false) return false;
		return z.type === 'point' ? r.statistics?.mean != null : !!r.values;
	}

	const SECTIONS: { edit: string; label: string }[] = [
		{ edit: 'room:floorplan', label: 'Room' },
		{ edit: 'room:structures', label: 'Structures' },
		{ edit: 'lamps', label: 'Lamps' },
		{ edit: 'zones', label: 'Calc zones' },
	];

	function open(edit: string) {
		const [stage, part] = edit.split(':');
		onEdit(stage as EditorStage, part as RoomPart | undefined);
	}

	const abbrev = $derived(unitAbbrev(scene.units));
	/** Lengths trimmed of trailing zeros at the project's precision. */
	const len = (v: number) => String(+v.toFixed(scene.precision));
	/** Reflectances are fractions, so they keep at least two decimals. */
	const refl = (v: number) => String(+v.toFixed(Math.max(2, scene.precision)));
	/** Area and volume as the Floorplan part shows them: the project's precision, thousands separators. */
	const qty = (v: number) => displayQuantity(v, scene.precision);

	const area = $derived(polygonArea(scene.vertices));
	const dimensions = $derived(
		scene.room.shape === 'polygon'
			? `${scene.vertices.length}-vertex outline · ${len(scene.roomZ)} ${abbrev} high`
			: `${len(scene.room.x)} × ${len(scene.room.y)} × ${len(scene.roomZ)} ${abbrev}`,
	);
	const reflections = $derived.by(() => {
		if (!scene.room.enable_reflectance) return 'Off';
		const rs = Object.values(scene.room.reflectances ?? {});
		if (rs.length === 0) return 'On';
		const lo = Math.min(...rs);
		const hi = Math.max(...rs);
		return `On · R ${refl(lo) === refl(hi) ? refl(lo) : `${refl(lo)}–${refl(hi)}`}`;
	});

	// Turning reflections on asks first, as Room › Reflectance does
	const reflToggle = new ReflectionsToggle((on) => actions.updateRoom({ enable_reflectance: on }));
	function toggleReflections(event: Event) {
		const box = event.currentTarget as HTMLInputElement;
		if (!reflToggle.set(box.checked)) box.checked = false;
	}

	const zones = $derived(scene.zones.filter((z) => !z.isStandard));
	const standardZones = $derived(scene.room.useStandardZones ? scene.zones.filter((z) => z.isStandard) : []);
	let standardOpen = $state(false);
	let panelEl = $state<HTMLElement | null>(null);
	// A pick from a view shows its row: a standard zone's list opens for it
	$effect(() => {
		const sel = selection;
		if (!sel) return;
		if (sel.type === 'zone' && scene.zones.some((z) => z.id === sel.id && z.isStandard)) standardOpen = true;
		tick().then(() => panelEl?.querySelector(`.editor-row[data-id="${CSS.escape(sel.id)}"]`)?.scrollIntoView?.({ block: 'nearest' }));
	});

	function fixtureName(l: LampInstance): string {
		const key = fixtureKeyOf(l);
		return scene.fixtures.find((f) => f.key === key)?.label ?? '';
	}

	function wavelengthTitle(l: LampInstance): string {
		const wl = lampWavelength(l);
		return wl == null ? 'Wavelength not set' : `${Math.round(wl)} nm`;
	}

	function iconOf(z: CalcZone): 'calc_plane' | 'calc_vol' | 'calc_point' {
		return z.type === 'volume' ? 'calc_vol' : z.type === 'point' ? 'calc_point' : 'calc_plane';
	}
</script>

{#if reflToggle.confirming}
	<EnableReflectionsDialog onEnable={reflToggle.enable} onCancel={reflToggle.cancel} />
{/if}

<div class="summary-panel" bind:this={panelEl}>
	{#each SECTIONS as s (s.edit)}
		<section class="summary-block">
			<button type="button" class="summary-section" data-edit={s.edit} title="Edit {s.label.toLowerCase()}" onclick={() => open(s.edit)}>
				<span>{s.label}</span>
				<svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 1.5 6.5 5 3 8.5" /></svg>
			</button>

			{#if s.edit === 'room:floorplan'}
				<div class="ep-kv"><span>Dimensions</span><b>{dimensions}</b></div>
				<div class="ep-kv"><span>Floor area</span><b>{qty(area)} {abbrev}²</b></div>
				<div class="ep-kv"><span>Volume</span><b>{qty(area * scene.roomZ)} {abbrev}³</b></div>
				<div class="ep-kv refl-row">
					<span>Reflections</span>
					<span class="refl-value">
						<b>{reflections}</b>
						<input
							type="checkbox"
							role="switch"
							class="refl-switch"
							aria-label="Reflections"
							title={scene.room.enable_reflectance ? 'Turn reflections off' : 'Turn reflections on'}
							checked={!!scene.room.enable_reflectance}
							onchange={toggleReflections}
						/>
					</span>
				</div>
			{:else if s.edit === 'room:structures'}
				{#if scene.objects.length === 0}<span class="ep-chip">None</span>{/if}
				<div class="ep-list">
					{#each scene.objects as o (o.id)}
						<ItemRow
							id={o.id}
							name={o.name || o.id}
							open={false}
							selected={picked('object', o.id)}
							renamable={false}
							hidden={scene.hidden.objects.has(o.id)}
							enabled={o.enabled !== false}
							onToggleOpen={() => onSelectObject(o.id)}
							onRename={() => {}}
							onToggleHidden={() => actions.setHidden('objects', o.id, !scene.hidden.objects.has(o.id))}
							onToggleEnabled={() => actions.updateObstacle(o.id, { enabled: !(o.enabled !== false) })}
							onHover={(on) => onHover('objects', o.id, on)}
						/>
					{/each}
				</div>
			{:else if s.edit === 'lamps'}
				{#if scene.lamps.length === 0}<span class="ep-chip">None</span>{/if}
				<div class="ep-list">
					{#each scene.lamps as l (l.id)}
						<ItemRow
							id={l.id}
							name={l.name || l.id}
							subtitle={fixtureName(l)}
							italicSubtitle
							open={false}
							selected={picked('lamp', l.id)}
							renamable={false}
							hidden={scene.hidden.lamps.has(l.id)}
							enabled={l.enabled !== false}
							onToggleOpen={() => onSelectLamp(l.id)}
							onRename={() => {}}
							onToggleHidden={() => actions.setHidden('lamps', l.id, !scene.hidden.lamps.has(l.id))}
							onToggleEnabled={() => actions.updateLamp(l.id, { enabled: !(l.enabled !== false) })}
							onDetails={onLampDetails ? () => onLampDetails(l.id) : undefined}
							detailsLabel="Details"
							detailsDisabled={!fixtureName(l)}
							onHover={(on) => onHover('lamps', l.id, on)}
						>
							{#snippet lead()}
								<span class="dot" style:background={l.enabled === false ? DISABLED_COLOR : lampColor(l)} title={wavelengthTitle(l)} role="img" aria-label={wavelengthTitle(l)}></span>
							{/snippet}
						</ItemRow>
					{/each}
				</div>
			{:else}
				{#if zones.length === 0 && !scene.room.useStandardZones}<span class="ep-chip">None</span>{/if}
				<div class="ep-list">
					{#each zones as z (z.id)}
						<ItemRow
							id={z.id}
							name={z.name || z.id}
							open={false}
							selected={picked('zone', z.id)}
							renamable={false}
							hidden={scene.hidden.zones.has(z.id)}
							enabled={z.enabled !== false}
							onToggleOpen={() => onSelectZone(z.id)}
							onRename={() => {}}
							onToggleHidden={() => actions.setHidden('zones', z.id, !scene.hidden.zones.has(z.id))}
							onToggleEnabled={() => actions.updateZone(z.id, { enabled: !(z.enabled !== false) })}
							onDetails={() => requestPlot(z.id)}
							detailsLabel="Show plot"
							detailsIcon="plot"
							detailsDisabled={!plottable(z)}
							onHover={(on) => onHover('zones', z.id, on)}
						>
							{#snippet lead()}<CalcTypeIllustration type={iconOf(z)} size={16} />{/snippet}
						</ItemRow>
					{/each}
				</div>
				{#if scene.room.useStandardZones}
					<button type="button" class="ep-disc std-disc" aria-expanded={standardOpen} onclick={() => (standardOpen = !standardOpen)}>
						<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 1.5 6.5 5 3 8.5" /></svg>
						Standard zones enabled
					</button>
					{#if standardOpen}
						<div class="ep-list">
							{#each standardZones as z (z.id)}
								<ItemRow
									id={z.id}
									name={z.name || z.id}
									open={false}
									selected={picked('zone', z.id)}
									renamable={false}
									hidden={scene.hidden.zones.has(z.id)}
									enabled={z.enabled !== false}
									onToggleOpen={() => onSelectZone(z.id)}
									onRename={() => {}}
									onToggleHidden={() => actions.setHidden('zones', z.id, !scene.hidden.zones.has(z.id))}
									onToggleEnabled={() => actions.updateZone(z.id, { enabled: !(z.enabled !== false) })}
									onDetails={() => requestPlot(z.id)}
									detailsLabel="Show plot"
									detailsIcon="plot"
									detailsDisabled={!plottable(z)}
									onHover={(on) => onHover('zones', z.id, on)}
								>
									{#snippet lead()}<CalcTypeIllustration type={iconOf(z)} size={16} />{/snippet}
								</ItemRow>
							{/each}
						</div>
					{/if}
				{/if}
			{/if}
		</section>
	{/each}
</div>

<style>
	/* Reflections: its state, then a switch in the app's style (as Fit to room) */
	.refl-row {
		align-items: center;
	}
	.refl-value {
		display: flex;
		align-items: center;
		gap: var(--spacing-sm);
		min-width: 0;
	}
	.refl-switch {
		appearance: none;
		-webkit-appearance: none;
		position: relative;
		flex: none;
		/* Over the phone layout's 20 px checkbox size */
		width: 32px !important;
		height: 18px !important;
		min-width: 32px;
		min-height: 18px;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: 9px;
		background: color-mix(in srgb, var(--color-text) 25%, var(--color-bg-tertiary));
		cursor: pointer;
		transition: background-color 0.15s;
	}
	.refl-switch::after {
		content: '';
		position: absolute;
		left: 2px;
		top: 2px;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: #fff;
		transition: transform 0.15s;
	}
	.refl-switch:checked {
		background: var(--color-highlight);
	}
	.refl-switch:checked::after {
		transform: translateX(14px);
	}
	.refl-switch:focus-visible {
		box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-focus) 40%, transparent);
	}
	.summary-panel {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		min-width: 0;
	}
	.summary-block {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-xs);
		min-width: 0;
	}
	/* A section heading, not a button-shaped box: text on a rule, unfilled, so the
	   filled item rows under it read as the things to click */
	.summary-section {
		display: flex;
		width: 100%;
		margin: 0 0 4px;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		padding: 4px 2px 5px;
		border: 0;
		border-bottom: 1px solid var(--color-border);
		border-radius: 0;
		background: none;
		color: var(--color-text-muted);
		font-size: 13px;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		text-align: left;
		cursor: pointer;
		box-shadow: none;
		transition: color 0.12s, border-color 0.12s;
	}
	.summary-section:hover {
		color: var(--color-text);
		border-bottom-color: var(--color-text-muted);
		background: none;
	}
	.summary-section svg {
		flex: none;
		opacity: 0.7;
	}
	.summary-section:hover svg {
		opacity: 1;
	}
	.summary-section:focus-visible {
		outline: 2px solid var(--color-scene-selected);
		outline-offset: 1px;
		box-shadow: none;
	}
	.std-disc {
		border-top: 0;
		padding: 2px 0;
		margin-top: 0;
		width: auto;
		align-self: flex-start;
		text-transform: none;
		letter-spacing: normal;
		font-size: var(--font-size-base);
	}
	/* Body text at the rows' size: None reads as a value, not a footnote; a lamp's
	   fixture line under its name no smaller than 13 px */
	.ep-chip {
		padding: 1px 10px;
		font-size: var(--font-size-base);
	}
	.summary-panel :global(.editor-row .subtitle) {
		font-size: var(--font-size-sm);
	}
	.dot {
		width: 9px;
		height: 9px;
		border-radius: 50%;
		flex: none;
	}
</style>
