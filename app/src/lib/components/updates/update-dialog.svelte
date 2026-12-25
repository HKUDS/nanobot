<script lang="ts">
  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { UpdateState } from '#lib/state/updates.svelte.js'
  import { soft } from '#lib/utils/motion.js'

  const GUIDE =
    'https://github.com/HKUDS/nanobot/blob/main/docs/updating.md#installation-owners'

  /**
   * Nothing takes this long unless something is in the way.
   */
  const LONG = 60_000

  const host = getHost()
  const updates = $derived(host().updates)
  const { state: stage, review, job } = $derived(updates)
  const plan = $derived(review?.plan)

  const WAYS: Record<string, () => string> = {
    application: m.update_way_application,
    container: m.update_way_container,
    extras: m.update_way_extras,
    manager: m.update_way_manager,
    policy: m.update_way_policy,
    preview: m.update_way_preview,
    registry: m.update_way_registry,
    restart: m.update_way_restart,
    review: m.update_way_review,
    source: m.update_way_source,
    system: m.update_way_system,
  }
  const BLOCKED: Record<string, () => string> = {
    external_restart: m.update_blocked_external_restart,
    installation_owner: m.update_blocked_installation_owner,
    installation_policy: m.update_blocked_installation_policy,
    not_upgrade: m.update_blocked_not_upgrade,
    review_changed: m.update_blocked_review_changed,
  }

  const target = $derived(plan?.target_version ?? job?.target_version ?? '')

  const way = $derived(WAYS[plan?.guide?.reason ?? '']?.() ?? '')
  const reason = $derived(plan?.execution_blocked_reason ?? '')
  const blocked = $derived(
    BLOCKED[reason] ?? m.update_blocked_installation_owner,
  )

  /**
   * What each state is called, and what there is to know about it.
   */
  const SAY: Record<UpdateState, () => readonly [string, string]> = {
    checking: () => [m.update_checking(), ''],
    confirm: () => [
      m.update_confirm(),
      m.update_confirm_text({ version: target, host: plan?.host ?? '' }),
    ],
    guide: () => [m.about_available({ version: target }), way],
    blocked: () => [m.about_available({ version: target }), blockedText()],
    preparing: () => [m.update_preparing(), m.update_working_text()],
    installing: () => [m.update_installing(), m.update_working_text()],
    working: () => [m.update_working(), m.update_working_text()],
    reconnecting: () => [
      m.update_reconnecting(),
      m.update_reconnecting_text(),
    ],
    done: () => [m.update_done(), m.update_done_text({ version: target })],
    restored: () => [
      m.update_restored(),
      m.update_restored_text({ version: job?.previous_version ?? '' }),
    ],
    failed_early: () => [m.update_failed(), m.update_failed_early()],
    failed_late: () => [m.update_failed(), m.update_failed_late()],
    problem: () => [m.update_failed(), updates.problem],
  }
  const [title, text] = $derived(SAY[stage]())

  const BUSY = new Set<UpdateState>([
    'checking',
    'preparing',
    'installing',
    'working',
    'reconnecting',
  ])
  const busy = $derived(BUSY.has(stage))
  const over = $derived(stage === 'done' || stage === 'restored')
  const shared = $derived(
    plan?.profiles.filter(({ restart }) => restart).length ?? 0,
  )
  const command = $derived(
    stage === 'guide' ? plan?.guide?.update_command : undefined,
  )

  function blockedText(): string {
    return review?.installation_allowed
      ? blocked()
      : m.update_blocked_permission()
  }

  function close() {
    updates.open = false
    // The page itself is of the old version.
    if (over) location.reload()
  }
</script>

{#snippet line(value: string)}
  <div class="command">
    <code>{value}</code>
    <CopyButton text={value} />
  </div>
{/snippet}

<Dialog
  open={updates.open}
  {title}
  onOpenChange={(open) => {
    if (!open) close()
  }}
>
  <div class="body" role="status">
    {#if busy}<NanobotMark activity="working" size={24} />{/if}
    {#if text}<p>{text}</p>{/if}
  </div>
  {#if stage === 'reconnecting'}
    {#await new Promise((done) => setTimeout(done, LONG)) then}
      <p class="quiet" in:soft>{m.update_delayed()}</p>
    {/await}
  {/if}
  {#if stage === 'confirm' && shared > 1}
    <p class="quiet">{m.update_shared({ count: shared })}</p>
  {/if}
  {#if command}{@render line(command)}{/if}
  {#if stage === 'guide' || stage === 'blocked'}
    <p class="quiet">
      <a href={GUIDE} target="_blank" rel="noreferrer">{m.update_docs()}</a>
    </p>
  {/if}
  {#if stage === 'failed_late' && job?.recovery_command}
    <p class="quiet">{m.update_recover_text()}</p>
    {@render line(job.recovery_command)}
  {/if}

  {#snippet footer()}
    <Button variant={over ? 'primary' : 'ghost'} onclick={close}>
      {m.ui_close()}
    </Button>
    {#if stage === 'confirm'}
      <Button variant="primary" onclick={() => void updates.confirm()}>
        {m.update_apply()}
      </Button>
    {:else if stage === 'failed_early' || stage === 'problem'}
      <Button variant="primary" onclick={() => void updates.begin()}>
        {m.update_again()}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    .body {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.75rem;
      align-items: start;

      & p:first-child {
        grid-column: 1 / -1;
      }
    }

    .quiet {
      margin-block-start: 0.75rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .command {
      display: flex;
      gap: 0.5rem;
      align-items: start;
      padding: 0.75rem;
      margin-block-start: 0.75rem;
      border-radius: var(--radius-md);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      background: var(--well);

      & code {
        flex: 1;
        min-width: 0;
      }
    }
  }
</style>
