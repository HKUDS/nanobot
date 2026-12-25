<script lang="ts">
  import { fetchRunResult } from '#lib/api/automations.js'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import { messageOf } from '#lib/utils/guard.js'

  interface Props {
    job: SessionAutomationJob
    run: NonNullable<SessionAutomationJob['state']['run_history']>[number]
  }

  let { job, run }: Props = $props()

  const host = getHost()
</script>

<!-- What one run left behind. -->
<div class="result">
  {#if run.error}
    <p class="error">{run.error}</p>
  {:else}
    {#await
      fetchRunResult(host().gateway.http, job, run.run_at_ms) then text
    }
      {#if text}
        <Markdown {text} />
      {:else}
        <p class="none">{m.auto_no_result()}</p>
      {/if}
    {:catch error}
      <p class="error">{messageOf(error)}</p>
    {/await}
  {/if}
</div>

<style>
  @layer components {
    .result {
      --margin: 0rem;
      padding-block: 0.5rem 1rem;
    }

    .none,
    .error {
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      color: var(--ink-3);
    }

    .error {
      color: var(--danger);
    }
  }
</style>
