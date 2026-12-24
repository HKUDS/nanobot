<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import { Command } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'

  export interface CommandOption {
    id: string
    label: string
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
        <span class="icon" aria-hidden="true">
          <Search size={14} />
        </span>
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
              <Command.Empty>
                {#snippet child({ props: emptyProps })}
                  <div {...emptyProps} class="empty">
                    {emptyText ?? m.ui_no_results()}
                  </div>
                {/snippet}
              </Command.Empty>

              {#each groups as group, index (group.id)}
                {#if index > 0}
                  <Command.Separator>
                    {#snippet child({ props: sepProps })}
                      <div {...sepProps} class="separator"></div>
                    {/snippet}
                  </Command.Separator>
                {/if}
                <Command.Group>
                  {#if group.heading}
                    <Command.GroupHeading>
                      {#snippet child({ props: headingProps })}
                        <div {...headingProps} class="heading">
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
                          <div {...itemProps} class="item">
                            <span>{item.label}</span>
                            {#if item.shortcut}
                              <kbd class="shortcut">{item.shortcut}</kbd>
                            {/if}
                          </div>
                        {/snippet}
                      </Command.Item>
                    {/each}
                  </Command.GroupItems>
                </Command.Group>
              {/each}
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
      display: flex;
      flex-direction: column;
      width: 100%;
      overflow: hidden;
      border-radius: var(--radius-lg);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
    }

    .search {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      padding-inline: var(--space-3);
      border-block-end: 1px solid var(--border-subtle);
    }

    .icon {
      display: inline-flex;
      flex-shrink: 0;
      color: var(--ink-muted);
    }

    .input {
      width: 100%;
      height: var(--control-lg);
      border: none;
      background: transparent;
      color: var(--ink-primary);
      font-size: var(--text-sm);
      outline: none;

      &::placeholder {
        color: var(--ink-muted);
      }
    }

    .list {
      max-height: 20rem;
      overflow-y: auto;
      padding: var(--space-1);
    }

    .empty {
      padding: var(--space-6) var(--space-3);
      color: var(--ink-muted);
      font-size: var(--text-sm);
      text-align: center;
    }

    .separator {
      height: 1px;
      margin: var(--space-1) 0;
      background: var(--border-subtle);
    }

    .heading {
      padding: var(--space-1) var(--space-2);
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-muted);
    }

    .item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
      padding: var(--space-2);
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      cursor: pointer;
      user-select: none;
      outline: none;

      &[data-selected] {
        background: var(--surface-hover);
      }

      &[data-disabled] {
        opacity: 0.45;
        pointer-events: none;
      }
    }

    .shortcut {
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      color: var(--ink-muted);
    }
  }
</style>
