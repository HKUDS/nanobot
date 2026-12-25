<script lang="ts">
  import { resolve } from '$app/paths'

  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { type NoticeProblem, notices } from '#lib/state/notices.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'

  const own = $derived(preferences.all)

  const PROBLEMS: Record<NoticeProblem, () => string> = {
    insecure: m.notices_insecure,
    unsupported: m.notices_unsupported,
    denied: m.notices_blocked,
  }

  function attemptOne() {
    void attempt(async () => {
      await notices.announce({
        tag: 'test',
        title: m.app_name(),
        kind: 'done',
        text: m.look_sample(),
        path: resolve('/(app)/settings/notices'),
      })
      if (!notices.on) return
      toastStore.push({
        title: m.notices_sent(),
        description: m.notices_sent_hint(),
      })
    })
  }
</script>

<Section>
  <SwitchField
    label={m.notices_browser()}
    hint={
      notices.problem
        ? PROBLEMS[notices.problem]()
        : m.notices_browser_hint()
    }
    value={notices.on}
    disabled={notices.problem !== undefined}
    onSave={(value) => notices.turn(value)}
  />
  <SwitchField
    label={m.notices_preview()}
    hint={m.notices_preview_hint()}
    value={own.notifyPreview}
    disabled={!notices.on}
    onSave={(value) => preferences.set('notifyPreview', value)}
  />
  <SwitchField
    label={m.notices_sound()}
    value={own.notifySound}
    onSave={(value) => preferences.set('notifySound', value)}
  />
  <Field label={m.notices_test()}>
    <Button disabled={!notices.on && !own.notifySound} onclick={attemptOne}>
      {m.notices_test()}
    </Button>
  </Field>
</Section>
