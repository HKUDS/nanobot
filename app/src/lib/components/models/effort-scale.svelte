<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { effortName } from '#lib/utils/model.js'

  interface Props {
    /**
     * From the least to the most.
     */
    values: readonly string[]
    /**
     * Nothing leaves it to the model.
     */
    value: string | null
    /**
     * Only to be read, at the size of a line.
     */
    small?: boolean
    onChoose?: (value: string | null) => void
  }

  let { values, value, small = false, onChoose }: Props = $props()

  const id = $props.id()
  const at = $derived(value === null ? -1 : values.indexOf(value))
  let pointed = $state<number>()
  const reach = $derived(pointed ?? at)
  const named = $derived(
    pointed === undefined ? value : (values[pointed] ?? null),
  )

  function heightOf(index: number): string {
    return `${28 + (72 * (index + 1)) / values.length}%`
  }
</script>

{#if small}
  <span class="stairs small" aria-hidden="true">
    {#each values as step, index (step)}
      <span
        class="step"
        data-on={index <= at || undefined}
        style:height={heightOf(index)}
      ></span>
    {/each}
  </span>
{:else}
  <!-- One stair more is one step harder to think. -->
  <fieldset class="scale" onpointerleave={() => (pointed = undefined)}>
    <legend class="ui-spoken">{m.model_effort()}</legend>
    <div class="stairs">
      {#each values as step, index (step)}
        <label
          class="hit"
          title={effortName(step)}
          onpointerenter={() => (pointed = index)}
        >
          <input
            type="radio"
            class="ui-spoken"
            name="{id}-effort"
            checked={step === value}
            onchange={() => onChoose?.(step)}
          />
          <span class="ui-spoken">{effortName(step)}</span>
          <span
            class="step"
            data-on={index <= reach || undefined}
            style:height={heightOf(index)}
          ></span>
        </label>
      {/each}
    </div>
    <p>
      <span>{effortName(named)}</span>
      {#if value !== null}
        <button type="button" onclick={() => onChoose?.(null)}>
          {m.effort_auto()}
        </button>
      {/if}
    </p>
  </fieldset>
{/if}

<style>
  @layer components {
    .scale {
      display: grid;
      gap: 0.5rem;
      min-width: 0;
      margin: 0;
      padding: 0;
      border: 0;
    }

    .stairs {
      display: flex;
      gap: 3px;
      align-items: end;
      height: 2.25rem;

      &.small {
        gap: 2px;
        height: 0.75rem;

        & > .step {
          width: 3px;
          border-radius: 1px;
        }
      }
    }

    .hit {
      display: flex;
      flex: 1;
      align-items: end;
      max-width: 2.5rem;
      height: 100%;
      cursor: default;
    }

    .step {
      width: 100%;
      border-radius: 3px;
      background: var(--faint);
      transition:
        background 120ms linear,
        height var(--time-settle) var(--glide);

      &[data-on] {
        background: var(--ink);
      }

      .hit:has(:focus-visible) > & {
        outline: 2px solid var(--focus);
        outline-offset: 2px;
      }
    }

    p {
      display: flex;
      gap: 0.75rem;
      align-items: baseline;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--ink);
    }

    button {
      font-size: var(--text-xs);
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
    }
  }
</style>
