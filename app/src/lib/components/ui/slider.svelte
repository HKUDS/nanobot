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
    /**
     * Once it is let go.
     */
    'onValueCommit'?: (value: number) => void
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
    onValueCommit,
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
  {onValueCommit}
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
      height: 20px;
      touch-action: none;
      user-select: none;

      &[data-disabled] {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    .track {
      position: relative;
      flex: 1;
      height: 4px;
      overflow: hidden;
      border-radius: 2px;
      background: var(--faint);
    }

    .range {
      position: absolute;
      height: 100%;
      background: var(--ink);
    }

    /* The logo's eye. */
    .thumb {
      position: relative;
      width: 10px;
      height: 18px;
      border-radius: var(--radius-full);
      corner-shape: round;
      background: var(--ink);

      &::after {
        content: '';
        position: absolute;
        inset: -6px -12px;
      }
    }
  }
</style>
