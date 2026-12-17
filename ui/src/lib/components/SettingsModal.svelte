<script lang="ts">
	import Modal from './Modal.svelte';
	import { onMount } from 'svelte';
	import { userSettings, SETTINGS_DEFAULTS, type UserSettings } from '$lib/stores/settings';
	import { isMobile } from '$lib/stores/viewport';
	import { project } from '$lib/stores/project';
	import type { PlaneCalcMode, ZoneDisplayMode, LampPresetInfo } from '$lib/types/project';
	import { presetLampType } from '$lib/types/project';
	import { getLampOptionsCached, getEfficacySpecies, getEfficacyWavelengths  } from '$lib/api/client';
	import { PLACEMENT_MODES, type PlacementMode } from '$lib/utils/lampPlacement';
	import { unitAbbrev, unitLabel, unitStep, lengthFactor, roundToUnit, LENGTH_UNITS, type LengthUnit } from '$lib/utils/unitConversion';
	import ValidatedNumberInput from './ValidatedNumberInput.svelte';
	import { valueToColor, COLORMAP_CATEGORIES } from '$lib/utils/colormaps';

	interface Props {
		onClose: () => void;
		initialTab?: 'room' | 'lamps' | 'zones' | 'results' | 'display';
		defaultSpeciesWavelength?: number;
	}

	let { onClose, initialTab = 'room', defaultSpeciesWavelength }: Props = $props();

	// Work on a draft copy; only commit on Save
	let draft = $state<UserSettings>({ ...$userSettings });

	type Tab = 'room' | 'lamps' | 'zones' | 'results' | 'display';
	let activeTab = $state<Tab>(initialTab);

	// Lamp presets (fetched from API)
	let presets = $state<LampPresetInfo[]>([]);
	// The presets of the chosen default lamp type
	const typePresets = $derived(presets.filter((p) => presetLampType(p) === draft.lampType));
	let presetsLoading = $state(false);

	// Species data (fetched from API)
	let speciesByCategory = $state<Record<string, string[]>>({});
	let speciesLoading = $state(false);
	let expandedCategories = $state<Set<string>>(new Set());
	let speciesWavelength = $state<number | null>(defaultSpeciesWavelength ?? null);
	let availableWavelengths = $state<number[]>([]);

	// Count of selected species per category
	function selectedCountForCategory(category: string): number {
		const speciesInCat = speciesByCategory[category] || [];
		return speciesInCat.filter(s => draft.resultSpecies.includes(s)).length;
	}

	function toggleCategory(category: string) {
		const next = new Set(expandedCategories);
		if (next.has(category)) {
			next.delete(category);
		} else {
			next.add(category);
		}
		expandedCategories = next;
	}

	function toggleSpecies(species: string) {
		const idx = draft.resultSpecies.indexOf(species);
		if (idx >= 0) {
			// Don't allow removing the last species
			if (draft.resultSpecies.length > 1) {
				draft.resultSpecies = draft.resultSpecies.filter(s => s !== species);
			}
		} else {
			draft.resultSpecies = [...draft.resultSpecies, species];
		}
	}

	function selectAllInCategory(category: string) {
		const speciesInCat = speciesByCategory[category] || [];
		const current = new Set(draft.resultSpecies);
		for (const s of speciesInCat) {
			current.add(s);
		}
		draft.resultSpecies = [...current];
	}

	function deselectAllInCategory(category: string) {
		const speciesInCat = new Set(speciesByCategory[category] || []);
		const remaining = draft.resultSpecies.filter(s => !speciesInCat.has(s));
		// Don't allow empty selection
		if (remaining.length > 0) {
			draft.resultSpecies = remaining;
		}
	}

	async function fetchSpecies() {
		speciesLoading = true;
		try {
			const params: { wavelength?: number; medium: string } = { medium: 'Aerosol' };
			if (speciesWavelength != null) {
				params.wavelength = speciesWavelength;
			}
			speciesByCategory = await getEfficacySpecies(params);
			expandedCategories = new Set();

			// Prune selected species to only those available in the current filter
			const allAvailable = new Set(Object.values(speciesByCategory).flat());
			const pruned = draft.resultSpecies.filter(s => allAvailable.has(s));
			if (pruned.length !== draft.resultSpecies.length) {
				draft.resultSpecies = pruned.length > 0 ? pruned : [...draft.resultSpecies];
			}
		} catch (e) {
			console.warn('[settings] Failed to load species:', e);
		} finally {
			speciesLoading = false;
		}
	}

	function handleWavelengthChange(value: string) {
		speciesWavelength = value === '' ? null : parseInt(value, 10);
		fetchSpecies();
	}

	onMount(async () => {
		presetsLoading = true;
		try {
			const options = await getLampOptionsCached();
			presets = options.presets;
		} catch (e) {
			console.warn('[settings] Failed to load lamp presets:', e);
		} finally {
			presetsLoading = false;
		}

		try {
			availableWavelengths = await getEfficacyWavelengths('Aerosol');
		} catch (e) {
			console.warn('[settings] Failed to load wavelengths:', e);
		}

		fetchSpecies();
	});

	const allColormapNames = Object.values(COLORMAP_CATEGORIES).flat();

	// Derive base colormap and reversed state from draft.colormap
	let colormapBase = $derived(draft.colormap.endsWith('_r') ? draft.colormap.slice(0, -2) : draft.colormap);
	let colormapReversed = $derived(draft.colormap.endsWith('_r'));

	const calcModeOptions: { value: PlaneCalcMode; label: string }[] = [
		{ value: 'planar_normal', label: 'Planar Normal' },
		{ value: 'planar_max', label: 'Planar Max' },
		{ value: 'fluence_rate', label: 'Fluence Rate' },
		{ value: 'eye_worst_case', label: 'Eye (Worst Case)' },
		{ value: 'eye_directional', label: 'Eye (Directional)' },
		{ value: 'eye_target', label: 'Eye (Target)' },
	];

	const planeDisplayModeOptions: { value: ZoneDisplayMode; label: string }[] = [
		{ value: 'heatmap', label: 'Heatmap' },
		{ value: 'numeric', label: 'Numeric' },
		{ value: 'contours', label: 'Contours' },
		{ value: 'markers', label: 'Markers' },
		{ value: 'none', label: 'None' },
	];

	const volumeDisplayModeOptions: { value: ZoneDisplayMode; label: string }[] = [
		{ value: 'heatmap', label: 'Isosurface' },
		{ value: 'markers', label: 'Markers' },
		{ value: 'none', label: 'None' },
	];

	const placementOptions: { value: PlacementMode; label: string }[] = PLACEMENT_MODES.map(({ mode, label }) => ({ value: mode, label }));

	// Dose time h/m/s - read directly from draft fields
	let doseHours = $state(draft.zoneHours);
	let doseMinutes = $state(draft.zoneMinutes);
	let doseSeconds = $state(draft.zoneSeconds);

	// Sync draft fields from local h/m/s state
	$effect(() => {
		draft.zoneHours = doseHours;
		draft.zoneMinutes = doseMinutes;
		draft.zoneSeconds = doseSeconds;
	});

	function save() {
		// Preserve the live display units — defaults tab shouldn't change current display
		const liveUnits = $userSettings.units;
		userSettings.set({ ...draft, units: liveUnits });

		// Display settings and safety/environment apply immediately to the current room
		project.updateRoom({
			colormap: draft.colormap,
			precision: draft.precision,
			showDimensions: draft.showDimensions,
			showGrid: draft.showGrid,
			showFloorPlanImage: draft.showFloorPlanImage,
			showPhotometricWebs: draft.showPhotometricWebs,
			showXYZMarker: draft.showXYZMarker,
			showLampLabels: draft.showLampLabels,
			showCalcPointLabels: draft.showCalcPointLabels,
			air_changes: draft.airChanges,
		});

		onClose();
	}

	function resetToDefaults() {
		draft = { ...SETTINGS_DEFAULTS };
		doseHours = SETTINGS_DEFAULTS.zoneHours;
		doseMinutes = SETTINGS_DEFAULTS.zoneMinutes;
		doseSeconds = SETTINGS_DEFAULTS.zoneSeconds;
	}

	// Colormap preview canvas
	let colormapCanvas: HTMLCanvasElement;

	function drawColormapPreview() {
		if (!colormapCanvas) return;
		const ctx = colormapCanvas.getContext('2d');
		if (!ctx) return;
		const w = colormapCanvas.width;
		const h = colormapCanvas.height;
		for (let x = 0; x < w; x++) {
			const t = x / (w - 1);
			const c = valueToColor(t, draft.colormap);
			ctx.fillStyle = `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`;
			ctx.fillRect(x, 0, 1, h);
		}
	}

	$effect(() => {
		// Redraw when colormap or tab changes (canvas may not exist until display tab is shown)
		draft.colormap;
		activeTab;
		// Use microtask to ensure canvas binding is ready
		queueMicrotask(drawColormapPreview);
	});
