<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus'

  import Timetable from '#lib/components/automations/timetable.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'

  const host = getHost()
  const room = getRoom()
  const jobs = $derived(
    host().automations.of(
      room().topic?.key ?? `websocket:${room().chatId}`,
    ),
  )
</script>

<div class="automations">
  <Timetable {jobs} here />
  <div class="new">
    <Button
      size="sm"
      onclick={() => {
        host().post.draft(room().chatId).automation = true
      }}
    >
      <Plus size={14} aria-hidden="true" />
      {m.auto_new()}
    </Button>
  </div>
</div>

<style>
  .automations {
    --margin: 3.5rem;
    flex: 1;
    min-height: 0;
    padding: 0.75rem 0.75rem 2rem;
    overflow-y: auto;
  }

  .new {
    padding: 1.25rem 0 0 var(--margin);
  }
</style>
