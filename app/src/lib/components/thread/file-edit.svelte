<script lang="ts">
  import Listing from '#lib/components/agent/listing.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { UIFileEdit } from '#lib/types/messages.js'
  import { diffLines } from '#lib/utils/diff.js'
  import { languageOf } from '#lib/utils/tools.js'

  interface Props {
    edit: UIFileEdit
    limit?: number
  }

  let { edit, limit = 40 }: Props = $props()

  const text = $derived(edit.diff?.text)

  const fact = $derived.by(() => {
    if (edit.binary) return m.change_binary()
    if (edit.diff?.truncated) return m.change_truncated()
    if (edit.operation === 'delete') return m.change_deleted()
    return undefined
  })
</script>

<!-- What happened to one file. -->
<Listing
  title={edit.path}
  {fact}
  added={edit.added || undefined}
  deleted={edit.deleted || undefined}
  lines={text ? diffLines(text) : []}
  language={languageOf(edit.path)}
  live={edit.status === 'editing'}
  {limit}
/>
