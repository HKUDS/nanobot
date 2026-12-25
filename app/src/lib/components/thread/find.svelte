<script lang="ts">
  import { type Hit, searchTopic } from '#lib/api/search.js'
  import CommandSheet from '#lib/components/shell/command-sheet.svelte'
  import type { CommandGroupEntry } from '#lib/components/ui/command.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { Contents } from '#lib/state/contents.svelte.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { Lookup } from '#lib/state/lookup.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { agoShort } from '#lib/utils/time.js'

  const room = getRoom()
  const desk = getDesk()

  let search = $state('')

  const query = $derived(search.trim())
  const contents = $derived(new Contents(room()))
  const open = $derived(desk.finding === room().chatId)
  const lookup = new Lookup(
    () => query,
    (text, signal, onFound) =>
      searchTopic(
        room().host.gateway.http,
        text,
        room().chatId,
        signal,
        onFound,
      ),
  )

  $effect(() => {
    if (open) contents.refresh()
  })

  function byTime(a: Hit, b: Hit): number {
    return (b.createdAt ?? 0) - (a.createdAt ?? 0)
  }

  function go(id: string) {
    desk.finding = undefined
    search = ''
    room().place = { type: 'message', id }
  }

  function entry(id: string, label: string, at?: number) {
    return {
      id,
      label,
      detail: at ? agoShort(at, minutes.now) : undefined,
      onSelect: () => go(id),
    }
  }

  const said = $derived(
    lookup.hits
      .toSorted(byTime)
      .map(({ messageId, preview, createdAt }: Hit, index) => ({
        ...entry(messageId, preview, createdAt),
        id: `${index}`,
      })),
  )
  /**
   * What was asked, the last first, while nothing is looked for.
   */
  const groups = $derived.by((): CommandGroupEntry[] => {
    if (query) return [{ id: 'said', found: true, items: said }]
    const asked = contents.entries
      .toReversed()
      .map(({ id, asked: text, at }) => entry(id, text, at))
    return [{ id: 'asked', heading: m.thread_questions(), items: asked }]
  })
</script>

<CommandSheet
  bind:open={
    () => open,
    (next) => {
      if (!next) desk.finding = undefined
    }
  }
  bind:search
  title={m.find_here()}
  placeholder={m.find_hint()}
  mark={query}
  {groups}
  looking={lookup.looking}
/>
