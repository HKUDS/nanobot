<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down'
  import { Combobox } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import type { OptionItem } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  interface Props {
    'value'?: string
    'options': readonly OptionItem[]
    'placeholder'?: string
    'emptyText'?: string
    'disabled'?: boolean
    'id'?: string
    'aria-label'?: string
    'onValueChange'?: (value: string) => void
    'class'?: string
  }

  let {
    value = $bindable(''),
    options,
    placeholder,
    emptyText,
    disabled = false,
    id,
    'aria-label': ariaLabel,
    onValueChange,
    'class': className = '',
  }: Props = $props()

  let field = $state<HTMLElement | null>(null)
  let open = $state(false)
  let query = $state('')

  const selectedLabel = $derived(
    options.find((item) => item.value === value)?.label ?? '',
  )
  // Shows the selection, and what is being typed while searching.
  let inputText = $derived(selectedLabel)

  const filtered = $derived.by(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return options
    return options.filter((item) =>
      item.label.toLowerCase().includes(needle),
    )
  })

  // The label is selected while closed, so typing starts a new search.
  function selectWhenClosed(
    event: Event & { currentTarget: HTMLInputElement },
  ) {
    if (!open) event.currentTarget.select()
  }

  function handleOpenChange(isOpen: boolean) {
    if (isOpen) return
    query = ''
    inputText = selectedLabel
  }
</script>

<Combobox.Root
  type="single"
  bind:value
  bind:open
  allowDeselect={false}
  inputValue={inputText}
  {disabled}
  {onValueChange}
  onOpenChangeComplete={handleOpenChange}
  items={[...options]}
>
  <div bind:this={field} class="field {className}">
    <Combobox.Input
      {id}
      placeholder={placeholder ?? m.ui_search_placeholder()}
      onfocus={selectWhenClosed}
      onkeydown={selectWhenClosed}
      onclick={(event) => {
        selectWhenClosed(event)
        open = true
      }}
      oninput={(event) => {
        // Pasted and dictated text arrives without a key press.
        open = true
        query = event.currentTarget.value
        inputText = query
      }}
    >
      {#snippet child({ props })}
        <input {...props} aria-label={ariaLabel} class="input" />
      {/snippet}
    </Combobox.Input>

    <Combobox.Trigger aria-label={m.ui_toggle_options()}>
      {#snippet child({ props })}
        <button {...props} class="trigger">
          <ChevronsUpDown size={14} aria-hidden="true" />
        </button>
      {/snippet}
    </Combobox.Trigger>
  </div>

  <Combobox.Portal>
    <Combobox.Content sideOffset={6} customAnchor={field}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="content ui-float">
            <Combobox.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="viewport ui-list">
                  <Glider target="[data-highlighted]" />
                  {#each filtered as option (option.value)}
                    <Combobox.Item
                      value={option.value}
                      label={option.label}
                      disabled={option.disabled}
                    >
                      {#snippet child({ props: itemProps, selected })}
                        <div {...itemProps} class="ui-item">
                          {#if option.icon}
                            <option.icon size={16} aria-hidden="true" />
                          {/if}
                          <span class="ui-item-label">{option.label}</span>
                          {#if selected}
                            <Check size={14} aria-hidden="true" />
                          {/if}
                        </div>
                      {/snippet}
                    </Combobox.Item>
                  {:else}
                    <div class="ui-empty">
                      {emptyText ?? m.ui_no_results()}
                    </div>
                  {/each}
                </div>
              {/snippet}
            </Combobox.Viewport>
          </div>
        </div>
      {/snippet}
    </Combobox.Content>
  </Combobox.Portal>
</Combobox.Root>

<style>
  @layer components {
    .field {
      display: flex;
      align-items: center;
      height: var(--control-md);
      border-radius: var(--radius-md);
      background: var(--well);
      box-shadow: var(--cut);
      transition:
        background-color var(--time-tint) linear,
        box-shadow var(--time-tint) linear;

      &:hover:not(:focus-within) {
        background: var(--well-hover);
      }

      &:focus-within {
        box-shadow: 0 0 0 2px var(--focus);
      }

      &:has(:disabled) {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    .input {
      flex: 1;
      min-width: 0;
      height: 100%;
      padding-inline: 0.625rem 0;
      border: none;
      background: none;
      font-size: var(--text-sm);
      text-overflow: ellipsis;
      outline: none;

      &::placeholder {
        color: var(--ink-3);
        opacity: 1;
      }

      @media (pointer: coarse) {
        font-size: 1rem;
      }
    }

    .trigger {
      display: grid;
      place-items: center;
      width: 2rem;
      height: 100%;
      color: var(--ink-3);
      cursor: default;
      outline: none;
    }

    .content {
      min-width: max(var(--bits-floating-anchor-width), 9rem);
      overflow: hidden;
    }

    .viewport {
      max-height: min(20rem, var(--bits-floating-available-height));
      overflow-y: auto;
    }
  }
</style>