</script>

<Modal title="Default Settings" {onClose} maxWidth="560px">
	{#snippet body()}
		<div class="modal-body">
			<div class="settings-tabs">
				<button class="tab-btn" class:active={activeTab === 'room'} onclick={() => activeTab = 'room'}>Room</button>
				<button class="tab-btn" class:active={activeTab === 'lamps'} onclick={() => activeTab = 'lamps'}>Lamps</button>
				<button class="tab-btn" class:active={activeTab === 'zones'} onclick={() => activeTab = 'zones'}>Zones</button>
				<button class="tab-btn" class:active={activeTab === 'results'} onclick={() => activeTab = 'results'}>Results</button>
				<button class="tab-btn" class:active={activeTab === 'display'} onclick={() => activeTab = 'display'}>Display</button>
			</div>

			<div class="settings-content">
				{#if activeTab === 'room'}
					<!-- Default Units & Dimensions -->
					<section class="settings-section">
						<h4>Units & Dimensions</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="units">Units</label>
								<select id="units" class="compact" value={draft.defaultUnits} onchange={(e) => {
									const newUnits = (e.target as HTMLSelectElement).value as LengthUnit;
									if (newUnits !== draft.defaultUnits) {
										const factor = lengthFactor(draft.defaultUnits, newUnits);
										draft.roomX = roundToUnit(draft.roomX * factor, newUnits);
										draft.roomY = roundToUnit(draft.roomY * factor, newUnits);
										draft.roomZ = roundToUnit(draft.roomZ * factor, newUnits);
										draft.defaultUnits = newUnits;
									}
								}}>
									{#each LENGTH_UNITS as u (u)}
										<option value={u}>{unitLabel(u)} ({unitAbbrev(u)})</option>
									{/each}
								</select>
							</div>
							<div class="form-row-3">
								<div class="form-group">
									<label for="room-x">X ({unitAbbrev(draft.defaultUnits)})</label>
									<ValidatedNumberInput id="room-x" value={draft.roomX} precision={4} oncommit={(v) => draft.roomX = v} min={0.1} step={unitStep(draft.defaultUnits)} />
								</div>
								<div class="form-group">
									<label for="room-y">Y ({unitAbbrev(draft.defaultUnits)})</label>
									<ValidatedNumberInput id="room-y" value={draft.roomY} precision={4} oncommit={(v) => draft.roomY = v} min={0.1} step={unitStep(draft.defaultUnits)} />
								</div>
								<div class="form-group">
									<label for="room-z">Z ({unitAbbrev(draft.defaultUnits)})</label>
									<ValidatedNumberInput id="room-z" value={draft.roomZ} precision={4} oncommit={(v) => draft.roomZ = v} min={0.1} step={unitStep(draft.defaultUnits)} />
								</div>
							</div>
						</div>
					</section>

					<!-- Default Reflectance -->
					<section class="settings-section">
						<h4>Reflectance</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="reflectance">Value</label>
								<div class="input-with-buttons">
									<ValidatedNumberInput id="reflectance" value={draft.reflectance} oncommit={(v) => draft.reflectance = v} min={0} max={1} step={0.001} />
									<button class="secondary small" onclick={() => draft.reflectance = 0.078} title="222nm default">222nm</button>
									<button class="secondary small" onclick={() => draft.reflectance = 0.05} title="254nm default">254nm</button>
								</div>
							</div>
							<label class="checkbox-label">
								<input type="checkbox" bind:checked={draft.enableReflectance} />
								<span>Enable by default</span>
							</label>
						</div>
					</section>

					<!-- Safety & Environment -->
					<section class="settings-section">
						<h4>Safety & Environment</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="standard">Safety standard</label>
								<select id="standard" class="compact" bind:value={draft.standard}>
									<option value="ANSI IES RP 27.1-22 (ACGIH Limits)">ANSI IES RP 27.1-22 (ACGIH Limits)</option>
									<option value="UL8802 (ACGIH Limits)">UL8802 (ACGIH Limits)</option>
									<option value="IEC 62471-6:2022 (ICNIRP Limits)">IEC 62471-6:2022 (ICNIRP Limits)</option>
								</select>
							</div>
							<div class="form-inline">
								<label for="air-changes">Air changes / hr</label>
								<ValidatedNumberInput id="air-changes" class="compact-input" value={draft.airChanges} oncommit={(v) => draft.airChanges = v} min={0} step={0.1} />
							</div>
							<label class="checkbox-label">
								<input type="checkbox" bind:checked={draft.useStandardZones} />
								<span>Auto-create standard zones</span>
							</label>
						</div>
					</section>

				{:else if activeTab === 'lamps'}
					<section class="settings-section">
						<h4>New Lamp Defaults</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="lamp-type">Lamp type</label>
								<select id="lamp-type" class="compact" bind:value={draft.lampType} onchange={() => {
									if (!presets.some((p) => p.id === draft.lampPreset && presetLampType(p) === draft.lampType)) {
										draft.lampPreset = '';
									}
								}}>
									<option value="krcl_222">222 nm (KrCl)</option>
									<option value="lp_254">254 nm (LP Hg)</option>
									<option value="other">Other (custom)</option>
								</select>
							</div>

							{#if draft.lampType !== 'other'}
								<div class="form-inline">
									<label for="lamp-preset">Preset</label>
									{#if presetsLoading}
										<select id="lamp-preset" class="compact" disabled>
											<option>Loading...</option>
										</select>
									{:else}
										<select id="lamp-preset" class="compact" bind:value={draft.lampPreset}>
											<option value="">None</option>
											{#each typePresets as preset}
												<option value={preset.id}>{preset.name}</option>
											{/each}
										</select>
									{/if}
								</div>
							{/if}

							<div class="form-inline">
								<label for="lamp-placement">Placement</label>
								<select id="lamp-placement" class="compact" bind:value={draft.lampPlacement}>
									{#each placementOptions as opt}
										<option value={opt.value}>{opt.label}</option>
									{/each}
								</select>
							</div>
						</div>
					</section>

				{:else if activeTab === 'zones'}
					<!-- Shared zone settings -->
					<section class="settings-section">
						<h4>General</h4>
						<div class="section-content">
							<div class="form-row-2">
								<div class="form-inline">
									<label for="zone-type">Default type</label>
									<select id="zone-type" class="compact" bind:value={draft.zoneType}>
										<option value="plane">Plane</option>
										<option value="volume">Volume</option>
									</select>
								</div>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.zoneOffset} />
									<span>Boundary offset</span>
								</label>
							</div>
							<label class="checkbox-label">
								<input type="checkbox" bind:checked={draft.zoneDose} />
								<span>Dose mode</span>
							</label>
							<div class="form-inline" style:opacity={draft.zoneDose ? 1 : 0.5}>
								<label>Exposure time</label>
								<div class="time-inputs">
									<div class="time-field">
										<ValidatedNumberInput value={doseHours} oncommit={(v) => doseHours = v} min={0} step="any" disabled={!draft.zoneDose} />
										<span class="time-label">h</span>
									</div>
									<div class="time-field">
										<ValidatedNumberInput value={doseMinutes} oncommit={(v) => doseMinutes = v} min={0} step="any" disabled={!draft.zoneDose} />
										<span class="time-label">m</span>
									</div>
									<div class="time-field">
										<ValidatedNumberInput value={doseSeconds} oncommit={(v) => doseSeconds = v} min={0} step="any" disabled={!draft.zoneDose} />
										<span class="time-label">s</span>
									</div>
								</div>
							</div>
						</div>
					</section>

					<!-- Plane defaults -->
					<section class="settings-section">
						<h4>Plane Defaults</h4>
						<div class="section-content">
							<div class="form-row-2">
								<div class="form-inline">
									<label for="plane-display">Display</label>
									<select id="plane-display" class="compact" bind:value={draft.planeDisplayMode}>
										{#each planeDisplayModeOptions as opt}
											<option value={opt.value}>{opt.label}</option>
										{/each}
									</select>
								</div>
								<div class="form-inline">
									<label for="zone-calc-type">Calc type</label>
									<select id="zone-calc-type" class="compact" bind:value={draft.zoneCalcMode}>
										{#each calcModeOptions as opt}
											<option value={opt.value}>{opt.label}</option>
										{/each}
									</select>
								</div>
							</div>
						</div>
					</section>

					<!-- Volume defaults -->
					<section class="settings-section">
						<h4>Volume Defaults</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="volume-display">Display</label>
								<select id="volume-display" class="compact" bind:value={draft.volumeDisplayMode}>
									{#each volumeDisplayModeOptions as opt}
										<option value={opt.value}>{opt.label}</option>
									{/each}
								</select>
							</div>
						</div>
					</section>

				{:else if activeTab === 'results'}
				<section class="settings-section">
					<h4>Result Species</h4>
					<p class="settings-hint">Select organisms to show in the disinfection table and survival plot. Only aerosol data is shown.</p>
					<div class="section-content species-section">
						<div class="form-inline species-filter">
							<label for="species-wavelength">Wavelength</label>
							<select id="species-wavelength" class="compact" value={speciesWavelength ?? ''} onchange={(e) => handleWavelengthChange((e.target as HTMLSelectElement).value)}>
								<option value="">All</option>
								{#each availableWavelengths as wl}
									<option value={wl}>{wl} nm</option>
								{/each}
							</select>
						</div>
						{#if speciesLoading}
							<p class="loading-hint">Loading species...</p>
						{:else if Object.keys(speciesByCategory).length === 0}
							<p class="loading-hint">No species data available for this wavelength</p>
						{:else}
							<div class="species-summary">
								{draft.resultSpecies.length} species selected
							</div>
							{#each Object.entries(speciesByCategory) as [category, speciesList]}
								{@const count = selectedCountForCategory(category)}
								<div class="species-category">
									<button class="category-header" onclick={() => toggleCategory(category)}>
										<span class="category-chevron">{expandedCategories.has(category) ? '▼' : '▶'}</span>
										<span class="category-name">{category}</span>
										{#if count > 0}
											<span class="category-count">{count}</span>
										{/if}
									</button>
									{#if expandedCategories.has(category)}
										<div class="category-body">
											<div class="category-actions">
												<button class="link-btn" onclick={() => selectAllInCategory(category)}>Select all</button>
												<button class="link-btn" onclick={() => deselectAllInCategory(category)}>Deselect all</button>
											</div>
											{#each speciesList as sp}
												<label class="checkbox-label species-item">
													<input
														type="checkbox"
														checked={draft.resultSpecies.includes(sp)}
														onchange={() => toggleSpecies(sp)}
														disabled={draft.resultSpecies.includes(sp) && draft.resultSpecies.length === 1}
													/>
													<span>{sp}</span>
												</label>
											{/each}
										</div>
									{/if}
								</div>
							{/each}
						{/if}
					</div>
				</section>

				<!-- Behavior (autorecalculate is disabled on mobile, so the choice is hidden there) -->
				{#if !$isMobile}
					<section class="settings-section">
						<h4>Behavior</h4>
						<div class="section-content">
							<label class="checkbox-label">
								<input type="checkbox" bind:checked={draft.autoRecalculate} />
								<span>Auto-recalculate on changes</span>
							</label>
						</div>
					</section>
				{/if}

			{:else if activeTab === 'display'}
					<!-- Zone Heatmap settings -->
					<section class="settings-section">
						<h4>Zone Heatmap</h4>
						<div class="section-content">
						<div class="form-inline">
							<label for="colormap">Colormap</label>
							<select id="colormap" class="compact" value={colormapBase} onchange={(e) => {
								const base = (e.target as HTMLSelectElement).value;
								draft.colormap = colormapReversed ? base + '_r' : base;
							}}>
								{#each Object.entries(COLORMAP_CATEGORIES) as [category, names]}
									<optgroup label={category}>
										{#each names as cm}
											<option value={cm}>{cm}</option>
										{/each}
									</optgroup>
								{/each}
							</select>
						</div>
						<div class="form-inline">
							<label class="checkbox-label">
								<input type="checkbox" checked={colormapReversed} onchange={() => {
									draft.colormap = colormapReversed ? colormapBase : colormapBase + '_r';
								}} />
								<span>Reverse</span>
							</label>
							<canvas
								class="colormap-preview"
								width="256"
								height="1"
								bind:this={colormapCanvas}
							></canvas>
						</div>
							<div class="form-inline">
								<label for="heatmap-norm">Normalization</label>
								<select id="heatmap-norm" class="compact" bind:value={draft.globalHeatmapNormalization}>
									<option value={false}>Local (per zone)</option>
									<option value={true}>Global (all zones)</option>
								</select>
							</div>
						</div>
					</section>

					<!-- Numeric display -->
					<section class="settings-section">
						<h4>Numeric Display</h4>
						<div class="section-content">
							<div class="form-inline">
								<label for="precision">Decimal precision</label>
								<select id="precision" class="compact-sm" bind:value={draft.precision}>
									{#each Array(10) as _, p}
										<option value={p}>{p}</option>
									{/each}
								</select>
							</div>
						</div>
					</section>

					<!-- Overlays -->
					<section class="settings-section">
						<h4>Overlays</h4>
						<div class="section-content">
							<div class="checkbox-grid">
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showDimensions} />
									<span>Dimensions</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showGrid} />
									<span>Grid</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showFloorPlanImage} />
									<span>Floor plan image</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showPhotometricWebs} />
									<span>Photometric webs</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showXYZMarker} />
									<span>XYZ marker</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showLampLabels} />
									<span>Lamp labels</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={draft.showCalcPointLabels} />
									<span>CalcPoint labels</span>
								</label>
							</div>
						</div>
					</section>

					{/if}
			</div>
		</div>
	{/snippet}

	{#snippet footer()}
		<div class="modal-footer">
			<button class="secondary" onclick={resetToDefaults}>Reset to Defaults</button>
			<div class="footer-right">
				<button class="secondary" onclick={onClose}>Cancel</button>
				<button class="primary" onclick={save}>Save</button>
			</div>
		</div>
	{/snippet}
</Modal>

<style>
	.modal-body {
		padding: var(--spacing-lg);
	}

	.modal-footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: var(--spacing-sm) var(--spacing-lg);
		border-top: 1px solid var(--color-border);
		flex-shrink: 0;
	}

	.footer-right {
		display: flex;
		gap: var(--spacing-sm);
	}

	.modal-footer button.primary {
		background: var(--color-accent);
		color: white;
		border-color: var(--color-accent);
	}

	.modal-footer button.primary:hover {
		background: var(--color-accent-hover);
	}

	/* Tab bar */
	.settings-tabs {
		display: flex;
		gap: var(--spacing-xs);
		border-bottom: 1px solid var(--color-border);
		margin-bottom: var(--spacing-lg);
	}

	.tab-btn {
		padding: var(--spacing-sm) var(--spacing-md);
		border: none;
		background: none;
		color: var(--color-text-muted);
		font-size: var(--font-size-base);
		cursor: pointer;
		border-radius: var(--radius-sm) var(--radius-sm) 0 0;
		border-bottom: 2px solid transparent;
		transition: color 0.15s, border-color 0.15s;
	}

	.tab-btn:hover {
		color: var(--color-text);
	}

	.tab-btn.active {
		color: var(--color-text);
		border-bottom-color: var(--color-highlight);
		font-weight: 500;
	}

	/* Tab content area */
	.settings-content {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		min-height: 280px;
	}

	/* Section heading + card pattern */
	.settings-section h4 {
		margin: 0 0 var(--spacing-xs) 0;
		font-size: var(--font-size-xs);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-text-muted);
	}

	.section-content {
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: var(--spacing-md);
		display: flex;
		flex-direction: column;
		gap: var(--spacing-sm);
	}

	/* Inline form row: label left, control right */
	.form-inline {
		display: flex;
		align-items: center;
		gap: var(--spacing-sm);
	}

	.form-inline > label {
		font-size: var(--font-size-sm);
		font-weight: 500;
		color: var(--color-text-muted);
		white-space: nowrap;
		min-width: fit-content;
	}

	/* Compact select (auto-width, not full-width) */
	select.compact {
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		flex: 1;
		min-width: 0;
	}

	select.compact-sm {
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		width: 60px;
	}

	/* Compact number input */
	:global(.compact-input) {
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		width: 70px;
	}

	/* Stacked form group (label above input) — for dimension inputs */
	.form-group {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.form-group label {
		font-size: var(--font-size-xs);
		font-weight: 500;
		color: var(--color-text-muted);
		margin-bottom: 0;
	}

	.form-group :global(input[type="number"]) {
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
	}

	/* Grid layouts */
	.form-row-2 {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--spacing-sm);
		align-items: center;
	}

	.form-row-3 {
		display: grid;
		grid-template-columns: 1fr 1fr 1fr;
		gap: var(--spacing-sm);
	}

	/* Checkbox styling */
	.checkbox-group {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-xs);
	}

	.checkbox-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--spacing-xs);
	}

	.checkbox-label {
		display: flex;
		align-items: center;
		gap: var(--spacing-sm);
		font-size: var(--font-size-sm);
		color: var(--color-text);
		cursor: pointer;
	}

	.checkbox-label input[type="checkbox"] {
		width: auto;
	}

	/* Input with inline quick-set buttons */
	.input-with-buttons {
		display: flex;
		align-items: center;
		gap: var(--spacing-xs);
		flex: 1;
		min-width: 0;
	}

	.input-with-buttons :global(input) {
		flex: 1;
		min-width: 0;
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
	}

	/* Time h/m/s inputs */
	.time-inputs {
		display: flex;
		gap: 2px;
		align-items: center;
	}

	.time-field {
		display: flex;
		align-items: center;
		gap: 2px;
	}

	.time-field :global(input) {
		width: 56px;
		text-align: center;
		padding: var(--spacing-xs) var(--spacing-sm);
		font-size: var(--font-size-sm);
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
	}

	.time-label {
		font-size: var(--font-size-xs);
		color: var(--color-text-muted);
		flex-shrink: 0;
	}

	.input-with-buttons button.small {
		padding: 2px var(--spacing-xs);
		font-size: var(--font-size-xs);
		white-space: nowrap;
	}

	/* Results tab - species selection */
	.settings-hint {
		font-size: var(--font-size-sm);
		color: var(--color-text-muted);
		margin: 0 0 var(--spacing-xs) 0;
	}

	.species-section {
		max-height: 320px;
		overflow-y: auto;
	}

	.species-filter {
		margin-bottom: var(--spacing-xs);
		padding-bottom: var(--spacing-xs);
		border-bottom: 1px solid var(--color-border);
	}

	.species-summary {
		font-size: var(--font-size-sm);
		color: var(--color-text-muted);
		margin-bottom: var(--spacing-xs);
	}

	.loading-hint {
		font-size: var(--font-size-sm);
		color: var(--color-text-muted);
		font-style: italic;
		margin: 0;
	}

	.species-category {
		border-bottom: 1px solid var(--color-border);
	}

	.species-category:last-child {
		border-bottom: none;
	}

	.category-header {
		display: flex;
		align-items: center;
		gap: var(--spacing-xs);
		width: 100%;
		padding: var(--spacing-xs) 0;
		background: none;
		border: none;
		color: var(--color-text);
		font-size: var(--font-size-sm);
		font-weight: 600;
		cursor: pointer;
		text-align: left;
	}

	.category-header:hover {
		color: var(--color-text);
	}

	.category-chevron {
		font-size: var(--font-size-xs);
		width: 12px;
		flex-shrink: 0;
	}

	.category-name {
		flex: 1;
	}

	.category-count {
		font-size: var(--font-size-xs);
		font-weight: 500;
		color: var(--color-text-muted);
		background: var(--color-btn-fill);
		padding: 1px 6px;
		border-radius: 8px;
	}

	.category-body {
		padding: 0 0 var(--spacing-xs) var(--spacing-md);
	}

	.category-actions {
		display: flex;
		gap: var(--spacing-sm);
		margin-bottom: var(--spacing-xs);
	}

	.link-btn {
		background: none;
		border: none;
		color: var(--color-accent);
		font-size: var(--font-size-xs);
		cursor: pointer;
		padding: 0;
		text-decoration: underline;
	}

	.link-btn:hover {
		color: var(--color-accent-hover);
	}

	.species-item {
		padding: 1px 0;
	}

	.species-item span {
		font-style: italic;
	}

	.colormap-preview {
		flex: 1;
		min-width: 60px;
		height: 20px;
		border-radius: var(--radius-sm);
		border: 1px solid var(--color-border);
		image-rendering: pixelated;
	}
</style>
