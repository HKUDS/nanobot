<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'

  import ChoiceField from './choice-field.svelte'

  interface Props {
    value: string
    providers: readonly {
      name: string
      label: string
      configured: boolean
    }[]
    onSave: (value: string) => unknown
  }

  let { value, providers, onSave }: Props = $props()

  const chosen = $derived(providers.find(({ name }) => name === value))
  /**
   * Those that are ready come first.
   */
  const options = $derived(
    providers
      .toSorted((a, b) => Number(b.configured) - Number(a.configured))
      .map(({ name, label, configured }) => ({
        value: name,
        label: configured
          ? label
          : m.abilities_provider_missing({ name: label }),
      })),
  )
</script>

<ChoiceField label={m.abilities_provider()} {value} {options} {onSave} />
{#if chosen && !chosen.configured}
  <p class="missing">
    <a href="/settings/models?provider={encodeURIComponent(chosen.name)}">
      {m.abilities_setup({ name: chosen.label })}
    </a>
  </p>
{/if}

<style>
  .missing {
    font-size: var(--text-sm);
    text-align: end;

    & a {
      text-decoration: underline;
      text-underline-offset: 0.2em;
      color: var(--warning);
    }
  }
</style>
