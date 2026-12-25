<script lang="ts">
  import {
    parseDateTime,
    parseTime,
    type Time,
  } from '@internationalized/date'
  import { DateField, TimeField } from 'bits-ui'

  import { getLocale } from '#lib/paraglide/runtime.js'

  interface Props {
    /**
     * `YYYY-MM-DDTHH:mm`, or only `HH:mm`.
     */
    'value': string
    /**
     * A time of day, whatever the date.
     */
    'daily'?: boolean
    'aria-label': string
  }

  let {
    value = $bindable(),
    daily = false,
    'aria-label': label,
  }: Props = $props()

  /**
   * What is half written is not a moment yet.
   */
  function read<T>(parse: (text: string) => T): T | undefined {
    try {
      return parse(value)
    } catch {
      return undefined
    }
  }

  function write(
    next: { toString: () => string } | undefined,
    length: number,
  ) {
    if (next) value = next.toString().slice(0, length)
  }
</script>

{#snippet part(props: Record<string, unknown>, text: string)}
  <span {...props} class="part">{text}</span>
{/snippet}

<!-- Written part by part, in the order of the language. -->
{#if daily}
  <TimeField.Root
    bind:value={
      () => read<Time>(parseTime), (next) => write(next, 'HH:mm'.length)
    }
    hourCycle={24}
    locale={getLocale()}
  >
    <TimeField.Input>
      {#snippet child({ props, segments })}
        <div {...props} class="moment" aria-label={label}>
          {#each segments as { part: name, value: text }, index (index)}
            <TimeField.Segment part={name}>
              {#snippet child({ props: own })}
                {@render part(own, text)}
              {/snippet}
            </TimeField.Segment>
          {/each}
        </div>
      {/snippet}
    </TimeField.Input>
  </TimeField.Root>
{:else}
  <DateField.Root
    bind:value={
      () => read(parseDateTime),
      (next) => write(next, 'YYYY-MM-DDTHH:mm'.length)
    }
    granularity="minute"
    hourCycle={24}
    locale={getLocale()}
  >
    <DateField.Input>
      {#snippet child({ props, segments })}
        <div {...props} class="moment" aria-label={label}>
          {#each segments as { part: name, value: text }, index (index)}
            <DateField.Segment part={name}>
              {#snippet child({ props: own })}
                {@render part(own, text)}
              {/snippet}
            </DateField.Segment>
          {/each}
        </div>
      {/snippet}
    </DateField.Input>
  </DateField.Root>
{/if}

<style>
  @layer components {
    .moment {
      display: flex;
      align-items: center;
      width: fit-content;
      min-height: var(--control-md);
      padding-inline: 0.5rem;
      border-radius: var(--radius-md);
      background: var(--well);
      box-shadow: var(--cut);
      font-size: var(--text-sm);
      font-variant-numeric: tabular-nums;
      transition: background-color var(--time-tint) linear;

      &:hover {
        background: var(--well-hover);
      }
    }

    .part {
      padding: 0.0625rem 0.125rem;
      border-radius: var(--radius-xs);
      white-space: pre;
      cursor: default;
      outline: none;

      &[data-segment='literal'] {
        padding-inline: 0;
        color: var(--ink-3);
      }

      &:focus {
        background: var(--ink);
        color: var(--ink-inverse);
      }
    }
  }
</style>
