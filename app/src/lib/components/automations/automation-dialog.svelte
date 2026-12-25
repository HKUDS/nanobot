<script lang="ts">
  import { fetchAutomationChats } from '#lib/api/automations.js'
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Combobox from '#lib/components/ui/combobox.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type {
    AutomationChatsPayload,
    SessionAutomationJob,
  } from '#lib/types/automations.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { type Plan, planOf, scheduleOf } from '#lib/utils/schedule.js'

  import ScheduleFields from './schedule-fields.svelte'

  interface Props {
    job: SessionAutomationJob
    onClose: () => void
  }

  let { job, onClose }: Props = $props()

  const host = getHost()
  const called = $derived(job.schedule.kind === 'local')

  function fieldsOf({ name, payload, schedule }: SessionAutomationJob) {
    return { name, message: payload.message, plan: planOf(schedule) }
  }

  // It is made anew for each one that is edited.
  // svelte-ignore state_referenced_locally
  let form = $state<{ name: string; message: string; plan: Plan }>(
    fieldsOf(job),
  )
  let chats = $state.raw<AutomationChatsPayload>()
  let target = $state('')
  let busy = $state(false)

  $effect(() => {
    if (called) return
    fetchAutomationChats(host().gateway.http, job.id)
      .then((payload) => {
        chats = payload
        target = payload.current?.id ?? ''
      })
      // It just cannot move.
      .catch(() => undefined)
  })

  const ready = $derived(
    form.name.trim() !== '' && (called || form.message.trim() !== ''),
  )

  const moved = $derived(target !== '' && target !== chats?.current?.id)

  async function send() {
    const { automations } = host()
    await automations.update(job.id, {
      name: form.name,
      ...(!called && {
        message: form.message,
        schedule: scheduleOf(form.plan),
      }),
    })
    if (chats && moved) {
      await automations.move(job.id, {
        target_id: target,
        revision: chats.revision,
        message: form.message,
      })
    }
  }

  async function save() {
    busy = true
    const saved = await attempt(send)
    busy = false
    if (saved) onClose()
  }
</script>

<Dialog
  open
  title={job.name}
  size="lg"
  onOpenChange={(open) => {
    if (!open) onClose()
  }}
>
  <PlainField label={m.model_name()} bind:value={form.name} />
  {#if !called}
    <Field label={m.auto_task()} wide>
      <Textarea
        bind:value={form.message}
        rows={3}
        aria-label={m.auto_task()}
      />
    </Field>
    <ScheduleFields bind:plan={form.plan} />
    {#if chats}
      <Field label={m.auto_topic()}>
        <Combobox
          options={chats.chats.map(({ id, title, unavailable }) => ({
            value: id,
            label: title || m.topic_untitled(),
            disabled: unavailable,
          }))}
          bind:value={target}
          aria-label={m.auto_topic()}
        />
      </Field>
    {/if}
  {/if}

  {#snippet footer()}
    <Button variant="ghost" onclick={onClose}>{m.ui_cancel()}</Button>
    <Button
      variant="primary"
      disabled={busy || !ready}
      onclick={() => void save()}
    >
      {m.tools_save()}
    </Button>
  {/snippet}
</Dialog>
