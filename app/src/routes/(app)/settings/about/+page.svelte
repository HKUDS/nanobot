<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import {
    REPOSITORY,
    reportLink,
    UPDATING,
  } from '#lib/utils/project-links.js'

  const host = getHost()
  const updates = $derived(host().updates)
  const check = $derived(updates.shelf.current)
  const release = $derived(check?.releaseStatus)
  const settings = $derived(host().settings)
  const version = $derived(settings?.version?.current ?? '')
  const machine = $derived(settings?.environment)

  const STATES: Record<string, () => string> = {
    ahead: m.update_channel_ahead,
    waiting_stable: m.update_channel_waiting_stable,
    withdrawn: m.update_channel_withdrawn,
    unavailable: m.update_channel_unavailable,
    publishing: m.update_channel_publishing,
    unsupported: m.update_channel_unsupported,
  }

  const standing = $derived.by(() => {
    if (updates.available) {
      return m.about_available({ version: updates.available })
    }
    return (STATES[release?.state ?? ''] ?? m.about_current)()
  })

  const links = $derived([
    {
      label: m.about_docs(),
      text: 'nanobot.wiki',
      href: settings?.docs?.base_url ?? 'https://nanobot.wiki/',
    },
    { label: m.about_source(), text: 'HKUDS/nanobot', href: REPOSITORY },
    {
      label: m.about_install(),
      text: 'quick-start.md',
      href: UPDATING,
    },
    {
      label: m.about_report(),
      text: 'GitHub Issues',
      href: settings ? reportLink(settings) : REPOSITORY,
    },
  ])
  const commit = $derived(settings?.version?.commit)

  async function setPreview(on: boolean) {
    await updates.api.channel(
      on ? 'preview' : 'stable',
      release?.revision ?? 0,
    )
    await updates.shelf.load()
  }
</script>

<div class="head">
  <NanobotMark size={56} />
  <div>
    <h2>{m.app_name()}</h2>
    <p>{m.app_tagline()}</p>
  </div>
</div>

<Section>
  <Field label={m.about_version()} hint={standing}>
    <div class="version">
      <span class="ui-fact">{version}</span>
      {#if commit}
        <a
          class="ui-fact"
          href="{REPOSITORY}/commit/{commit}"
          target="_blank"
          rel="noreferrer"
        >
          {commit.slice(0, 7)}
        </a>
      {/if}
      {#if updates.available}
        <Button variant="primary" onclick={() => void updates.begin()}>
          {m.about_update()}
        </Button>
      {:else}
        <Button
          disabled={updates.shelf.loading}
          onclick={() => void updates.shelf.load()}
        >
          {updates.shelf.loading ? m.about_checking() : m.about_check()}
        </Button>
      {/if}
    </div>
  </Field>
  {#if updates.news}
    <div class="more">
      {#if check?.updateAvailable?.releaseUrl}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
        <a
          href={check.updateAvailable.releaseUrl}
          target="_blank"
          rel="noreferrer"
        >
          {m.update_channel_release_notes()}
        </a>
      {/if}
      <Button variant="ghost" size="sm" onclick={() => updates.hide()}>
        {m.about_hide()}
      </Button>
    </div>
  {/if}
  {#if check?.can_change_channel}
    <SwitchField
      label={m.update_channel_receive_preview()}
      hint={
        release?.channel === 'preview'
          ? m.update_channel_preview_warning()
          : m.update_channel_hint()
      }
      value={release?.channel === 'preview'}
      onSave={setPreview}
    />
  {/if}
</Section>

<Section>
  {#if machine}
    <Field label={m.about_runs_on()}>
      <span class="ui-fact">
        {machine.os}
        {machine.os_version} · {machine.architecture} · Python
        {machine.python_version}
      </span>
    </Field>
  {/if}
  {#each links as { label, text, href } (href)}
    <Field {label}>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a {href} target="_blank" rel="noreferrer">
        {text}
        <ExternalLink size={12} aria-hidden="true" />
      </a>
    </Field>
  {/each}
</Section>

<p class="brands">{m.about_brands()}</p>

<style>
  .head {
    display: flex;
    gap: 1.25rem;
    align-items: center;
    margin-block-end: 2.5rem;

    & h2 {
      font-size: 1.5rem;
      font-weight: 650;
      letter-spacing: -0.02em;
    }

    & p {
      color: var(--ink-3);
    }
  }

  .version,
  .more {
    display: flex;
    gap: 0.75rem;
    align-items: center;
  }

  .more {
    justify-content: end;
    font-size: var(--text-sm);
  }

  .brands {
    font-size: var(--text-xs);
    color: var(--ink-3);
  }

  a {
    display: inline-flex;
    gap: 0.25rem;
    align-items: center;
    font-size: var(--text-sm);
  }
</style>
