<script lang="ts">
	// The open zone's editor, in its row: the fields for its type, each change
	// sent to the store as it is made. It reads the zone prop directly (no
	// mirrored local state), so a change made elsewhere shows at once. Copy,
	// Delete and closing belong to the plan toolbar, the keys and the row header.
	import { onDestroy } from 'svelte';
	import { project, results } from '$lib/stores/project';
	import { requestPlot } from '$lib/stores/plotRequest';
	import { pickResult } from '$lib/stores/pickMode';
	import type { CalcZone, RoomConfig } from '$lib/types/project';
	import type { PlanController } from '$lib/plan/planController.svelte';
	import PlaneFields from './PlaneFields.svelte';
	import VolumeFields from './VolumeFields.svelte';
	import PointFields from './PointFields.svelte';
	import GridPointsFold from './GridPointsFold.svelte';
	import { cancelZonePick, pickPartial } from './zonePick';
	import '$lib/workspace/parts/parts.css';
	import './zones.css';

	interface Props {
		zone: CalcZone;
		room: RoomConfig;
		/** Standard zones: grid points only. */
		isStandard: boolean;
		controller: PlanController;
	}

	let { zone, room, isStandard, controller }: Props = $props();

	function commit(partial: Partial<CalcZone>) {
		project.updateZone(zone.id, partial);
	}

	// A point picked in the 3D view for Place, Aim, View direction or Target
	const unsubscribe = pickResult.subscribe((result) => {
		const partial = pickPartial(result, zone.type);
		if (!partial) return;
		pickResult.set(null);
		commit(partial);
	});
	// A pick started for this zone ends with it: never written onto another one
	onDestroy(() => {
		unsubscribe();
		cancelZonePick();
	});
	let pickZoneId = zone.id;
	$effect.pre(() => {
		if (zone.id === pickZoneId) return;
		pickZoneId = zone.id;
		cancelZonePick();
	});

	const axes = $derived(zone.type === 'volume' ? ['X', 'Y', 'Z'] : ['X', 'Y']);

	// The zone's plot window needs its results: a point's value, a plane's or volume's grid
	const plottable = $derived.by(() => {
		const r = $results?.zones?.[zone.id];
		if (!r || zone.enabled === false) return false;
		return zone.type === 'point' ? r.statistics?.mean != null : !!r.values;
	});
</script>

<div class="zone-panel" data-testid="zone-panel">
	{#if isStandard}
		<GridPointsFold {zone} {room} {commit} {axes} open />
	{:else if zone.type === 'plane'}
		<PlaneFields {zone} {room} {controller} {commit} />
	{:else if zone.type === 'volume'}
		<VolumeFields {zone} {room} {controller} {commit} />
	{:else}
		<PointFields {zone} {room} {commit} />
	{/if}
	<div class="zp-foot">
		<button type="button" class="secondary show-plot" disabled={!plottable} title={plottable ? undefined : 'Calculate first'} onclick={() => requestPlot(zone.id)}>Show plot</button>
	</div>
</div>
