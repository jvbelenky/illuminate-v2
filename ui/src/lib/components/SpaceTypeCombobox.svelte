<script lang="ts">
	import type { Ashrae241SpaceType } from '$lib/api/contract';

	interface Props {
		value: string | null;
		spaceTypes: Ashrae241SpaceType[];
		onselect: (name: string) => void;
		id?: string;
	}

	let { value, spaceTypes, onselect, id }: Props = $props();

	let open = $state(false);
	let query = $state('');
	let active = $state(-1);
	let inputEl = $state<HTMLInputElement | undefined>(undefined);
	let listEl = $state<HTMLDivElement | undefined>(undefined);

	const listId = $derived(`${id ?? 'space-type'}-listbox`);

	const filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return q
			? spaceTypes.filter(s => s.name.toLowerCase().includes(q) || s.category.toLowerCase().includes(q))
			: spaceTypes;
	});

	const groups = $derived.by(() => {
		const byGroup = new Map<string, Ashrae241SpaceType[]>();
		for (const item of filtered) {
			if (!byGroup.has(item.group)) byGroup.set(item.group, []);
			byGroup.get(item.group)!.push(item);
		}
		// Carry the flat display index so keyboard navigation matches what is shown
		let next = 0;
		return [...byGroup.entries()].map(([group, items]) => ({
			group,
			rows: items.map(item => ({ item, i: next++ })),
		}));
	});

	const flat = $derived(groups.flatMap(g => g.rows.map(r => r.item)));

	const optionId = (i: number) => `${listId}-opt-${i}`;

	function openList(q = '') {
		query = q;
		open = true;
		const idx = q.trim() ? 0 : flat.findIndex(s => s.name === value);
		active = flat.length ? idx : -1;
		scrollActive();
	}

	function close() {
		open = false;
		query = '';
		if (inputEl) inputEl.value = value ?? '';
	}

	function pick(item: Ashrae241SpaceType) {
		close();
		onselect(item.name);
	}

	function scrollActive() {
		queueMicrotask(() => {
			listEl?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
		});
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			if (!open) return openList();
			active = Math.max(0, Math.min(flat.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
			scrollActive();
		} else if (e.key === 'Enter' && open) {
			e.preventDefault();
			if (active >= 0 && flat[active]) pick(flat[active]);
		} else if (e.key === 'Escape' && open) {
			e.preventDefault();
			close();
		}
	}

	function onchevron(e: MouseEvent) {
		e.preventDefault();
		if (open) close();
		else {
			inputEl?.focus();
			openList();
		}
	}

	function onoutside(e: MouseEvent) {
		if (open && inputEl && !inputEl.parentElement?.contains(e.target as Node)) close();
	}

	// Keep the field in sync with the committed value while the list is closed
	$effect(() => {
		if (!open && inputEl) inputEl.value = value ?? '';
	});
</script>

<svelte:window onmousedown={onoutside} />

<div class="combobox">
	<input
		bind:this={inputEl}
		{id}
		class="cb-input"
		type="text"
		role="combobox"
		aria-expanded={open}
		aria-controls={listId}
		aria-autocomplete="list"
		aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
		autocomplete="off"
		placeholder="Search or choose…"
		value={value ?? ''}
		onfocus={() => inputEl?.select()}
		onclick={() => { if (!open) openList(); }}
		oninput={(e) => openList(e.currentTarget.value)}
		onblur={() => setTimeout(() => { if (open) close(); }, 0)}
		{onkeydown}
	/>
	<button type="button" class="cb-btn" tabindex="-1" aria-label="Show list" onmousedown={onchevron}>
		{open ? '▴' : '▾'}
	</button>
	{#if open}
		<div class="list" id={listId} role="listbox" bind:this={listEl}>
			{#each groups as { group, rows } (group)}
				<div class="group-header" role="presentation">{group}</div>
				{#each rows as { item, i } (item.name)}
					<div
						id={optionId(i)}
						class="option"
						class:on={i === active}
						role="option"
						aria-selected={item.name === value}
						data-active={i === active}
						tabindex="-1"
						onmousedown={(e) => { e.preventDefault(); pick(item); }}
					>
						<span class="name" class:current={item.name === value}>{item.name}</span>
						<span class="category">{item.category}</span>
					</div>
				{/each}
			{:else}
				<div class="empty">No match</div>
			{/each}
		</div>
	{/if}
</div>

<style>
	.combobox {
		position: relative;
		min-width: 0;
		flex: 1;
	}

	.cb-input {
		width: 100%;
		box-sizing: border-box;
		padding: 5px 28px 5px 8px;
		background: var(--color-bg-input);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font-size: var(--font-size-base);
		min-width: 0;
	}

	.cb-input:focus {
		outline: none;
		border-color: var(--color-highlight);
	}

	.cb-btn {
		position: absolute;
		right: 1px;
		top: 1px;
		bottom: 1px;
		width: 26px;
		border: 0;
		background: none;
		color: var(--color-text-muted);
		cursor: pointer;
		border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
	}

	.cb-btn:focus-visible {
		outline: 2px solid var(--color-highlight);
		outline-offset: 1px;
	}

	.list {
		position: absolute;
		z-index: 20;
		left: 0;
		right: 0;
		top: calc(100% + 3px);
		max-height: 300px;
		overflow-y: auto;
		background: var(--color-bg-input);
		border: 1px solid var(--color-highlight);
		border-radius: var(--radius-sm);
		font-size: var(--font-size-base);
		padding-bottom: var(--spacing-xs);
	}

	.group-header {
		position: sticky;
		top: 0;
		padding: var(--spacing-sm) var(--spacing-sm) 2px;
		background: var(--color-bg-input);
		color: var(--color-text-muted);
		font-size: var(--font-size-xs);
		letter-spacing: 0.06em;
		text-transform: uppercase;
	}

	.option {
		display: flex;
		justify-content: space-between;
		gap: 10px;
		padding: var(--spacing-xs) var(--spacing-sm);
		cursor: pointer;
	}

	.option.on {
		background: var(--color-bg-tertiary);
	}

	.name.current {
		font-weight: 700;
	}

	.category {
		color: var(--color-text-muted);
		font-size: var(--font-size-sm);
		white-space: nowrap;
	}

	.empty {
		padding: var(--spacing-sm);
		color: var(--color-text-muted);
	}
</style>
