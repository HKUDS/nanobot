<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import type { HTMLInputAttributes } from 'svelte/elements'

  interface Props {
    value?: string
    /**
     * Says what is looked through, also to who cannot see it.
     */
    label: string
    onkeydown?: HTMLInputAttributes['onkeydown']
  }

  let { value = $bindable(''), label, onkeydown }: Props = $props()
</script>

<label class="search">
  <Search size={15} aria-hidden="true" />
  <input
    bind:value
    type="search"
    placeholder={label}
    aria-label={label}
    {onkeydown}
  />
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
      padding-inline: 0.625rem;
      border-radius: var(--radius-md);
      color: var(--ink-3);
      background: var(--well);

      &:focus-within {
        outline: 2px solid var(--focus);
        outline-offset: -1px;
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
        appearance: none;

        &::placeholder {
          color: var(--ink-3);
        }
      }
    }
  }
</style>
