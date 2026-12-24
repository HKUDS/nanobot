<script lang="ts">
  import { Slider } from 'bits-ui'

  interface Props {
    'value'?: number
    'min'?: number
    'max'?: number
    'step'?: number
    'disabled'?: boolean
    'aria-label'?: string
    'onValueChange'?: (value: number) => void
    'class'?: string
  }

  let {
    value = $bindable(0),
    min = 0,
    max = 100,
    step = 1,
    disabled = false,
    'aria-label': ariaLabel,
    onValueChange,
    'class': className = '',
  }: Props = $props()
</script>

<Slider.Root
  type="single"
  bind:value
  {min}
  {max}
  {step}
  {disabled}
  {onValueChange}
>
  {#snippet child({ props, thumbItems })}
    <span {...props} class="slider {className}">
      <span class="track">
        <Slider.Range>
          {#snippet child({ props: rangeProps })}
            <span {...rangeProps} class="range"></span>
          {/snippet}
        </Slider.Range>
      </span>
      {#each thumbItems as thumb (thumb.index)}
        <Slider.Thumb index={thumb.index} aria-label={ariaLabel}>
          {#snippet child({ props: thumbProps })}
            <span {...thumbProps} class="thumb"></span>
          {/snippet}
        </Slider.Thumb>
      {/each}
    </span>
  {/snippet}
</Slider.Root>

<style>
  @layer components {
    .slider {
      position: relative;
      display: flex;
      align-items: center;
      width: 100%;
      height: 1.25rem;
      touch-action: none;
      user-select: none;

      &[data-disabled] {
        opacity: 0.45;
        pointer-events: none;
      }
    }

    .track {
      position: relative;
      width: 100%;
      height: 0.25rem;
      overflow: hidden;
      border-radius: var(--radius-full);
      background: var(--border-default);
    }

    .range {
      position: absolute;
      height: 100%;
      background: var(--accent-solid);
    }

    .thumb {
      display: block;
      width: 0.9375rem;
      height: 0.9375rem;
      border-radius: var(--radius-full);
      border: 1px solid var(--border-strong);
      background: var(--surface-elevated);
      box-shadow: var(--shadow-sm);
      cursor: grab;
      transition: transform var(--duration-fast) var(--ease-out);

      &:hover {
        transform: scale(1.08);
      }

      &:active {
        cursor: grabbing;
      }
    }
  }
</style>
