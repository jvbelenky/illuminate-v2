<script lang="ts">
	// A placement drawn as the room from above: the dot is the lamp, the shading
	// its beam. Coloured by currentColor.
	import type { PlacementMode } from '$lib/utils/lampPlacement';

	interface Props {
		mode: PlacementMode;
	}

	let { mode }: Props = $props();
</script>

<svg class="placement-pictogram" width="26" height="22" viewBox="0 0 26 22" aria-hidden="true" data-mode={mode}>
	<rect x="2" y="2" width="22" height="18" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4" opacity=".85" />
	{#if mode === 'downlight'}
		<circle cx="13" cy="11" r="5" fill="currentColor" opacity=".32" />
		<circle cx="13" cy="11" r="2" fill="currentColor" />
	{:else if mode === 'corner'}
		<path d="M4 4L20 17" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.5 1.2" opacity=".85" />
		<path d="M4 4l9 1.5-7.5 6z" fill="currentColor" opacity=".32" />
		<circle cx="4.5" cy="4.5" r="2" fill="currentColor" />
	{:else if mode === 'edge'}
		<path d="M13 3.5L13 18" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.5 1.2" opacity=".85" />
		<path d="M13 4l-5 9h10z" fill="currentColor" opacity=".32" />
		<circle cx="13" cy="4" r="2" fill="currentColor" />
	{:else if mode === 'floor'}
		<path d="M13 4.5v2.5M13 15v2.5M6.5 11H9M17 11h2.5M8.4 6.4l1.8 1.8M15.8 13.8l1.8 1.8M17.6 6.4l-1.8 1.8M10.2 13.8l-1.8 1.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity=".7" />
		<circle cx="13" cy="11" r="2.2" fill="currentColor" />
	{:else}
		<path d="M4 11h17M18.5 8.5l3 2.5-3 2.5" stroke="currentColor" stroke-width="1.3" fill="none" />
		<circle cx="4" cy="11" r="2" fill="currentColor" />
	{/if}
</svg>

<style>
	.placement-pictogram {
		display: block;
		flex: none;
		width: 26px;
		height: 22px;
	}
</style>
