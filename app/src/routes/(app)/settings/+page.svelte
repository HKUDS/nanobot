<script lang="ts">
  import BackdropSettings from '#lib/components/backdrop/backdrop-settings.svelte'
  import ChoiceField from '#lib/components/settings/choice-field.svelte'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Slider from '#lib/components/ui/slider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import {
    getLocale,
    isLocale,
    locales,
    setLocale,
  } from '#lib/paraglide/runtime.js'
  import {
    type EditsView,
    type Pace,
    preferences,
    type StepsView,
  } from '#lib/state/preferences.svelte.js'
  import type { ThemePreference } from '#lib/utils/theme.js'

  const own = $derived(preferences.all)

  /**
   * Each by its own name, so it can be found by whoever needs it.
   */
  function nameOf(locale: string): string {
    return (
      new Intl.DisplayNames(locale, { type: 'language' }).of(locale) ??
      locale
    )
  }
</script>

<Section>
  <ChoiceField
    label={m.look_theme()}
    look="row"
    value={own.theme}
    options={[
      { value: 'system', label: m.look_theme_system() },
      { value: 'light', label: m.look_theme_light() },
      { value: 'dark', label: m.look_theme_dark() },
    ]}
    onSave={(value) => preferences.set('theme', value as ThemePreference)}
  />
  <ChoiceField
    label={m.look_language()}
    value={getLocale()}
    options={locales.map((locale) => ({
      value: locale,
      label: nameOf(locale),
    }))}
    onSave={(value) => {
      if (isLocale(value)) void setLocale(value)
    }}
  />
</Section>

<BackdropSettings />

<Section title={m.look_reading()}>
  <Field label={m.look_size()} hint={m.look_size_hint()}>
    <div class="size">
      <Slider
        value={own.readingSize}
        min={13}
        max={20}
        aria-label={m.look_size()}
        onValueChange={(value) => preferences.set('readingSize', value)}
      />
      <span class="ui-fact">{own.readingSize} px</span>
    </div>
  </Field>
  <p class="sample">{m.look_sample()}</p>
  <ChoiceField
    label={m.look_pace()}
    look="row"
    value={own.pace}
    options={[
      { value: 'letter', label: m.look_pace_letter() },
      { value: 'word', label: m.look_pace_word() },
      { value: 'phrase', label: m.look_pace_phrase() },
    ]}
    onSave={(value) => preferences.set('pace', value as Pace)}
  />
  <ChoiceField
    label={m.look_steps()}
    look="row"
    value={own.steps}
    options={[
      { value: 'auto', label: m.look_steps_auto() },
      { value: 'expanded', label: m.look_steps_expanded() },
    ]}
    onSave={(value) => preferences.set('steps', value as StepsView)}
  />
  <ChoiceField
    label={m.look_edits()}
    look="row"
    value={own.edits}
    options={[
      { value: 'summary', label: m.look_edits_summary() },
      { value: 'diff', label: m.look_edits_diff() },
    ]}
    onSave={(value) => preferences.set('edits', value as EditsView)}
  />
  <SwitchField
    label={m.look_wrap()}
    value={own.codeWrap}
    onSave={(value) => preferences.set('codeWrap', value)}
  />
</Section>

<style>
  .size {
    display: grid;
    grid-template-columns: 12rem 2.5rem;
    gap: 0.75rem;
    align-items: center;
  }

  .sample {
    padding-block: 0.25rem 0.75rem;
    font-size: var(--reading-size);
    line-height: var(--reading-leading);
    color: var(--ink-2);
  }
</style>
