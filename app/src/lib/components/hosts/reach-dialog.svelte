<script lang="ts">
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { hostProblem } from '#lib/utils/host-problem.js'

  interface Props {
    hosts: Hosts
  }

  let { hosts }: Props = $props()

  const { going, stage } = $derived(hosts)
  const correctable = $derived(
    (stage.type === 'choose' || stage.type === 'problem') &&
      hosts.saved.some(({ id, paired }) => id === going?.id && !paired),
  )

  const TITLES: Record<typeof stage.type, (name: string) => string> = {
    busy: (name) => m.host_connecting({ name }),
    verify: () => m.host_verify(),
    choose: () => m.host_choose(),
    ready: (name) => m.host_ready({ name }),
    problem: (name) => name,
  }
</script>

<!-- Reaching another computer, and what has to be settled on the way. -->
<Dialog
  open={going !== undefined}
  title={TITLES[stage.type](going?.name ?? '')}
  onOpenChange={(open) => {
    if (!open) hosts.stop()
  }}
>
  {#if stage.type === 'busy'}
    <p class="quiet" role="status">{m.host_looking()}</p>
  {:else if stage.type === 'verify'}
    <p>{m.host_verify_text().split('\n\n').at(-1)}</p>
    <p class="fingerprint">{stage.key.fingerprint}</p>
  {:else if stage.type === 'choose'}
    {#each
      stage.found.candidates as place (place.config_path +
      place.runtime_user)
    }
      <button
        type="button"
        class="place"
        onclick={() => void attempt(() => hosts.choose(place))}
      >
        <span>{place.config_path}</span>
        <span class="quiet">{place.runtime_user}</span>
      </button>
    {:else}
      <p>{m.host_not_found()}</p>
      <p class="quiet">{m.host_not_found_text()}</p>
    {/each}
  {:else if stage.type === 'problem'}
    <p role="alert">{hostProblem(stage.code)}</p>
  {/if}

  {#snippet footer()}
    <Button variant="ghost" onclick={() => hosts.stop()}>
      {m.ui_cancel()}
    </Button>
    {#if correctable}
      <Button onclick={() => hosts.correct()}>
        {stage.type === 'choose' ? m.host_place() : m.host_edit()}
      </Button>
    {/if}
    {#if stage.type === 'verify'}
      <Button variant="primary" onclick={() => void hosts.trust()}>
        {m.host_verify_connect()}
      </Button>
    {:else if stage.type === 'ready'}
      {const { url } = $derived(stage)}
      <Button
        variant="primary"
        onclick={() => {
          window.open(url, '_blank')
          hosts.stop()
        }}
      >
        {m.host_open()}
      </Button>
    {:else if stage.type === 'problem' && going}
      <Button
        variant="primary"
        onclick={() => void hosts.go(going.id, going.name)}
      >
        {m.ui_try_again()}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    .quiet {
      color: var(--ink-3);
    }

    .fingerprint {
      padding: 0.75rem;
      margin-block-start: 0.75rem;
      border-radius: var(--radius-md);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      background: var(--well);
      user-select: all;
    }

    .place {
      display: flex;
      gap: 1rem;
      justify-content: space-between;
      width: calc(100% + 1rem);
      padding: 0.5rem;
      margin-inline: -0.5rem;
      border-radius: var(--radius-md);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      text-align: start;
      overflow-wrap: anywhere;

      &:hover {
        background: var(--hover);
      }
    }
  }
</style>
