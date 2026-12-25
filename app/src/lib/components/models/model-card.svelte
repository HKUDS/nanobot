<script lang="ts">
  import Activity from '@lucide/svelte/icons/activity'
  import Brain from '@lucide/svelte/icons/brain'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import CircleCheck from '@lucide/svelte/icons/circle-check'
  import Ellipsis from '@lucide/svelte/icons/ellipsis'
  import GripVertical from '@lucide/svelte/icons/grip-vertical'
  import Image from '@lucide/svelte/icons/image'
  import RulerDimensionLine from '@lucide/svelte/icons/ruler-dimension-line'
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal'
  import Zap from '@lucide/svelte/icons/zap'
  import type { Attachment } from 'svelte/attachments'

  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ModelTrial } from '#lib/types/models.js'
  import type { ModelPreset } from '#lib/types/settings.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { windowShare } from '#lib/utils/model-scale.js'
  import { effortName } from '#lib/utils/model.js'
  import { linger, soft } from '#lib/utils/motion.js'
  import { tokens } from '#lib/utils/number.js'

  import EffortScale from './effort-scale.svelte'
  import ProviderMark from './provider-mark.svelte'
  import WindowScale from './window-scale.svelte'

  interface Props {
    preset: ModelPreset
    /**
     * It is the one that answers.
     */
    lead?: boolean
    open: boolean
    items: readonly MenuEntry[]
    /**
     * Whether it answered when it was last asked to.
     */
    trial?: ModelTrial | 'asking'
    attach?: Attachment<HTMLElement>
    onToggle: () => void
    onTest: () => void
    onEdit: () => void
  }

  let {
    preset,
    lead = false,
    open,
    items,
    trial,
    attach,
    onToggle,
    onTest,
    onEdit,
  }: Props = $props()

  const host = getHost()

  /**
   * What a file without named models comes down to cannot be changed here.
   */
  const fixed = $derived(preset.is_default)
  const source = $derived(preset.resolved_provider ?? preset.provider)
  const row = $derived(
    host().settings?.providers.find(({ name }) => name === source),
  )
  const name = $derived(fixed ? m.model_default() : preset.name)
  const efforts = $derived(
    (
      preset.model_options?.reasoning_effort.values ??
      preset.reasoning_effort_values ??
      []
    ).filter(Boolean),
  )
  const sees = $derived(preset.supports_images !== false)

  function change(values: Record<string, unknown>) {
    void attempt(() =>
      host().change('model_configuration.update', {
        name: preset.name,
        include_usage: false,
        ...values,
      }),
    )
  }

  const speeds = $derived([
    { value: 'false', label: m.model_speed_normal() },
    { value: 'true', label: m.model_speed_fast() },
    ...(row?.codex_ultrafast_models?.includes(preset.model)
      ? [{ value: 'ultrafast', label: m.model_speed_fastest() }]
      : []),
  ])
</script>

<!--
  A model at a glance, and everything about it that is changed often, right
  where it is shown.
-->
<div
  class="card"
  data-open={open || undefined}
  data-lead={lead || undefined}
