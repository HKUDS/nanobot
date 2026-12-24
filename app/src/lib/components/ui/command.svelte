<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import { Command } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import type { IconComponent } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  export interface CommandOption {
    id: string
    label: string
    icon?: IconComponent
    keywords?: string[]
    shortcut?: string
    disabled?: boolean
    onSelect: () => void
  }

  export interface CommandGroupEntry {
    id: string
    heading?: string
    items: readonly CommandOption[]
  }

  interface Props {
    groups: readonly CommandGroupEntry[]
    placeholder?: string
    emptyText?: string
    value?: string
    class?: string
  }

  let {
    groups,
    placeholder,
    emptyText,
    value = $bindable(''),
    class: className = '',
  }: Props = $props()
</script>

<Command.Root bind:value>
  {#snippet child({ props })}
    <div {...props} class="command {className}">
      <div class="search">
        <Search size={16} aria-hidden="true" />
        <Command.Input
          placeholder={placeholder ?? m.ui_command_placeholder()}
        >
          {#snippet child({ props: inputProps })}
            <input {...inputProps} class="input" />
          {/snippet}
        </Command.Input>
      </div>

      <Command.List>
        {#snippet child({ props: listProps })}
          <div {...listProps} class="list">
            <Command.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="ui-list">
                  <Glider target="[data-command-item][data-selected]" />
                  <Command.Empty>
                    {#snippet child({ props: emptyProps })}
                      <div {...emptyProps} class="ui-empty">
                        {emptyText ?? m.ui_no_results()}
                      </div>
                    {/snippet}
                  </Command.Empty>

                  {#each groups as group (group.id)}
                    <Command.Group>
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
                            value={item.label}
                            keywords={item.keywords}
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
    }

    .search {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      padding-inline: 0.75rem;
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
