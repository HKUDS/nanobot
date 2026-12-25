<script lang="ts">
  import { validateChannel } from '#lib/api/channels.js'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { ChannelDraft } from '#lib/state/channel-form.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ChannelText } from '#lib/types/channel-pack.js'
  import type {
    ChannelValidationPayload,
    NanobotChannelInstanceInfo,
    NanobotFeatureInfo,
  } from '#lib/types/channels.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { formOf } from '#lib/utils/channel-pack.js'
  import { fold } from '#lib/utils/motion.js'

  import ChannelField from './channel-field.svelte'

  interface Props {
    channel: NanobotFeatureInfo
    instance?: NanobotChannelInstanceInfo
    text: ChannelText
  }

  let { channel, instance, text }: Props = $props()

  const PARTS: Record<string, () => string> = {
    credentials: m.channel_part_credentials,
    connection: m.channel_part_connection,
    account: m.channel_part_account,
    access: m.channel_part_access,
    behavior: m.channel_part_behavior,
    security: m.channel_part_security,
    advanced: m.channel_part_advanced,
  }

  const host = getHost()
  const form = $derived(formOf(channel.name))
  const fields = $derived(channel.setup?.fields ?? [])
  const draft = $derived(
    new ChannelDraft(channel.name, fields, form, instance ?? channel),
  )
  const target = $derived({
    name: channel.name,
    ...(instance && { instance_id: instance.id }),
  })
  const on = $derived((instance ?? channel).enabled)

  function titleOf(part: string): string {
    const own = text.setup?.sections ?? {}
    const usual = PARTS[part] ?? (() => part)
    return own[part] ?? usual()
  }

  function fieldsOf(names: readonly string[]) {
    return names
      .flatMap((key) => fields.find(({ field }) => field === key) ?? [])
      .filter((field) => draft.isShown(field))
  }

  const rest = $derived.by(() => {
    const placed = new Set(Object.values(form.sections).flat())
    return fields
      .map(({ field }) => field)
      .filter((field) => !placed.has(field))
  })
  const parts = $derived.by(() => {
    const { advanced = [], ...others } = form.sections
    return Object.entries({ ...others, advanced: [...advanced, ...rest] })
      .map(([name, names]) => ({
        name,
        title: titleOf(name),
        fields: fieldsOf(names),
      }))
      .filter((part) => part.fields.length > 0)
  })

  let busy = $state<'saving' | 'checking'>()
  let report = $state.raw<ChannelValidationPayload>()
  const troubles = $derived(
    report?.checks.filter(({ status }) =>
      ['fail', 'warn'].includes(status),
    ) ?? [],
  )

  async function check() {
    busy = 'checking'
    await attempt(async () => {
      report = await validateChannel(host().gateway, {
        ...target,
        values: draft.values,
      })
    })
    busy = undefined
  }

  async function save() {
    busy = 'saving'
    const saved = await attempt(() =>
      host().channels.configure({
        ...target,
        values: draft.values,
        ...(!on && { enable: true }),
      }),
    )
    if (saved) draft.clear()
    busy = undefined
  }
</script>

{#snippet rows(list: (typeof parts)[number]['fields'])}
  {#each list as field (field.key)}
    <ChannelField {field} {draft} {text} />
  {/each}
{/snippet}

{#if form.presets}
  <p class="presets">
    {m.channel_preset()}
    {#each Object.entries(form.presets) as [name, values] (name)}
      <Button size="sm" onclick={() => draft.fill(values)}>
        {text.setup?.presets?.[name] ?? name}
      </Button>
    {/each}
  </p>
{/if}

{#each parts as { name, title, fields: list } (name)}
  {#if name === 'advanced'}
    <div class="more">
      <Collapsible label={title}>{@render rows(list)}</Collapsible>
    </div>
  {:else}
    <Section {title}>{@render rows(list)}</Section>
  {/if}
{/each}

{#if fields.length > 0}
  <footer>
    <Button
      variant="primary"
      disabled={
        busy !== undefined ||
        draft.missing.length > 0 ||
        (on && !draft.changed)
      }
      onclick={() => void save()}
    >
      {#if busy === 'saving'}
        {m.channel_installing()}
      {:else}
        {on ? m.channel_save() : m.channel_save_use()}
      {/if}
    </Button>
    <Button
      variant="ghost"
      disabled={busy !== undefined}
      onclick={() => void check()}
    >
      {busy === 'checking' ? m.channel_checking() : m.channel_check()}
    </Button>
    {#if report}
      <ul role="status" transition:fold>
        {#each troubles as { id, label, status, message } (id)}
          <li data-status={status}>{label}: {message}</li>
        {:else}
          <li>{m.channel_check_ok()}</li>
        {/each}
      </ul>
    {/if}
  </footer>
{/if}

<style>
  @layer components {
    .presets {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
      margin-block-end: 1.5rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .more {
      margin-block-start: 1.5rem;
    }

    footer {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
      padding-block: 1.5rem;
    }

    ul {
      flex: 1;
      list-style: none;
    }

    li {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--success);

      &[data-status='warn'] {
        color: var(--warning);
      }

      &[data-status='fail'] {
        color: var(--danger);
      }
    }
  }
</style>
