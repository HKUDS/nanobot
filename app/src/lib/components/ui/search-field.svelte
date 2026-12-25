<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import X from '@lucide/svelte/icons/x'

  import { m } from '#lib/paraglide/messages.js'
  import { soft } from '#lib/utils/motion.js'

  interface Props {
    value?: string
    /**
     * Says what is looked through, also to who cannot see it.
     */
    label: string
  }

  let { value = $bindable(''), label }: Props = $props()

  let field = $state<HTMLInputElement>()

  function writesIn(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      target.closest(
        'input, textarea, [contenteditable], [role="dialog"]',
      ) !== null
    )
  }

  function isSlash(event: KeyboardEvent): boolean {
    const held = event.metaKey || event.ctrlKey || event.altKey
    return event.key === '/' && !held && !event.defaultPrevented
  }

  /**
   * One key leads here from anywhere on the page.
   */
  function handleSlash(event: KeyboardEvent) {
    if (!isSlash(event) || writesIn(event.target)) return
    event.preventDefault()
    field?.focus()
    field?.select()
  }

  function clear() {
    value = ''
    field?.focus()
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !value) return
    event.preventDefault()
    clear()
  }
</script>

<svelte:window onkeydown={handleSlash} />

<label class="search">
  <Search size={15} aria-hidden="true" />
  <input
    bind:this={field}
    bind:value
    type="text"
    role="searchbox"
    autocomplete="off"
    spellcheck="false"
    placeholder={label}
    aria-label={label}
    onkeydown={handleKeydown}
  />
  <span class="end">
    {#if value}
      <button
        type="button"
        transition:soft
        aria-label={m.ui_clear()}
        onclick={clear}
      >
        <X size={14} aria-hidden="true" />
      </button>
    {:else}
      <kbd class="ui-kbd" transition:soft>/</kbd>
    {/if}
  </span>
</label>

<style>
  @layer components {
    .search {
      display: flex;
      flex: 1;
      gap: 0.5rem;
      align-items: center;
      height: var(--control-md);
      min-width: 0;
      padding-inline: 0.625rem 0.375rem;
      border-radius: var(--radius-md);
      color: var(--ink-3);
      background: var(--well);
      transition: background-color var(--time-tint) linear;

      &:is(:hover, :focus-within) {
        background: var(--well-hover);
      }

      & input {
        flex: 1;
        min-width: 0;
        padding: 0;
        border: 0;
        font-size: var(--text-sm);
        color: var(--ink);
        outline: none;
        background: none;

        &::placeholder {
          color: var(--ink-3);
          opacity: 1;
        }

        @media (pointer: coarse) {
          font-size: 1rem;
        }
      }
    }

    /* One stands where the other was. */
    .end {
      display: grid;
      place-items: center;
      width: 1.25rem;
      height: 1.25rem;

      & > * {
        grid-area: 1 / 1;
        margin: 0;
      }

      & > button {
        display: grid;
        place-items: center;
        width: 100%;
        height: 100%;
        border-radius: var(--radius-xs);

        &:hover {
          color: var(--ink);
        }
      }
    }

    @media (pointer: coarse) {
      .end > kbd {
        display: none;
      }
    }
  }
</style>
