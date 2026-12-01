<script lang="ts">
	// The 2D pane: the plan canvas, the per-context toolbar under it, and the
	// leave-confirm prompt that belongs to the canvas.
	// All editing state lives in the PlanController; this is a view over it.
	// Exactly one PlanPane hosts a given controller: it follows the stored
	// polygon, takes over Ctrl+Z, and handles the plan's keyboard shortcuts.
	import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
	import ValidatedNumberInput from '$lib/components/ValidatedNumberInput.svelte';
	import PlanCanvas, { type PlanShape, type CanvasContext } from '$lib/components/PlanCanvas.svelte';
	import { tick, untrack } from 'svelte';
	import { pushUndoInterceptor } from '$lib/utils/undoKeys';
	import { zoneFootprint } from '$lib/utils/zoneFootprint';
	import type { Vertex } from '$lib/utils/roomGeometry';
	import CeilingIcon from '$lib/ceiling/CeilingIcon.svelte';
	import SurfaceSwitcher from './SurfaceSwitcher.svelte';
	import PlanEditStrip from './PlanEditStrip.svelte';
	import PlanWebLayer from './PlanWebLayer.svelte';
	import PlanZoneField from './PlanZoneField.svelte';
	import { fieldZones, fieldKind, freshValues } from './zoneField';
	import { results } from '$lib/stores/project';
	import InlineValueInput from './InlineValueInput.svelte';
	import { parseCoordinateInput } from './segmentLength';
	import { displayDimension } from '$lib/utils/formatting';
	import { userSettings } from '$lib/stores/settings';
	import { pickMode } from '$lib/stores/pickMode';
	import { surfaceName } from '$lib/utils/surfaces';
	import { moveLampWithAim, movePointWithAim, pointPlacement } from '$lib/utils/lampMove';
	import { planShouldHandleKey, type PlanController } from './planController.svelte';
	import { gridFadeDistance } from '$lib/utils/viewGrid';

	interface Props {
		controller: PlanController;
		/** Summary use: no handles, no toolbar, nothing draggable, no keyboard. */
		readonly?: boolean;
		/** Show the 2D view picker over the canvas and the edit strip under it (the desktop shows both on the main view instead). */
		toolbar?: boolean;
		/** Route Escape to the controller; off for a host that forwards it itself (the page: +page.svelte passes handleEscape={false}). */
		handleEscape?: boolean;
		/** The docked mini view: drawn read-only, no toolbar, no view tools, no keyboard; drag pans and the wheel zooms. */
		mini?: boolean;
		/** The canvas's own units select and Pan | Zoom | − + | Fit (off on a phone: touch pans and pinches, and Fit sits with the view's corner controls). */
		viewTools?: boolean;
		/** The main view's tools bottom right (units, Open in new tab, Save as image) in place of Undo | Redo, units and Pan | Zoom | − + | Fit. */
		imageTools?: boolean;
	}

	let { controller, readonly = false, toolbar = true, handleEscape = true, mini = false, viewTools = true, imageTools = false }: Props = $props();
	const navTools = $derived(!mini && viewTools);

	// Read-only rendering: the summary, or the mini view
	const ro = $derived(readonly || mini);

	// A local alias, so the canvas can bind to the controller's fields
	const ctl = $derived(controller);
	// Zones snap to the room outline within half the usual reach (structures keep 10 px: partitions sit flush)
	const ZONE_OUTLINE_SNAP_PX = 5;

	const units = $derived(ctl.scene().units);
	// The View menu's options shared with 3D: grid and floor-plan image (dimension
	// rulers and the XYZ marker are 3D only)
	const room = $derived(ctl.scene().room);
	const maxDim = $derived(Math.max(room.x, room.y, room.z));
	const showGrid = $derived(room.showGrid ?? true);
	const gridFade = $derived(gridFadeDistance(maxDim));
	// The Floorplan part edits the image, so it shows there whatever the option says
	const planImageShown = $derived((room.showFloorPlanImage ?? true) || (!ro && ctl.onOutline));
	// Items hidden with their eye are left out, as in 3D
	const hiddenIds = $derived(ctl.scene().hidden);
	const precision = $derived(ctl.scene().precision);
	const vertices = $derived(ctl.scene().vertices);
	const lamps = $derived(ctl.scene().lamps.filter((l) => !ctl.scene().hidden?.lamps.has(l.id)));
	// Ceiling: the room seen from above with the ceiling drawn over it; structures
	// stand on the floor, so they are left out. The tiles and items show only in
	// the ceiling designer's own plan (the ceiling context).
	const ceiling = $derived(ctl.scene().ceiling);
	const onCeilingSurface = $derived(ctl.onCeiling);
	const ceilingItems = $derived(onCeilingSurface && ceiling.ceilingShown && ceiling.itemsShown ? ceiling.items.filter((i) => !i.hidden) : []);
	const ceilingDown = (e: PointerEvent, id: string) => ctl.onCeilingItemPointerDown(e, id);
	// The planes and volumes whose markers or results the view shows (in every context, as 3D does)
	const shownFields = $derived(fieldZones(ctl.scene().zones, ctl.surface, ctl.scene().roomZ, ctl.scene().hidden?.zones));
	// Zones drawing their results: their outline drops its tint, so the colours read true
	const resultZoneIds = $derived(new Set(shownFields.filter((z) => {
		const k = fieldKind(z, !!freshValues(z, $results?.zones?.[z.id]));
		return k !== null && k !== 'markers';
	}).map((z) => z.id)));
	// A tint never covers results: the room's goes under them, a selected zone showing results is outlined only
	const draftFill = $derived<'over' | 'under' | 'none'>(
		ctl.onOutline ? 'under' : ctl.onZones && !ctl.drawing && !!ctl.selectedZoneId && resultZoneIds.has(ctl.selectedZoneId) ? 'none' : 'over'
	);
	const points = (vs: Vertex[]) => vs.map(([x, y]) => `${x},${-y}`).join(' ');

	// Read-only (summary, mini view): the selection and the hovered row still show
	const hovered = (kind: 'lamps' | 'zones' | 'objects') => (ctl.hoveredItem?.kind === kind ? ctl.hoveredItem.id : null);
	const roShapes = $derived<PlanShape[]>(
		ctl.obstacles.filter((o) => !ctl.isHidden('objects', o.id)).map((o) => {
			const selected = o.id === ctl.selectedId;
			const highlighted = !selected && hovered('objects') === o.id;
			return { id: o.key, vertices: o.vertices, name: o.name, selected, highlighted, dimmed: !selected && !highlighted, disabled: !o.enabled };
		})
	);
	// A lamp picked in a view (the summary) is lit as the hovered one is
	const roHighlightedLamps = $derived([...new Set([...(ro ? ctl.selectedLampIds : []), ...(hovered('lamps') ? [hovered('lamps')!] : [])])]);

	// The summary's main view: a click selects what lies under it, and the pointer lights what a click would take
	const picking = $derived(!mini && ctl.context === 'view');
	const PICK_REACH_PX = 12;
	let pickDown: { x: number; y: number } | null = null;
	// Where the pointer is, for the chip naming what a click would select (as the 3D view's)
	let pickAt = $state<{ x: number; y: number } | null>(null);
	const pickChip = $derived.by(() => {
		const h = ctl.viewHover;
		if (!picking || !h || !pickAt) return null;
		const scene = ctl.scene();
		const item = h.hit.type === 'lamp' ? scene.lamps.find((l) => l.id === h.hit.id) : h.hit.type === 'zone' ? scene.zones.find((z) => z.id === h.hit.id) : scene.objects.find((o) => o.id === h.hit.id);
		const name = item?.name || h.hit.id;
		return { text: h.count > 1 ? `${name} ${h.index + 1}/${h.count}` : name, x: pickAt.x, y: pickAt.y };
	});
	function pickHits(e: MouseEvent) {
		// The read-only view has its own canvas
		const canvas = roCanvas ?? ctl.canvas;
		if (!canvas) return [];
		const [x, y] = canvas.pointerToRoom(e);
		const [x1] = canvas.pointerToRoom({ clientX: e.clientX + 1, clientY: e.clientY } as MouseEvent);
		return ctl.viewHitsAt(x, y, Math.abs(x1 - x) * PICK_REACH_PX);
	}
	function onPickDown(e: PointerEvent) {
		pickDown = picking && e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
	}
	function onPickUp(e: PointerEvent) {
		const d = pickDown;
		pickDown = null;
		// A press that did not travel is a click; a drag panned the view
		if (!picking || !d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
		if (!(e.target as Element | null)?.closest?.('svg.plan')) return;
		ctl.viewPick(pickHits(e));
	}
	function onPickMove(e: PointerEvent) {
		if (!picking) return;
		if (e.buttons || !(e.target as Element | null)?.closest?.('svg.plan')) {
			pickAt = null;
			ctl.setViewHover([]);
		} else {
			pickAt = { x: e.clientX, y: e.clientY };
			ctl.setViewHover(pickHits(e));
		}
	}
	const roZones = $derived(
		ctl.surfaceZones
			.filter((z) => z.id === ctl.selectedZoneId || z.id === hovered('zones'))
			.map((z) => ({ id: z.id, volume: z.type === 'volume', selected: z.id === ctl.selectedZoneId, footprint: zoneFootprint(z) }))
	);
	// Wall planes on the read-only wall view: the selected or hovered one
	const roWallPlanes = $derived((ctl.wallView?.planes ?? []).filter((z) => z.id === ctl.selectedZoneId || z.id === hovered('zones')));
	/** A zone outline picked on the canvas (not mid-draw or mid-place): selected, and a drag from there moves it. */
	function zoneDown(e: PointerEvent, id: string) {
		if (ctl.drawing || ctl.placing || ctl.pointPick || e.button !== 0) return;
		// A calc point's Move or Aim armed: the press is the tool's, as on empty canvas
		if (ctl.selectedPoint && (ctl.activeTool === 'move' || ctl.activeTool === 'aim')) return;
		e.stopPropagation();
		const surface = ctl.surface;
		ctl.clickZone(id);
		// Only on the same canvas (a wall plane picked on the floor opens its wall)
		if (ctl.surface === surface) ctl.canvas?.startBodyDrag(e);
	}

	function onKey(event: KeyboardEvent) {
		// Only keys meant for the plan: not behind a dialog, not in the results column
		if (!planShouldHandleKey(event, ctl.inDialog)) return;
		const key = event.key.toLowerCase();
		if ((key === 'h' || key === 'z') && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
			event.preventDefault();
			userSettings.update((st) => ({ ...st, planNavMode: key === 'h' ? 'hand' : 'zoom' }));
			return;
		}
		ctl.onWindowKey(event);
		if (handleEscape && event.key === 'Escape') ctl.onEscapeKey();
	}

	// Typing on the plan: a lamp's or a calc point's X / Y / Z (double-click it or its
	// aim dot), or a lamp's, point's or zone's name (double-click its label)
	type PaneInline =
		| { kind: 'position'; target: 'lamp' | 'point'; id: string }
		| { kind: 'rename'; target: 'lamp' | 'zone'; id: string; name: string; at: Vertex };
	let paneInline = $state<PaneInline | null>(null);
	const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
	const fmtLen = (v: number) => displayDimension(v, precision);
	// Another context, surface or a gesture closes it
	$effect(() => {
		void [ctl.context, ctl.surface, ctl.drawing];
		untrack(() => (paneInline = null));
	});
	function closePaneInline() {
		paneInline = null;
		ctl.canvas?.focus();
	}
	function onLampDblClick(e: MouseEvent, id: string) {
		if (!(ctl.onLamps || ctl.onZones) || ctl.onWall || ctl.drawing || ctl.placing || ctl.pointPick) return;
		e.preventDefault();
		e.stopPropagation();
		paneInline = { kind: 'position', target: ctl.onLamps ? 'lamp' : 'point', id };
	}
	/** Move the calc point to the typed position; its aim point goes with it, as a lamp's. */
	function applyPointPosition(id: string, [a, b, c]: string[]): boolean {
		const zone = ctl.userZones.find((z) => z.id === id && z.type === 'point');
		const x = parseCoordinateInput(a, units);
		const y = parseCoordinateInput(b, units);
		const z = parseCoordinateInput(c, units);
		if (!zone || x === null || y === null || z === null) return false;
		closePaneInline();
		const at = pointPlacement(zone);
		if (x === at.x && y === at.y && z === at.z) return true;
		ctl.actions.updateZone(id, movePointWithAim(zone, x, y, z));
		return true;
	}
	/** A press on a name label stays there, so its double-click reaches it. */
	function onNameLabelDown(e: PointerEvent) {
		if (e.button === 0) e.stopPropagation();
	}
	function onNameLabelDblClick(e: MouseEvent, target: 'lamp' | 'zone', id: string, name: string, at: Vertex) {
		if (ctl.drawing || ctl.placing || ctl.pointPick) return;
		e.preventDefault();
		e.stopPropagation();
		paneInline = { kind: 'rename', target, id, name, at };
	}
	/** Move the lamp to the typed position, carrying its aim point along (as the lamp editor does). */
	function applyLampPosition(id: string, [a, b, c]: string[]): boolean {
		const lamp = lamps.find((l) => l.id === id);
		const x = parseCoordinateInput(a, units);
		const y = parseCoordinateInput(b, units);
		const z = parseCoordinateInput(c, units);
		if (!lamp || x === null || y === null || z === null) return false;
		closePaneInline();
		if (x === lamp.x && y === lamp.y && z === lamp.z) return true;
		ctl.actions.updateLamp(id, moveLampWithAim(lamp, x, y, z));
		return true;
	}
	function applyRename(target: 'lamp' | 'zone', id: string, old: string, [name]: string[]): boolean {
		if (!name) return false;
		closePaneInline();
		if (name === old) return true;
		if (target === 'lamp') ctl.actions.updateLamp(id, { name });
		else ctl.actions.updateZone(id, { name });
		return true;
	}

	// An empty polygon for the read-only canvas to bind
	let roDraft = $state<Vertex[]>([]);
	// The read-only wall view edits nothing, so it binds an empty polygon too
	let wallDraft = $state<Vertex[]>([]);
	const wallLabel = $derived(`${surfaceName(ctl.surface)} elevation`);
	// A point's Place or Aim pick runs on the plan while it is the main view
	$effect(() => {
		ctl.syncPointPick(!mini && !ro ? $pickMode : null);
	});
	/** Pixels Fit keeps clear top and bottom for the main view's corner controls: 36 px control + 8 px inset. */
	const FIT_INSET = 52;
	/** The phone's view (no view tools of its own): Fit centres the room, clear of its corner controls in the summary too, with this much room left and right for the labels. */
	const phoneFit = $derived(!mini && !viewTools);
	const FIT_INSET_X = 20;
	const fitInsetY = $derived(phoneFit ? FIT_INSET : mini || readonly ? 0 : FIT_INSET);
	let roCanvas = $state<PlanCanvas | null>(null);

	// Fit the room again when the controller asks (another project was opened, a
	// typed room size). After a tick, so the canvas has the new outline first.
	$effect(() => {
		if (ctl.fitRequest === 0) return;
		untrack(() => tick().then(() => (ro ? roCanvas : ctl.canvas)?.fitView()));
	});

	// Follow the stored polygon (an undo, a units switch, a backend nudge), except
	// mid-gesture or while a local invalid edit is on screen.
	$effect(() => {
		if (ro) return;
		const src = ctl.source;
		const yaw = ctl.sourceYaw;
		untrack(() => ctl.followSource(src, yaw));
	});

	// While drawing, Ctrl+Z drops the last corner; with an invalid edit on
	// screen it drops that edit. Otherwise the app-wide undo runs.
	$effect(() => {
		if (ro) return;
		return pushUndoInterceptor((key) => key === 'undo' && ctl.undoInterceptor());
	});
</script>

<svelte:window onkeydown={ro ? undefined : onKey} />

<!-- The walls meeting this one, under its bottom corners -->
{#snippet neighbours(c: CanvasContext, labels: { left: string; right: string }, length: number)}
	{@const l = c.toScreen(0, 0)}
	{@const r = c.toScreen(length, 0)}
	<span class="wall-neighbour left" style="left: {l[0]}px; top: {l[1] + 6}px">{labels.left}</span>
	<span class="wall-neighbour right" style="left: {r[0]}px; top: {r[1] + 6}px">{labels.right}</span>
{/snippet}

<!-- The lamps' photometric webs, projected on the floor/ceiling or the wall shown (display-only, under the markers) -->
{#snippet webs(c: CanvasContext, wall: boolean)}
	<PlanWebLayer
		{lamps}
		room={ctl.scene().room}
		hidden={ctl.scene().hidden?.lamps}
		{units}
		seg={wall ? ctl.wallSeg : null}
		opacity={wall ? (ctl.wallView?.lampOpacity ?? {}) : undefined}
		px={c.px}
	/>
{/snippet}

<!-- The zones' grid points or results, over the room's fill and under everything else -->
{#snippet zoneFields(c: CanvasContext)}
	<PlanZoneField zones={shownFields} allZones={ctl.scene().zones} room={ctl.scene().room} px={c.px} selectedId={ctl.selectedZoneId} hoveredId={hovered('zones')} live={ro ? null : ctl.liveZone} />
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="plan-pane" class:mini data-plan-scope onpointerdowncapture={onPickDown} onpointerup={onPickUp} onpointermove={onPickMove} onpointerleave={() => { if (picking) { pickAt = null; ctl.setViewHover([]); } }}>
	{#if pickChip}
		<div class="pick-chip" style="left: {pickChip.x + 14}px; top: {pickChip.y + 14}px">{pickChip.text}</div>
	{/if}
	{#if toolbar && !ro}
		<div class="surface-row">
			<SurfaceSwitcher surface={ctl.surface} surfaces={ctl.surfaces} onSelect={ctl.setSurface} />
		</div>
	{/if}

	{#if ctl.wallView}
		<!-- A wall, face-on as seen from inside (wallToCanvas): what stands in front of it, faded by distance -->
		{@const wv = ctl.wallView}
		{#if ro}
			<PlanCanvas
				fitInset={fitInsetY}
				fitCentre={phoneFit}
				fitInsetX={phoneFit ? FIT_INSET_X : 0}
				bind:this={roCanvas}
				navControls={navTools}
				{imageTools}
				bind:draft={wallDraft}
				{units}
				onUnitsChange={mini ? undefined : ctl.handleUnitsChange}
				{precision}
				fallbackFit={wv.outline}
				lamps={wv.lamps}
				lampOpacity={wv.lampOpacity}
				selectedLampIds={ctl.selectedLampIds}
				highlightedLampIds={roHighlightedLamps}
				objects={[]}
				shapes={wv.shapes}
				outline={wv.outline}
				outlineSnapPx={ctl.onZones ? ZONE_OUTLINE_SNAP_PX : undefined}
				ariaLabel={wallLabel}
				{showGrid}
				{gridFade}
			>
				{#snippet field(c)}{@render zoneFields(c)}{/snippet}
				{#snippet overlay(c)}
					{@render webs(c, true)}
					{#each roWallPlanes as z (z.id)}
						<polygon class="ro-zone" class:selected={z.id === ctl.selectedZoneId} class:highlighted={z.id !== ctl.selectedZoneId} class:results={resultZoneIds.has(z.id)} points={points(z.vertices)} stroke-width={c.px * 2} stroke-dasharray="{c.px * 6} {c.px * 3}" />
					{/each}
				{/snippet}
				{#snippet hud(c)}{@render neighbours(c, wv.labels, wv.outline[1][0])}{/snippet}
			</PlanCanvas>
		{:else}
			<PlanCanvas
				fitInset={fitInsetY}
				fitCentre={phoneFit}
				fitInsetX={phoneFit ? FIT_INSET_X : 0}
				bind:this={ctl.canvas}
				navControls={navTools}
				{imageTools}
				bind:draft={ctl.draft}
				bind:drawing={ctl.drawing}
				bind:selectedIndex={ctl.selectedIndex}
				bind:tool={ctl.tool}
				{units}
				onUnitsChange={mini ? undefined : ctl.handleUnitsChange}
				{precision}
				fallbackFit={wv.outline}
				lamps={wv.lamps}
				lampOpacity={wv.lampOpacity}
				selectedLampIds={ctl.selectedLampIds}
				objects={[]}
				shapes={wv.shapes}
				outline={wv.outline}
				outlineSnapPx={ctl.onZones ? ZONE_OUTLINE_SNAP_PX : undefined}
				draggableBody={ctl.onZones && !!ctl.selectedWallPlane}
				{draftFill}
				transformable={ctl.transformable}
				bind:yaw={ctl.draftYaw}
				onBodyDoubleClick={ctl.editCorners}
				onDrawEnd={ctl.onDrawEnd}
				onEdit={ctl.commitDraft}
				toolCursor={ctl.toolCursor}
				invalid={!ctl.drawing && ctl.validationMessage !== null && ctl.draft.length >= 3}
				onShapeClick={ctl.onObstacles ? ctl.onWallShapeDown : undefined}
				coordLabels={['X', 'Z']}
				onCustomClick={ctl.onCustomClick}
				onCustomMove={ctl.onCustomMove}
				onCustomLeave={ctl.onCustomLeave}
				onHostMove={ctl.onHostMove}
				onHostPointerUp={ctl.onHostPointerUp}
				onHostCancel={ctl.cancelHostDrag}
				ariaLabel={wallLabel}
				{showGrid}
				{gridFade}
			>
				{#snippet field(c)}{@render zoneFields(c)}{/snippet}
				{#snippet overlay(c)}
					{@render webs(c, true)}
					{#if ctl.pointPick && ctl.placeCursor}
						<circle class="plan-lamp ghost point" cx={ctl.placeCursor[0]} cy={-ctl.placeCursor[1]} r={c.handleR * 1.5} stroke-width={c.handleR * 0.9} />
					{/if}
					{#if ctl.onZones}
						{#each wv.planes.filter((z) => !hiddenIds?.zones.has(z.id) && (z.id !== ctl.selectedZoneId || (ctl.drawing && z.id !== ctl.redrawZoneId))) as z (z.id)}
							<polygon class="plan-zone" class:off={!z.enabled} class:results={resultZoneIds.has(z.id)} class:highlighted={hovered('zones') === z.id} points={points(z.vertices)} stroke-width={c.px * 1.5} stroke-dasharray="{c.px * 6} {c.px * 3}" role="button" tabindex="-1" aria-label="Zone {z.name}" onpointerdown={(e) => zoneDown(e, z.id)} />
						{/each}
					{/if}
					{#if ctl.onZones}
						<!-- Calc points in front of the wall, as its lamps: drag to move (no aim point here) -->
						{#each ctl.markers as m (m.id)}
							{@const v = ctl.markerView(m)}
							{@const sel = m.id === ctl.selectedMarkerId}
							{#if c.hitPx > c.px * 1.001}<!-- svelte-ignore a11y_no_static_element_interactions --><circle class="plan-hit" cx={v.x} cy={-v.y} r={c.hitPx * 11.7} onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'body')} />{/if}
							<circle class="plan-lamp point" class:selected={sel} class:highlighted={!sel && hovered('zones') === m.id} class:off={!m.enabled} cx={v.x} cy={-v.y} r={c.handleR * 1.5} stroke-width={c.handleR * 0.9} role="button" tabindex="-1" aria-label="Point {m.name}" onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'body')} />
							{#if m.label !== false}
								<text class="plan-lamp-label" x={v.x + c.handleR * 2.3} y={-v.y + c.px * 4} font-size={c.px * 11}>{m.name}</text>
							{/if}
						{/each}
					{/if}
					{#if ctl.onLamps}
						{#each wv.lamps as l (l.id)}
							<circle class="plan-hit" cx={l.x} cy={-l.y} r={Math.max(c.handleR * 1.5, c.hitPx * 11.7)} role="button" tabindex="-1" aria-label="Lamp {l.name || l.id}" onpointerdown={(e) => ctl.onMarkerPointerDown(e, l.id, 'body')} />
						{/each}
					{/if}
				{/snippet}
				{#snippet hud(c)}{@render neighbours(c, wv.labels, wv.outline[1][0])}{/snippet}
			</PlanCanvas>
		{/if}
	{:else if ro}
		<PlanCanvas
			fitInset={fitInsetY}
				fitCentre={phoneFit}
				fitInsetX={phoneFit ? FIT_INSET_X : 0}
			bind:this={roCanvas}
			navControls={navTools}
			{imageTools}
			bind:draft={roDraft}
			{units}
			onUnitsChange={mini ? undefined : ctl.handleUnitsChange}
			{precision}
			fallbackFit={vertices}
			extraFitPoints={ctl.imageFitPoints}
			{lamps}
			selectedLampIds={ctl.selectedLampIds}
			highlightedLampIds={roHighlightedLamps}
			objects={[]}
			shapes={roShapes}
			outline={vertices}
			ariaLabel="Floor plan canvas"
			{showGrid}
			{gridFade}
		>
			{#snippet field(c)}{@render zoneFields(c)}{/snippet}
			{#snippet overlay(c)}
				{@render webs(c, false)}
				{#each roZones as z (z.id)}
					<polygon class="ro-zone" class:volume={z.volume} class:results={resultZoneIds.has(z.id)} class:selected={z.selected} class:highlighted={!z.selected} points={points(z.footprint)} stroke-width={c.px * 2} stroke-dasharray="{c.px * 6} {c.px * 3}" />
				{/each}
			{/snippet}
			{#snippet underlay()}
				{#if ctl.planImage && planImageShown}
					<image
						class="plan-image"
						href={ctl.planImage.href}
						x={ctl.planImage.x}
						y={-(ctl.planImage.y + ctl.planImage.height)}
						width={ctl.planImage.width}
						height={ctl.planImage.height}
						opacity={ctl.planImage.opacity}
						transform={ctl.planImage.transform}
						preserveAspectRatio="none"
						role="img"
						aria-label="Floor plan reference image"
					/>
				{/if}
			{/snippet}
		</PlanCanvas>
	{:else}
		<PlanCanvas
			fitInset={fitInsetY}
				fitCentre={phoneFit}
				fitInsetX={phoneFit ? FIT_INSET_X : 0}
			bind:this={ctl.canvas}
			navControls={navTools}
			{imageTools}
			bind:draft={ctl.draft}
			bind:drawing={ctl.drawing}
			bind:selectedIndex={ctl.selectedIndex}
			bind:tool={ctl.tool}
			{units}
			onUnitsChange={mini ? undefined : ctl.handleUnitsChange}
			{precision}
			fallbackFit={vertices}
			extraFitPoints={ctl.imageFitPoints}
			lamps={ctl.onLamps ? [] : lamps}
			objects={[]}
			shapes={ctl.onCeiling ? [] : ctl.shapes}
			outline={ctl.onOutline ? undefined : vertices}
			outlineSnapPx={ctl.onZones ? ZONE_OUTLINE_SNAP_PX : undefined}
			allowNegative={ctl.onObstacles}
			draggableBody={ctl.onObstacles || (ctl.onZones && !!ctl.selectedFootprint) || (ctl.onCeiling && !!ctl.editableKeepOut) || (ctl.onOutline && ctl.transformable)}
			touchMovesBody={!ctl.onOutline}
			dblClickCorners={ctl.onCeiling}
			selectedDraft={ctl.onCeiling && !!ctl.editableKeepOut}
			{draftFill}
			transformable={ctl.transformable}
			bind:yaw={ctl.draftYaw}
			onBodyDoubleClick={ctl.editCorners}
			onShapeClick={ctl.onObstacles ? ctl.clickObstacle : undefined}
			onShapeRename={(id, name) => ctl.actions.updateObstacle(id, { name })}
			onDrawEnd={ctl.onDrawEnd}
			onEdit={ctl.onCanvasEdit}
			toolCursor={ctl.toolCursor}
			invalid={!ctl.drawing && ctl.validationMessage !== null && ctl.draft.length >= 3}
			ariaLabel="Floor plan canvas"
			onCustomClick={ctl.onCustomClick}
			onCustomMove={ctl.onCustomMove}
			onCustomLeave={ctl.onCustomLeave}
			onHostMove={ctl.onHostMove}
			onHostPointerUp={ctl.onHostPointerUp}
			onHostCancel={ctl.cancelHostDrag}
			onBackgroundDragStart={ctl.onBackgroundDragStart}
			onBackgroundPointerDown={ctl.onBackgroundPointerDown}
			{showGrid}
			{gridFade}
		>
			{#snippet underlay(c)}
				{#if onCeilingSurface && ceiling.ceilingShown && vertices.length >= 3}
					<polygon class="ceiling-fill" points={points(vertices)} />
					{#each ctl.tileSegments as t, i (i)}
						<line class="tile-line" x1={t.x1} y1={-t.y1} x2={t.x2} y2={-t.y2} stroke-width={c.px} />
					{/each}
				{/if}
				<!-- Reference image (bottom-left anchored; SVG y is flipped) -->
				{#if ctl.planImage && planImageShown}
					<image
						class="plan-image"
						href={ctl.planImage.href}
						x={ctl.planImage.x}
						y={-(ctl.planImage.y + ctl.planImage.height)}
						width={ctl.planImage.width}
						height={ctl.planImage.height}
						opacity={ctl.planImage.opacity}
						transform={ctl.planImage.transform}
						preserveAspectRatio="none"
						role="img"
						aria-label="Floor plan reference image"
						class:interactive={ctl.planInteractive}
						class:selected={ctl.planSelected}
						onpointerdown={ctl.onPlanPointerDown}
					/>
					{#if ctl.planSelected && planImageShown}
						<rect class="plan-outline" x={ctl.planImage.x} y={-(ctl.planImage.y + ctl.planImage.height)} width={ctl.planImage.width} height={ctl.planImage.height} transform={ctl.planImage.transform} stroke-width={c.px * 2} stroke-dasharray="{c.px * 6} {c.px * 4}" />
					{/if}
				{/if}
			{/snippet}
			{#snippet field(c)}{@render zoneFields(c)}{/snippet}
			{#snippet overlay(c)}
				{@render webs(c, false)}
				{#each ceilingItems as it (it.id)}
					{@const sel = it.id === ctl.selectedCeilingId}
					{#if it.kind === 'keep'}
						{#if !sel || ctl.drawing}
							<polygon class="ceiling-keep" points={points(it.vertices)} stroke-width={c.px * 1.5} stroke-dasharray="{c.px * 6} {c.px * 4}" role="button" tabindex="-1" aria-label={it.name} onpointerdown={(e) => ceilingDown(e, it.id)} />
						{/if}
					{:else}
						{@const [ix, iy] = ctl.ceilingItemAt(it)}
						{@const r = c.px * 9}
						<g class="ceiling-item" class:selected={sel} role="button" tabindex="-1" aria-label={it.name} onpointerdown={(e) => ceilingDown(e, it.id)}>
							<circle class="ceiling-hit" cx={ix} cy={-iy} r={Math.max(c.hitPx * 11.7, r * 1.3)} />
							{#if sel}<circle class="ceiling-ring" cx={ix} cy={-iy} r={r * 1.35} stroke-width={c.px * 2} />{/if}
							<CeilingIcon kind={it.kind} size={r * 2} x={ix - r} y={-iy - r} />
						</g>
					{/if}
				{/each}
				{#if ctl.onZones}
					{#if ctl.surface === 'floor'}
						{#each ctl.wallPlaneLines.filter((l) => !hiddenIds?.zones.has(l.id)) as l (l.id)}
							<line class="plan-zone wall-plane" class:off={!l.enabled} class:highlighted={hovered('zones') === l.id} x1={l.x1} y1={-l.y1} x2={l.x2} y2={-l.y2} stroke-width={c.px * 6} role="button" tabindex="-1" aria-label="Zone {l.name}" onpointerdown={(e) => zoneDown(e, l.id)} />
						{/each}
					{/if}
					{#each ctl.surfaceZones.filter((z) => !hiddenIds?.zones.has(z.id) && (z.id !== ctl.selectedZoneId || (ctl.drawing && z.id !== ctl.redrawZoneId))) as z (z.id)}
						{@const fp = zoneFootprint(z)}
						<polygon class="plan-zone" class:volume={z.type === 'volume'} class:results={resultZoneIds.has(z.id)} class:off={z.enabled === false} class:highlighted={hovered('zones') === z.id} points={fp.map(([x, y]) => `${x},${-y}`).join(' ')} stroke-width={c.px * 1.5} stroke-dasharray="{c.px * 6} {c.px * 3}" role="button" tabindex="-1" aria-label="Zone {z.name || z.id}" onpointerdown={(e) => zoneDown(e, z.id)} />
						{@const lx = Math.min(...fp.map((p) => p[0])) + c.px * 4}
						{@const ly = Math.max(...fp.map((p) => p[1])) - c.px * 13}
						{#if z.show_label_2d !== false}
							<!-- svelte-ignore a11y_no_static_element_interactions -->
							<text class="plan-lamp-label renamable" class:editing={paneInline?.kind === 'rename' && paneInline.id === z.id} x={lx} y={-ly} font-size={c.px * 11}
								onpointerdown={onNameLabelDown} ondblclick={(e) => onNameLabelDblClick(e, 'zone', z.id, z.name || z.id, [lx + c.px * 40, ly + c.px * 4])}>{z.name || z.id}</text>
						{/if}
					{/each}
				{/if}
				{#if ctl.onLamps || ctl.onZones}
					{#each ctl.markers as m (m.id)}
						{@const v = ctl.markerView(m)}
						{@const sel = ctl.onLamps ? ctl.selectedLampIds.includes(m.id) : m.id === ctl.selectedMarkerId}
						{#if Math.hypot(v.ax - v.x, v.ay - v.y) > c.px * 2}
							<line class="aim-line" class:selected={sel} class:highlighted={!sel && hovered(ctl.onLamps ? 'lamps' : 'zones') === m.id} class:point={ctl.onZones} x1={v.x} y1={-v.y} x2={v.ax} y2={-v.ay} stroke-width={c.px * 1.5} stroke-dasharray="{c.px * 5} {c.px * 3}" />
						{/if}
						{#if c.hitPx > c.px * 1.001}<!-- svelte-ignore a11y_no_static_element_interactions --><circle class="plan-hit" class:aiming={ctl.activeTool === 'aim'} cx={v.x} cy={-v.y} r={c.hitPx * 11.7} onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'body')} ondblclick={(e) => onLampDblClick(e, m.id)} />{/if}
						<circle class="plan-lamp" class:point={ctl.onZones} class:aiming={ctl.activeTool === 'aim'} class:selected={sel} class:highlighted={!sel && hovered(ctl.onLamps ? 'lamps' : 'zones') === m.id} class:off={!m.enabled} cx={v.x} cy={-v.y} r={c.handleR * 1.5} stroke-width={c.handleR * 0.9} role="button" tabindex="-1" aria-label="{ctl.onLamps ? 'Lamp' : 'Point'} {m.name}" onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'body')} ondblclick={(e) => onLampDblClick(e, m.id)} />
						{#if c.hitPx > c.px * 1.001}<!-- svelte-ignore a11y_no_static_element_interactions --><circle class="plan-hit aim" cx={v.ax} cy={-v.ay} r={c.hitPx * 4.5} onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'aim')} ondblclick={(e) => onLampDblClick(e, m.id)} />{/if}
						<circle class="plan-aim" class:point={ctl.onZones} class:selected={sel} class:highlighted={!sel && hovered(ctl.onLamps ? 'lamps' : 'zones') === m.id} cx={v.ax} cy={-v.ay} r={c.handleR * 0.75} role="button" tabindex="-1" aria-label="Aim of {m.name}" onpointerdown={(e) => ctl.onMarkerPointerDown(e, m.id, 'aim')} ondblclick={(e) => onLampDblClick(e, m.id)} />
						{#if m.label !== false}
							<!-- svelte-ignore a11y_no_static_element_interactions -->
							<text class="plan-lamp-label renamable" class:editing={paneInline?.kind === 'rename' && paneInline.id === m.id} x={v.x + c.handleR * 2.3} y={-v.y + c.px * 4} font-size={c.px * 11}
								onpointerdown={onNameLabelDown} ondblclick={(e) => onNameLabelDblClick(e, ctl.onLamps ? 'lamp' : 'zone', m.id, m.name, [v.x + c.handleR * 2.3 + c.px * 40, v.y])}>{m.name}</text>
						{/if}
					{/each}
					{#if ctl.marquee}
						{@const mx = Math.min(ctl.marquee.a[0], ctl.marquee.b[0])}
						{@const my = Math.max(ctl.marquee.a[1], ctl.marquee.b[1])}
						<rect class="marquee" x={mx} y={-my} width={Math.abs(ctl.marquee.b[0] - ctl.marquee.a[0])} height={Math.abs(ctl.marquee.b[1] - ctl.marquee.a[1])} stroke-width={c.px * 1.5} stroke-dasharray="{c.px * 5} {c.px * 3}" />
					{/if}
					{#if (ctl.placing || ctl.pointPick) && ctl.placeCursor}
						<circle class="plan-lamp ghost" class:point={ctl.onZones} cx={ctl.placeCursor[0]} cy={-ctl.placeCursor[1]} r={c.handleR * 1.5} stroke-width={c.handleR * 0.9} />
					{/if}
				{/if}
				{#if ctl.onReflectance && ctl.hoveredSurface === 'walls' && vertices.length >= 3}
					<polygon class="surface-highlight" points={vertices.map(([x, y]) => `${x},${-y}`).join(' ')} stroke-width={c.px * 5} />
				{/if}
			{/snippet}
			{#snippet hud(c)}
				{#if paneInline}
					{@const pi = paneInline}
					{#if pi.kind === 'position' && pi.target === 'point'}
						{@const zone = ctl.userZones.find((z) => z.id === pi.id)}
						{#if zone}
							{@const at = pointPlacement(zone)}
							{@const [sx, sy] = c.toScreen(at.x, at.y)}
							{#key pi}
								<InlineValueInput
									x={sx}
									y={sy - 34}
									ariaLabel={zone.name || zone.id}
									fields={[{ label: 'X', value: fmtLen(at.x) }, { label: 'Y', value: fmtLen(at.y) }, { label: 'Z', value: fmtLen(at.z) }]}
									onApply={(v) => applyPointPosition(pi.id, v)}
									onCancel={closePaneInline}
								/>
							{/key}
						{/if}
					{:else if pi.kind === 'position'}
						{@const lamp = lamps.find((l) => l.id === pi.id)}
						{#if lamp}
							{@const [sx, sy] = c.toScreen(lamp.x, lamp.y)}
							{#key pi}
								<InlineValueInput
									x={sx}
									y={sy - 34}
									ariaLabel={lamp.name || lamp.id}
									fields={[{ label: 'X', value: fmtLen(lamp.x) }, { label: 'Y', value: fmtLen(lamp.y) }, { label: 'Z', value: fmtLen(lamp.z) }]}
									onApply={(v) => applyLampPosition(pi.id, v)}
									onCancel={closePaneInline}
								/>
							{/key}
						{/if}
					{:else}
						{@const [sx, sy] = c.toScreen(pi.at[0], pi.at[1])}
						{#key pi}
							<InlineValueInput
								x={sx}
								y={sy}
								ariaLabel="Name"
								fields={[{ value: pi.name, text: true }]}
								onApply={(v) => applyRename(pi.target, pi.id, pi.name, v)}
								onCancel={closePaneInline}
							/>
						{/key}
					{/if}
				{/if}
				{#if ctl.planSelected && ctl.placement && ctl.planImage}
					{@const anchor = c.toScreen(ctl.planImage.x, ctl.planImage.y)}
					<div class="plan-readout" style="left: {anchor[0]}px; top: {anchor[1] + 6}px" role="group" aria-label="Floorplan position">
						<label>x <ValidatedNumberInput value={ctl.placement.offsetX * ctl.k} {precision} step={ctl.snapStep} oncommit={(v) => ctl.setOffset('offsetX', v)} /></label>
						<label>y <ValidatedNumberInput value={ctl.placement.offsetY * ctl.k} {precision} step={ctl.snapStep} oncommit={(v) => ctl.setOffset('offsetY', v)} /></label>
						<span>{ctl.unit}</span>
					</div>
				{/if}
			{/snippet}
		</PlanCanvas>
	{/if}

	{#if toolbar && !ro}
		<div class="pane-strip"><PlanEditStrip controller={ctl} /></div>
	{/if}
</div>

{#if !readonly}
	{#if ctl.pendingLeave}
		{@const footprint = ctl.onObstacles || ctl.onZones}
		<ConfirmDialog
			title={footprint ? 'Footprint not saved' : 'Outline not saved'}
			message={footprint
				? "The footprint on screen isn't valid, so it wasn't applied. Keep the last saved footprint, or go back and fix it."
				: "The outline on screen isn't valid, so it wasn't applied. Keep the last saved outline, or go back and fix it."}
			confirmLabel={footprint ? 'Keep saved footprint' : 'Keep saved outline'}
			cancelLabel="Keep editing"
			variant="warning"
			onConfirm={() => ctl.resolveLeave('keep-saved')}
			onCancel={() => ctl.resolveLeave('stay')}
		/>
	{/if}
{/if}

<style>
	/* What a click would select, beside the pointer (the 3D view's chip) */
	.pick-chip {
		position: fixed;
		z-index: 20;
		padding: 2px 6px;
		background: color-mix(in srgb, var(--color-bg-secondary) 90%, transparent);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm, 4px);
		color: var(--color-text);
		font-size: 0.75rem;
		white-space: nowrap;
		pointer-events: none;
	}
	.plan-pane {
		flex: 1 1 auto;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: var(--spacing-xs);
	}
	.surface-row,
	.pane-strip {
		display: flex;
	}
	.plan-image {
		pointer-events: none;
		image-rendering: auto;
	}
	.plan-image.interactive {
		pointer-events: all;
		cursor: pointer;
	}
	.plan-image.selected {
		cursor: grab;
	}
	/* The selected floor-plan image */
	.plan-outline {
		fill: none;
		stroke: var(--color-scene-selected);
		pointer-events: none;
	}
	.plan-readout {
		position: absolute;
		display: flex;
		gap: var(--spacing-xs);
		align-items: center;
		padding: 3px 6px;
		font-size: var(--font-size-xs);
		color: var(--color-text-muted);
		background: var(--color-bg, #fff);
		border: 1px solid var(--color-scene-selected);
		border-radius: var(--radius-sm, 4px);
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
	}
	.plan-readout label {
		display: flex;
		gap: 4px;
		align-items: center;
	}
	.plan-readout :global(input) {
		width: 4.2rem;
		padding: 2px 4px;
		font-size: var(--font-size-xs);
	}
	.marquee {
		fill: color-mix(in srgb, var(--color-highlight) 10%, transparent);
		stroke: var(--color-highlight);
		pointer-events: none;
	}
	.plan-hit {
		fill: transparent;
		stroke: none;
		pointer-events: all;
		cursor: grab;
	}
	.plan-hit.aiming,
	.plan-hit.aim {
		cursor: crosshair;
	}
	.plan-lamp.aiming {
		cursor: crosshair;
	}
	/* Idle lamps and points are neutral; the selected one wears the selection cyan, as its
	   row in the editor, and a hovered one the same cyan, fainter
	   (--color-accent is the slate scene wire inside the plan) */
	.plan-lamp {
		fill: none;
		stroke: var(--color-scene-item);
		pointer-events: stroke;
		cursor: grab;
	}
	.plan-lamp.highlighted,
	.aim-line.highlighted {
		stroke: color-mix(in srgb, var(--color-scene-selected) 55%, transparent);
	}
	.plan-aim.highlighted {
		fill: color-mix(in srgb, var(--color-scene-selected) 55%, transparent);
	}
	.plan-lamp.selected {
		stroke: var(--color-scene-selected);
	}
	.plan-lamp.off {
		stroke-opacity: 0.45;
	}
	.plan-lamp.ghost {
		stroke-opacity: 0.5;
		pointer-events: none;
	}
	.plan-aim {
		fill: var(--color-scene-item);
		stroke: var(--color-bg, #fff);
		stroke-width: 0;
		cursor: crosshair;
	}
	.plan-aim.selected {
		fill: var(--color-scene-selected);
	}
	.aim-line {
		stroke: var(--color-scene-item);
		opacity: 0.8;
		pointer-events: none;
	}
	.aim-line.selected {
		stroke: var(--color-scene-selected);
		opacity: 1;
	}
	.ro-zone {
		fill: color-mix(in srgb, var(--color-scene-selected) 14%, transparent);
		stroke: var(--color-scene-selected);
		pointer-events: none;
	}
	.ro-zone.highlighted {
		fill: color-mix(in srgb, var(--color-scene-selected) 8%, transparent);
		stroke-opacity: 0.6;
	}
	/* Over a zone's own results the selection and hover are its outline only */
	.ro-zone.results {
		fill: none;
	}
	.plan-zone {
		fill: color-mix(in srgb, var(--color-scene-item) 10%, transparent);
		stroke: var(--color-scene-item);
		cursor: pointer;
	}
	.plan-zone.volume {
		fill: color-mix(in srgb, var(--color-scene-item) 18%, transparent);
	}
	.plan-zone.highlighted,
	.plan-zone:hover {
		fill: color-mix(in srgb, var(--color-scene-selected) 14%, transparent);
		stroke: color-mix(in srgb, var(--color-scene-selected) 55%, transparent);
	}
	.plan-zone.results {
		fill: transparent;
	}
	.plan-zone.off {
		fill: none;
		stroke-opacity: 0.5;
	}
	.plan-zone.wall-plane {
		stroke-linecap: round;
		stroke-opacity: 0.75;
	}
	.plan-lamp-label {
		fill: var(--color-text, #1f2328);
		paint-order: stroke;
		stroke: var(--color-bg, #fff);
		stroke-width: 0.25em;
		stroke-linejoin: round;
		pointer-events: none;
	}
	.plan-lamp-label.renamable {
		pointer-events: auto;
		cursor: text;
	}
	.plan-lamp-label.editing {
		visibility: hidden;
	}
	/* The surface hovered in the Reflectance list: the hover cyan */
	.surface-highlight {
		fill: color-mix(in srgb, var(--color-scene-selected) 8%, transparent);
		stroke: color-mix(in srgb, var(--color-scene-selected) 60%, transparent);
		stroke-linejoin: round;
		pointer-events: none;
	}
	.ceiling-fill {
		fill: color-mix(in srgb, var(--color-scene-wire) 8%, transparent);
		stroke: none;
		pointer-events: none;
	}
	.tile-line {
		stroke: var(--color-text-muted);
		stroke-opacity: 0.45;
		pointer-events: none;
	}
	.ceiling-keep {
		fill: color-mix(in srgb, var(--color-danger) 10%, transparent);
		stroke: var(--color-danger);
		stroke-linejoin: round;
		cursor: pointer;
	}
	.ceiling-item {
		color: var(--color-scene-item);
		cursor: move;
	}
	.ceiling-item.selected {
		color: var(--color-scene-selected);
	}
	.ceiling-hit {
		fill: transparent;
		stroke: none;
		pointer-events: all;
	}
	.ceiling-ring {
		fill: none;
		stroke: var(--color-scene-selected);
		pointer-events: none;
	}
	.ceiling-item :global(svg) {
		pointer-events: none;
	}
	.wall-neighbour {
		position: absolute;
		font-size: var(--font-size-xs);
		color: var(--color-text-muted);
		white-space: nowrap;
		pointer-events: none;
	}
	.wall-neighbour.right {
		transform: translateX(-100%);
	}
</style>

