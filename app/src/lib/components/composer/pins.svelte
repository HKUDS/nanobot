<script lang="ts">
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import Quote from '@lucide/svelte/icons/quote'
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Attacher } from '#lib/state/attacher.svelte.js'
  import type { Draft } from '#lib/state/draft.svelte.js'
  import { fold, glide } from '#lib/utils/motion.js'

  import FileChip from './file-chip.svelte'

  interface Props {
    draft: Draft
    attacher: Attacher
  }

  let { draft, attacher }: Props = $props()

  const offered = $derived(attacher.offered)
  const any = $derived(
    draft.files.length > 0 ||
      draft.quotes.length > 0 ||
      draft.automation ||
      offered !== undefined,
  )
</script>

<!-- Everything that goes with the words. -->
<div class="ui-reveal" data-open={any || undefined} inert={!any}>
  <div>
    <div class="pins">
      {#each draft.quotes as quote (quote)}
        <div class="line" transition:fold>
          <Quote size={14} aria-hidden="true" />
          <span class="ui-item-label">{quote}</span>
          <Button
            size="sm"
            variant="ghost"
            icon
            aria-label={m.quote_remove()}
            onclick={() => draft.unquote(quote)}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      {/each}
      {#if draft.automation}
        <div class="line" transition:fold>
          <CalendarClock size={14} aria-hidden="true" />
          <span class="ui-item-label">{m.automation_note()}</span>
          <Button
            size="sm"
            variant="ghost"
            icon
            aria-label={m.automation_remove()}
            onclick={() => (draft.automation = false)}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      {/if}
      {#if draft.files.length > 0}
        <div class="files" transition:fold {@attach glide}>
          {#each draft.files as file (file.id)}
            <FileChip {file} onRemove={() => draft.detach(file.id)} />
          {/each}
        </div>
      {/if}
      {#if offered}
        <div class="line" transition:fold>
          <Button size="sm" onclick={() => attacher.accept(offered)}>
            {m.attach_offer({ name: offered.name })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onclick={() => (attacher.offered = undefined)}
          >
            {m.attach_keep_path()}
          </Button>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  @layer components {
    .pins {
      display: grid;
      gap: var(--space-1);
      padding: 0.25rem 0.25rem 0.25rem 0.5rem;
      font-size: var(--text-sm);
    }

    .line {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      color: var(--ink-2);
    }

    .files {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
    }
  }
</style>
