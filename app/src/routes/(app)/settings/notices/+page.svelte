<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { announce } from '#lib/utils/announce.js'

  const own = $derived(preferences.all)

  let blocked = $state(Notification.permission === 'denied')

  async function allow(wanted: boolean) {
    const answer = wanted ? await Notification.requestPermission() : ''
    blocked = answer === 'denied'
    if (wanted && answer !== 'granted') throw new Error(m.notices_blocked())
    preferences.set('notify', wanted)
  }
</script>

<Section>
  <SwitchField
    label={m.notices_browser()}
    hint={blocked ? m.notices_blocked() : m.notices_browser_hint()}
    value={own.notify}
    onSave={allow}
  />
  <SwitchField
    label={m.notices_preview()}
    value={own.notifyPreview}
    disabled={!own.notify}
    onSave={(value) => preferences.set('notifyPreview', value)}
  />
  <SwitchField
    label={m.notices_sound()}
    value={own.notifySound}
    onSave={(value) => preferences.set('notifySound', value)}
  />
  <Field label={m.notices_test()}>
    <Button
      disabled={!own.notify && !own.notifySound}
      onclick={() =>
        announce({
          tag: 'test',
          title: m.app_name(),
          text: m.look_sample(),
        })
      }
    >
      {m.notices_test()}
    </Button>
  </Field>
</Section>
