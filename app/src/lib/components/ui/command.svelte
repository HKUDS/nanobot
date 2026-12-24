<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import { Command } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import type { IconComponent } from '#lib/types/ui.js'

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
     * Beside the search field, such as what is being looked through.
     */
    aside?: Snippet
    class?: string
  }

  let {
    groups,
    placeholder,
    emptyText,
    value = $bindable(''),
    search = $bindable(''),
    aside,
    class: className = '',
  }: Props = $props()

  const answered = $derived(
    groups.some(({ found, items }) => found && items.length > 0),
  )
</script>

<Command.Root bind:value>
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
        {@render aside?.()}
      </div>

      <Command.List>
        {#snippet child({ props: listProps })}
          <div {...listProps} class="list">
            <Command.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="ui-list">
                  <Glider target="[data-command-item][data-selected]" />
                  {#if !answered}
                    <Command.Empty>
                      {#snippet child({ props: emptyProps })}
                        <div {...emptyProps} class="ui-empty">
                          {emptyText ?? m.ui_no_results()}
                        </div>
                      {/snippet}
                    </Command.Empty>
                  {/if}

                  {#each groups as group (group.id)}
                    <Command.Group
                      value={group.id}
                      forceMount={group.found}
                    >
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
                            keywords={[
                              item.label,
                              ...(item.keywords ?? []),
                            ]}
                            forceMount={group.found}
                            disabled={item.disabled}
                            onSelect={item.onSelect}
                          >
                            {#snippet child({ props: itemProps })}
                              <div {...itemProps} class="item ui-item">
                                {#if item.icon}
                                  <item.icon size={16} aria-hidden="true" />
                                {/if}
                                <span class="ui-item-label">
                                  {item.label}
                                  {#if item.detail}
                                    <span class="detail">
                                      {item.detail}
                                    </span>
                                  {/if}
                                </span>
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
      background: var(--float);
      box-shadow: var(--lift-2);

      /* A panel that already floats is the surface. */
      :global(.ui-float) & {
        border-radius: inherit;
        background: none;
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

    .detail {
      margin-inline-start: 0.375rem;
      color: var(--ink-3);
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
