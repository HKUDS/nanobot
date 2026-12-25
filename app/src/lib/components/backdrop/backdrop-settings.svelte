<script lang="ts">
  import Image from '@lucide/svelte/icons/image'

  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Slider from '#lib/components/ui/slider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { IMAGE_BYTES, IMAGE_TYPES } from '#lib/state/backdrop.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { Effect, Ground, Look } from '#lib/types/backdrop.js'
  import { attempt } from '#lib/utils/attempt.js'

  import Swatches from './swatches.svelte'
  import UsedImages from './used-images.svelte'

  /**
   * Below this, what is written has to compete with the image.
   */
  const FAINT = 50

  const host = getHost()
  const own = $derived(preferences.all)
  const backdrop = $derived(host().backdrop)

  let picker = $state<HTMLInputElement>()
  let busy = $state(false)
  let problem = $state<string>()

  const GROUNDS: readonly { value: Ground; label: string }[] = [
    { value: 'plain', label: m.look_ground_plain() },
    { value: 'image', label: m.look_ground_image() },
    { value: 'grain', label: m.look_ground_grain() },
    { value: 'tabby', label: m.look_ground_tabby() },
    { value: 'drift', label: m.look_ground_drift() },
  ]
  const EFFECTS: readonly { value: Effect; label: string }[] = [
    { value: 'none', label: m.look_effect_none() },
    { value: 'dither', label: m.look_effect_dither() },
    { value: 'dots', label: m.look_effect_dots() },
  ]

  /**
   * Stronger than on the page, to be told apart at this size.
   */
  function sample(ground: Ground, effect: Effect): Look {
    const strength = ground === 'image' ? 1 : 0.55
    return { ground, effect, cell: 3, strength, blur: 0 }
  }

  const grounds = $derived(
    GROUNDS.map((option) => ({
      ...option,
      look: sample(option.value, 'none'),
    })),
  )
  const effects = $derived(
    EFFECTS.map((option) => ({
      ...option,
      look: sample(own.ground, option.value),
    })),
  )

  const isImage = $derived(own.ground === 'image')
  const isDrawn = $derived(!['plain', 'image'].includes(own.ground))

  $effect(() => {
    backdrop.want()
    void attempt(() => backdrop.readUsed(), m.look_used_failed())
  })

  /**
   * There is nothing to show, nor to choose from.
   */
  const isEmpty = $derived(
    backdrop.known && !backdrop.image && backdrop.used.length === 0,
  )

  function choose(ground: Ground) {
    preferences.set('ground', ground)
    if (ground === 'image' && isEmpty) picker?.click()
  }

  function fits({ type, size }: File): boolean {
    return IMAGE_TYPES.includes(type) && size <= IMAGE_BYTES
  }

  async function put(file: File) {
    busy = true
    await attempt(() => backdrop.put(file))
    busy = false
  }

  function take({ currentTarget }: { currentTarget: HTMLInputElement }) {
    const [file] = currentTarget.files ?? []
    currentTarget.value = ''
    if (!file) return
    const good = fits(file)
    problem = good ? undefined : m.look_image_bad()
    if (good) void put(file)
  }
</script>

{#snippet slider(
  label: string,
  value: number,
  range: readonly [number, number],
  unit: string,
  onChange: (value: number) => void,
)}
  <div class="slider">
    <Slider
      {value}
      min={range[0]}
      max={range[1]}
      aria-label={label}
      onValueChange={onChange}
    />
    <span class="ui-fact">{value}{unit}</span>
  </div>
{/snippet}

<Section title={m.look_ground()} icon={Image}>
  <Field label={m.look_ground_kind()} wide>
    <Swatches
      label={m.look_ground_kind()}
      value={own.ground}
      options={grounds}
      image={backdrop.image}
      onChoose={choose}
    />
  </Field>

  <div class="ui-reveal" data-open={isImage || undefined} inert={!isImage}>
    <div>
      <Field
        label={m.look_used()}
        hint={m.look_image_hint()}
        {problem}
        wide
      >
        <UsedImages {backdrop} {busy} onAdd={() => picker?.click()} />
      </Field>
      <Field
        label={m.look_veil()}
        hint={backdrop.style.veil < FAINT ? m.look_veil_low() : undefined}
      >
        {@render slider(
          m.look_veil(),
          backdrop.style.veil,
          [0, 100],
          '%',
          (veil) => backdrop.restyle({ veil }),
        )}
      </Field>
      <Field label={m.look_blur()}>
        {@render slider(
          m.look_blur(),
          backdrop.style.blur,
          [0, 20],
          ' px',
          (blur) => backdrop.restyle({ blur }),
        )}
      </Field>
    </div>
  </div>

  <div class="ui-reveal" data-open={isDrawn || undefined} inert={!isDrawn}>
    <div>
      <Field label={m.look_strength()}>
        {@render slider(
          m.look_strength(),
          own.strength,
          [4, 60],
          '%',
          (value) => preferences.set('strength', value),
        )}
      </Field>
    </div>
  </div>

  <div
    class="ui-reveal"
    data-open={own.ground !== 'plain' || undefined}
    inert={own.ground === 'plain'}
  >
    <div>
      <SwitchField
        label={m.look_moves()}
        value={own.groundMoves}
        onSave={(value) => preferences.set('groundMoves', value)}
      />
      <Field label={m.look_effect()} wide>
        <Swatches
          label={m.look_effect()}
          value={own.effect}
          options={effects}
          image={backdrop.image}
          onChoose={(value) => preferences.set('effect', value)}
        />
      </Field>
      <div
        class="ui-reveal"
        data-open={own.effect !== 'none' || undefined}
        inert={own.effect === 'none'}
      >
        <div>
          <Field label={m.look_cell()}>
            {@render slider(
              m.look_cell(),
              own.cell,
              [2, 16],
              ' px',
              (value) => preferences.set('cell', value),
            )}
          </Field>
        </div>
      </div>
    </div>
  </div>
  <input
    bind:this={picker}
    type="file"
    accept={IMAGE_TYPES.join(',')}
    hidden
    onchange={take}
  />
</Section>

<style>
  .slider {
    display: grid;
    grid-template-columns: 12rem 2.5rem;
    gap: 0.75rem;
    align-items: center;
  }

  /* The ring round a swatch and a thumb reach past what clips them. */
  .ui-reveal > div {
    padding-inline: 4px;
    margin-inline: -4px;
  }
</style>