>
  <div class="head" {@attach attach}>
    <button
      type="button"
      class="open"
      aria-expanded={open}
      disabled={fixed}
      onclick={onToggle}
    >
      <ProviderMark
        name={source}
        label={row?.label ?? source}
        size={open ? 40 : 32}
      />
      <span class="names">
        <span class="name">{name}</span>
        <span class="id">
          <span>{preset.model}</span>
          <span class="from">{row?.label ?? source}</span>
        </span>
      </span>
      {#if !open}
        <span class="glance" transition:soft={{ by: 0 }}>
          {#if sees}<Image size={14} aria-hidden="true" />{/if}
          {#if efforts.length > 0}
            <EffortScale
              small
              values={efforts}
              value={preset.reasoning_effort}
            />
          {/if}
          <span class="size">
            <span class="ui-fact">
              {tokens(preset.context_window_tokens)}
            </span>
            <span
              class="fill"
              style:width="{windowShare(preset.context_window_tokens) *
              100}%"
            ></span>
          </span>
        </span>
      {/if}
      {#if !fixed}
        <ChevronRight size={14} class="chevron" aria-hidden="true" />
      {/if}
    </button>
    {#if attach}
      <GripVertical size={14} class="grip" aria-hidden="true" />
    {/if}
  </div>

  <div class="ui-reveal" data-open={open || undefined} inert={!open}>
    <div>
      {#if open}
        <div class="inside" out:linger>
          <div class="gauges">
            {#if efforts.length > 0}
              <section>
                <h3>
                  <Brain size={14} aria-hidden="true" />{m.model_effort()}
                </h3>
                <EffortScale
                  values={efforts}
                  value={preset.reasoning_effort}
                  onChoose={(value) =>
                    change({ reasoning_effort: value ?? '' })
                  }
                />
              </section>
            {/if}
            <section>
              <h3>
                <RulerDimensionLine size={14} aria-hidden="true" />
                {m.model_window()}
              </h3>
              <WindowScale
                value={preset.context_window_tokens}
                onChoose={(value) =>
                  change({ context_window_tokens: value })
                }
              />
            </section>
          </div>
          <div class="switches">
            <label>
              <Image size={14} aria-hidden="true" />
              <span>{m.model_images()}</span>
              <Switch
                checked={sees}
                aria-label={m.model_images()}
                onCheckedChange={(value) =>
                  change({ supports_images: value })
                }
              />
            </label>
            {#if row?.codex_fast_mode_supported}
              <div class="speed">
                <Zap size={14} aria-hidden="true" />
                <span>{m.model_speed()}</span>
                <ToggleGroup
                  value={String(preset.codex_fast_mode ?? false)}
                  options={speeds}
                  aria-label={m.model_speed()}
                  onValueChange={(value) => {
                    if (!value) return
                    change({
                      codex_fast_mode:
                        value === 'ultrafast' ? value : value === 'true',
                    })
                  }}
                />
              </div>
            {/if}
          </div>
          <footer>
            <Button
              size="sm"
              disabled={trial === 'asking'}
              onclick={onTest}
            >
              <Activity size={14} aria-hidden="true" />
              {m.model_test()}
            </Button>
            <p role="status">
              {#if trial === 'asking'}
                <span class="asking">{m.model_testing({ name })}</span>
              {:else if trial}
                {const ok = $derived(trial.status === 'ok')}
                <span
                  class="ui-enter verdict"
                  data-ok={ok || undefined}
                  title={trial.message}
                >
                  {#if ok}
                    <CircleCheck size={14} aria-hidden="true" />
                    {m.model_answered({
                      seconds: trial.elapsed_seconds ?? 0,
                    })}
                  {:else}
                    <CircleAlert size={14} aria-hidden="true" />
                    {trial.message || m.model_silent()}
                  {/if}
                </span>
              {/if}
            </p>
            <Button size="sm" variant="ghost" onclick={onEdit}>
              <SlidersHorizontal size={14} aria-hidden="true" />
              {m.model_all()}
            </Button>
            <DropdownMenu {items} align="end">
              {#snippet trigger(props)}
                <Button
                  {...props}
                  size="sm"
                  variant="ghost"
                  icon
                  aria-label={m.ui_toggle_options()}
                >
                  <Ellipsis size={16} aria-hidden="true" />
                </Button>
              {/snippet}
            </DropdownMenu>
          </footer>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  @layer components {
    .card {
      border-radius: var(--radius-xl);
      corner-shape: var(--corner-shape);
      transition: background 160ms linear;

      &[data-open] {
        background: var(--well);
      }

      &:not([data-open]):hover {
        background: var(--hover);
      }
    }

    .head {
      position: relative;
      border-radius: inherit;

      &:global([data-over]) {
        box-shadow: 0 -2px var(--ink);
      }

      & > :global(.grip) {
        position: absolute;
        inset: 0 auto 0 -0.0625rem;
        margin-block: auto;
        color: var(--ink-3);
        opacity: 0;
        cursor: grab;
        transition: opacity var(--time-tint) linear;
      }

      &:hover > :global(.grip) {
        opacity: 1;
      }
    }

    .open {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      width: 100%;
      min-height: 3.5rem;
      padding: 0.5rem 0.75rem 0.5rem 1rem;
      text-align: start;
      cursor: default;

      .card[data-open] & {
        min-height: 4.5rem;
      }

      & > :global(.mark) {
        transition:
          width var(--time-settle) var(--glide),
          height var(--time-settle) var(--glide),
          font-size var(--time-settle) var(--glide);
      }

      & > :global(.chevron) {
        color: var(--ink-3);
        transition: rotate var(--time-move) var(--glide);
      }

      &[aria-expanded='true'] > :global(.chevron) {
        rotate: 90deg;
      }
    }

    .names {
      display: grid;
      flex: 1;
      min-width: 0;
    }

    .name,
    .id > span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .name {
      font-size: var(--text-md);
      font-weight: 600;
      line-height: var(--line-sm);
      transition: font-size var(--time-settle) var(--glide);

      .card[data-open] & {
        font-size: 1.25rem;
        line-height: var(--line-lg);
        letter-spacing: -0.018em;
      }
    }

    .id {
      display: flex;
      gap: 0.5rem;
      min-width: 0;
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);

      & > :first-child {
        font-family: var(--font-mono);
        font-size: var(--text-fact);
      }
    }

    .from {
      flex: none;
    }

    .glance {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      color: var(--ink-3);

      @media (width < 40rem) {
        display: none;
      }
    }

    .size {
      position: relative;
      width: 3.5rem;
      padding-block-end: 5px;
      text-align: end;

      &::after,
      & > .fill {
        position: absolute;
        bottom: 0;
        left: 0;
        height: 3px;
        border-radius: 1.5px;
        content: '';
      }

      &::after {
        width: 100%;
        background: var(--faint);
      }

      & > .fill {
        z-index: 1;
        background: var(--ink-2);
      }
    }

    .inside {
      display: grid;
      gap: 1.25rem;
      padding: 0.5rem 1rem 0.75rem;
    }

    .gauges {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
      gap: 1.25rem 2.5rem;
    }

    section {
      display: grid;
      gap: 0.625rem;
      align-content: start;
      min-width: 0;
    }

    h3 {
      display: flex;
      gap: 0.375rem;
      align-items: center;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .switches {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem 2rem;

      & > * {
        display: flex;
        gap: 0.5rem;
        align-items: center;
        font-size: var(--text-sm);
      }

      & :global(.lucide) {
        color: var(--ink-3);
      }
    }

    footer {
      display: flex;
      gap: 0.25rem;
      align-items: center;

      & > p {
        flex: 1;
        min-width: 0;
        padding-inline-start: 0.375rem;
        font-size: var(--text-sm);
        color: var(--ink-3);
      }
    }

    .verdict {
      display: flex;
      gap: 0.375rem;
      align-items: center;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--danger);

      &[data-ok] {
        color: var(--success);
      }
    }
  }
</style>
