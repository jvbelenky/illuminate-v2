<script lang="ts">
	// One item in an editor list: a lead mark, the name (renamed with the
	// pencil once the row is open), copy / delete icons, a divider, and the eye and calculator toggles. The open
	// row shows its editor beneath, passed in as children.
	import type { Snippet } from 'svelte';
	import Glyph from '$lib/workspace/Glyph.svelte';

	interface Props {
		id: string;
		name: string;
		subtitle?: string;
		italicSubtitle?: boolean;
		/** Standard items keep their name. */
		renamable?: boolean;
		/** The row's editor is showing. */
		open: boolean;
		/** Several rows can be selected without any of them being open. */
		selected?: boolean;
		hidden: boolean;
		/** Included in calculations. */
		enabled?: boolean;
		onToggleOpen: (event: MouseEvent) => void;
		onRename: (name: string) => void;
		onToggleHidden: () => void;
		/** Without it the row has no calculation toggle (ceiling items). */
		onToggleEnabled?: () => void;
		/** Without them the row has no copy / delete icons (standard zones). */
		onCopy?: () => void;
		onDelete?: () => void;
		copyDisabled?: boolean;
		deleteDisabled?: boolean;
		/** With it the row has a details button before its toggles: a zone's plot window, a lamp's details window. */
		onDetails?: () => void;
		detailsLabel?: string;
		detailsIcon?: 'plot' | 'info';
		detailsDisabled?: boolean;
		/** The pointer entered (true) or left (false) the row. */
		onHover?: (hovered: boolean) => void;
		/** Wavelength dot or type icon. */
		lead?: Snippet;
		/** The open row's editor. */
		children?: Snippet;
	}

	let { id, name, subtitle, italicSubtitle = false, renamable = true, open, selected = false, hidden, enabled = true, onToggleOpen, onRename, onToggleHidden, onToggleEnabled, onCopy, onDelete, copyDisabled = false, deleteDisabled = false, onDetails, detailsLabel = 'Details', detailsIcon = 'info', detailsDisabled = false, onHover, lead, children }: Props = $props();

	const label = $derived(name || id);

	let renaming = $state(false);
	let draft = $state('');
	// Enter and Esc end the edit first; the blur that follows must not save again
	let finished = false;

	function startRename() {
		draft = name;
		finished = false;
		renaming = true;
	}

	function finish(save: boolean) {
		if (finished) return;
		finished = true;
		renaming = false;
		const next = draft.trim();
		if (save && next && next !== name) onRename(next);
	}

	function onRenameKey(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			finish(true);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			finish(false);
		}
	}

	function focusAndSelect(node: HTMLInputElement) {
		node.focus();
		node.select();
	}

	// Closing the row ends a rename in progress
	let wasOpen = false;
	$effect(() => {
		if (wasOpen && !open && renaming) finish(false);
		wasOpen = open;
	});
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="editor-row" class:open class:selected class:off={!enabled} data-id={id} onmouseenter={() => onHover?.(true)} onmouseleave={() => onHover?.(false)}>
	<div class="row-head">
		{#if renaming}
			<div class="row-main">
				{#if lead}<span class="lead">{@render lead()}</span>{/if}
				<input type="text" class="rename-input" bind:value={draft} onkeydown={onRenameKey} onblur={() => finish(true)} aria-label="Name" use:focusAndSelect />
			</div>
		{:else}
			<button type="button" class="row-main" aria-expanded={open} onclick={onToggleOpen}>
				{#if lead}<span class="lead">{@render lead()}</span>{/if}
				<span class="text">
					<span class="name">{label}</span>
					{#if subtitle}<span class="subtitle" class:italic={italicSubtitle}>{subtitle}</span>{/if}
				</span>
			</button>
		{/if}
		{#if renamable || onCopy || onDelete}
		<span class="actions">
		{#if renamable}
			<button type="button" class="action" onclick={startRename} aria-label="Rename {label}" title="Rename">
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
					<path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
				</svg>
			</button>
		{/if}
		{#if onCopy}
			<button type="button" class="action" disabled={copyDisabled} onclick={(e) => { e.stopPropagation(); if (!copyDisabled) onCopy(); }} aria-label="Copy (Ctrl+D)" title="Copy (Ctrl+D)">
				<Glyph name="copy" size={16} />
			</button>
		{/if}
		{#if onDelete}
			<button type="button" class="action" disabled={deleteDisabled} onclick={(e) => { e.stopPropagation(); if (!deleteDisabled) onDelete(); }} aria-label="Delete (Del)" title="Delete (Del)">
				<Glyph name="trash" size={16} />
			</button>
		{/if}
		</span>
		<span class="divider" aria-hidden="true"></span>
		{/if}
		<span class="toggles">
		{#if onDetails}
		<button type="button" class="icon-toggle details" disabled={detailsDisabled} onclick={(e) => { e.stopPropagation(); onDetails(); }} aria-label="{detailsLabel}: {label}" title={detailsLabel}>
			<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				{#if detailsIcon === 'plot'}
					<path d="M3 3v18h18" />
					<path d="M7 15l4-5 3 3 5-7" />
				{:else}
					<circle cx="12" cy="12" r="10" />
					<line x1="12" y1="11" x2="12" y2="17" />
					<line x1="12" y1="7.5" x2="12" y2="7.5" />
				{/if}
			</svg>
		</button>
		{/if}
		<button
			type="button"
			class="icon-toggle"
			class:pressed={!hidden}
			onclick={onToggleHidden}
			aria-label={hidden ? `Show ${label}` : `Hide ${label}`}
			title={hidden ? 'Show in views' : 'Hide in views'}
		>
			<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
				{#if !hidden}
					<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
					<circle cx="12" cy="12" r="3" />
				{:else}
					<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
					<path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
					<path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
					<line x1="1" y1="1" x2="23" y2="23" />
				{/if}
			</svg>
		</button>
		{#if onToggleEnabled}
		<button
			type="button"
			class="icon-toggle"
			class:pressed={enabled}
			onclick={onToggleEnabled}
			aria-label={enabled ? `Exclude ${label} from calculations` : `Include ${label} in calculations`}
			title={enabled ? 'Exclude from calculation' : 'Include in calculation'}
		>
			<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
				<rect x="4" y="2" width="16" height="20" rx="2" />
				<line x1="8" y1="6" x2="16" y2="6" />
				<line x1="8" y1="10" x2="10" y2="10" />
				<line x1="14" y1="10" x2="16" y2="10" />
				<line x1="8" y1="14" x2="10" y2="14" />
				<line x1="14" y1="14" x2="16" y2="14" />
				<line x1="8" y1="18" x2="10" y2="18" />
				<line x1="14" y1="18" x2="16" y2="18" />
				{#if !enabled}
					<line x1="1" y1="1" x2="23" y2="23" />
				{/if}
			</svg>
		</button>
		{/if}
		</span>
	</div>
	{#if open && children}
		<div class="row-body">{@render children()}</div>
	{/if}
</div>

<style>
	/* A row is a filled button off the panel behind it; hover tints it with a little of the
	   selection cyan. The open row is a card on the Add cards' surface (bg-secondary, edged
	   as they are), its name bold in the text colour; its borders and dividers are drawn a
	   step stronger so the fields and folds inside stand off it. A row selected without
	   being open (several at once) is tinted cyan, its name bold cyan */
	.editor-row {
		display: flex;
		flex-direction: column;
		background: var(--color-btn-fill);
		border-radius: var(--radius-sm);
		transition: background 0.12s, box-shadow 0.12s;
	}
	.editor-row:not(.open):not(.selected):hover {
		background: color-mix(in srgb, var(--color-scene-selected) 12%, var(--color-btn-fill-hover));
	}
	.editor-row.selected:not(.open) {
		background: color-mix(in srgb, var(--color-scene-selected) 26%, var(--color-btn-fill));
	}
	.editor-row.open {
		--color-border: color-mix(in srgb, var(--color-text) 30%, var(--color-bg-secondary));
		/* Room above the open card's header, and as much again between it and the first section */
		--row-card-pad: 10px;
		background: var(--color-bg-secondary);
		box-shadow: inset 0 0 0 1px var(--color-border);
	}
	.editor-row.open .name {
		font-weight: 600;
		color: var(--color-text);
	}
	.editor-row.selected:not(.open) .name {
		font-weight: 600;
		color: var(--color-scene-selected);
	}
	.row-head {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 3px 10px 3px 14px;
	}
	.editor-row.open > .row-head {
		padding-top: var(--row-card-pad);
	}
	.row-main {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 6px;
		margin: 0;
		padding: 2px 0;
		background: none;
		border: none;
		color: var(--color-text);
		font-size: var(--font-size-base);
		text-align: left;
		cursor: pointer;
	}
	.lead {
		display: inline-flex;
		align-items: center;
		flex: none;
	}
	.text {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.name,
	.subtitle {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.subtitle {
		font-size: var(--font-size-xs);
		color: var(--color-text-muted);
	}
	.subtitle.italic {
		font-style: italic;
	}
	.editor-row.off .text {
		opacity: 0.55;
	}
	.rename-input {
		flex: 1;
		min-width: 0;
		height: 1.6rem;
		padding: 0 6px;
		font-size: var(--font-size-base);
	}
	.actions,
	.toggles {
		display: flex;
		align-items: center;
		gap: 2px;
		flex: none;
	}
	.divider {
		flex: none;
		width: 1px;
		height: 18px;
		margin: 0 3px;
		background: var(--color-border);
	}
	.action,
	.icon-toggle {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		width: 28px;
		height: 28px;
		padding: 0;
		background: var(--color-bg-tertiary);
		border: 1px solid var(--color-border);
		border-radius: 4px;
		color: var(--color-text-muted);
		cursor: pointer;
	}
	.icon-toggle svg {
		width: 14px;
		height: 14px;
	}
	/* Rename, copy and delete: bare 16 px glyphs in the text colour, a fill on hover */
	.action {
		background: none;
		border-color: transparent;
		color: var(--color-text);
		opacity: 0.85;
	}
	.action :global(svg) {
		stroke-width: 2.2;
	}
	.action:hover {
		opacity: 1;
		color: var(--color-text);
		background: color-mix(in srgb, var(--color-text) 16%, transparent);
	}
	.icon-toggle:hover {
		color: var(--color-text);
	}
	.action:focus-visible,
	.icon-toggle:focus-visible,
	.row-main:focus-visible {
		outline: 2px solid var(--color-scene-selected);
		outline-offset: 1px;
	}
	.icon-toggle.pressed {
		background: color-mix(in srgb, var(--color-primary) 20%, var(--color-bg-secondary));
		border-color: var(--color-primary);
		color: var(--color-primary);
	}
	/* The details button opens a window: the text colour, never the toggles' pressed red */
	.icon-toggle.details {
		color: var(--color-text);
	}
	.icon-toggle.details:hover:not(:disabled) {
		background: var(--color-btn-fill-hover);
	}
	.icon-toggle.details:disabled,
	.action:disabled {
		opacity: 0.4;
		cursor: default;
		pointer-events: none;
	}
	.row-body {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-sm);
		padding: calc(var(--row-card-pad, 10px) - 3px) 14px 14px;
	}
	/* Only a very narrow panel gives up the card's 14 px sides */
	@container (max-width: 279px) {
		.row-head {
			padding: 3px 4px 3px 8px;
		}
		.editor-row.open > .row-head {
			padding-top: var(--row-card-pad);
		}
		.row-body {
			padding: calc(var(--row-card-pad, 10px) - 3px) 6px 10px;
		}
	}
</style>
