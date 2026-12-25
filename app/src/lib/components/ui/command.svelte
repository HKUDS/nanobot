<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import { Command } from 'bits-ui'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { rank } from '#lib/utils/words.js'

  import Glider from './glider.svelte'

  export interface CommandOption {
    id: string
    label: string
    /**
     * More about it, quieter, on the same line.
     */
    detail?: string
    icon?: IconComponent
    keywords?: string[]
    shortcut?: string
    disabled?: boolean
    onSelect: () => void
  }

  export interface CommandGroupEntry {
    id: string
    heading?: string
    /**
     * The items already answer the search, so all of them are shown.
     */
    found?: boolean
    items: readonly CommandOption[]
  }

  interface Props {
    groups: readonly CommandGroupEntry[]
    placeholder?: string
    emptyText?: string
    value?: string
    search?: string
    /**
     * The words looked for, set apart in what was found by them.
     */
    mark?: string
    /**
     * More may still be found.
     */
    looking?: boolean
    class?: string
  }

  let {
    groups,
    placeholder,
    emptyText,
    value = $bindable(''),
    search = $bindable(''),
    mark = '',
    looking = false,
    class: className = '',
  }: Props = $props()

  /**
   * Every other piece is one of the words looked for.
   */
  function pieces(text: string): string[] {
    if (!mark) return [text]
    const words = mark.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
    return text.split(new RegExp(`(${words})`, 'giu'))
  }

  const FOUND_RANK = 9

  /**
   * What fits the search, the best first. What was found by it already
   * keeps the order it came in, and comes last.
   */
  function fit(group: CommandGroupEntry) {
    if (group.found) return { group, best: FOUND_RANK }
    const ranked = group.items
      .map((item) => ({
        item,
        rank: rank(search, item.label, item.keywords),
      }))
      .filter((entry) => entry.rank < Infinity)
      .toSorted((a, b) => a.rank - b.rank)
    return {
      group: { ...group, items: ranked.map(({ item }) => item) },
      best: ranked[0]?.rank ?? Infinity,
    }
  }

  const shown = $derived(
    groups
      .map(fit)
      .filter(({ group }) => group.items.length > 0)
      .toSorted((a, b) => a.best - b.best)
      .map(({ group }) => group),
  )
</script>

<Command.Root bind:value shouldFilter={false}>
  {#snippet child({ props })}
    <div {...props} class="command {className}">
      <div class="search">
        <Search size={16} aria-hidden="true" />
        <Command.Input
          bind:value={search}
          placeholder={placeholder ?? m.ui_command_placeholder()}
        >
          {#snippet child({ props: inputProps })}
            <input {...inputProps} bind:value={search} class="input" />
          {/snippet}
        </Command.Input>
        {#if looking}
          <NanobotMark
            activity="thinking"
            size={16}
            label={m.nav_searching()}
          />
        {/if}
      </div>

      <Command.List>
        {#snippet child({ props: listProps })}
          <div {...listProps} class="list">
            <Command.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="ui-list">
                  <Glider target="[data-command-item][data-selected]" />
                  {#if shown.length === 0 && !looking}
                    <div class="ui-empty" role="status">
                      {emptyText ?? m.ui_no_results()}
                    </div>
                  {/if}

                  {#each shown as group (group.id)}
                    <Command.Group value={group.id}>
                      {#if group.heading}
                        <Command.GroupHeading>
                          {#snippet child({ props: headingProps })}
                            <div {...headingProps} class="ui-heading">
                              {group.heading}
                            </div>
                          {/snippet}
                        </Command.GroupHeading>
                      {/if}
                      <Command.GroupItems>
                        {#each group.items as item (item.id)}
                          <Command.Item
                            value={item.id}
                            disabled={item.disabled}
                            onSelect={item.onSelect}
                          >
                            {#snippet child({ props: itemProps })}
                              <div {...itemProps} class="item ui-item">
                                {#if item.icon}
                                  <item.icon size={16} aria-hidden="true" />
                                {/if}
                                <span class="ui-item-label">
                                  {#if group.found}
                                    {#each
                                      pieces(
                                        item.label,
                                      ) as piece, index (index)
                                    }
                                      {#if index % 2 === 1}
                                        <mark>{piece}</mark>
                                      {:else}
                                        {piece}
                                      {/if}
                                    {/each}
                                  {:else}
                                    {item.label}
                                  {/if}
                                </span>
                                {#if item.detail}
                                  <span class="detail">{item.detail}</span>
                                {/if}
                                {#if item.shortcut}
                                  <kbd class="ui-kbd">{item.shortcut}</kbd>
                                {/if}
                              </div>
                            {/snippet}
                          </Command.Item>
                        {/each}
                      </Command.GroupItems>
                    </Command.Group>
                  {/each}
                </div>
              {/snippet}
            </Command.Viewport>
          </div>
        {/snippet}
      </Command.List>
    </div>
  {/snippet}
</Command.Root>

<style>
  @layer components {
    .command {
      width: 100%;
      overflow: hidden;
      border-radius: var(--radius-xl);
      background: var(--glass-float);
      backdrop-filter: var(--frost);
      box-shadow: var(--lift-2);

      /* A panel that already floats is the surface. */
      :global(.ui-float) & {
        border-radius: inherit;
        background: none;
        backdrop-filter: none;
        box-shadow: none;
      }
    }

    .search {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      padding-inline: 0.75rem;
      color: var(--ink-3);
    }

    .item > .ui-item-label {
      flex: 0 1 auto;
    }

    .detail {
      margin-inline: -0.25rem auto;
      color: var(--ink-3);
      white-space: nowrap;
    }

    .item > kbd {
      margin-inline-start: auto;
    }

    mark {
      border-radius: 2px;
      background: var(--highlight, var(--well-hover));
      color: var(--ink);
    }

    .input {
      flex: 1;
      min-width: 0;
      height: 2.75rem;
      border: none;
      background: none;
      color: var(--ink);
      font-size: var(--text-md);
      outline: none;

      &::placeholder {
        color: var(--ink-3);
        opacity: 1;
      }
    }

    .list {
      max-height: 21rem;
      overflow-y: auto;
      scroll-padding-block: var(--space-2);
      overscroll-behavior: contain;
    }

    .item {
      min-height: max(2rem, var(--row));
      gap: 0.625rem;
    }
  }
</style>
