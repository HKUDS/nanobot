<script lang="ts">
  import AtSign from '@lucide/svelte/icons/at-sign'
  import Download from '@lucide/svelte/icons/download'

  import { fetchFile } from '#lib/api/files.js'
  import { ApiError } from '#lib/api/http.js'
  import Listing from '#lib/components/agent/listing.svelte'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { viewer } from '#lib/state/viewer.svelte.js'
  import type { FilePreviewPayload } from '#lib/types/files.js'
  import { fileSize } from '#lib/utils/number.js'
  import { fileName } from '#lib/utils/path.js'
  import { saveAs } from '#lib/utils/save.js'
  import { languageOf } from '#lib/utils/tools.js'

  interface Props {
    path: string
    line?: number
  }

  let { path, line }: Props = $props()

  const room = getRoom()

  let file = $state.raw<FilePreviewPayload>()
  let problem = $state<string>()
  let look = $state('rendered')

  /**
   * Goes up when the agent has written to it again.
   */
  const version = $derived(
    room().thread.turns.reduce(
      (count, { edits }) => count + (edits.get(path)?.length ?? 0),
      0,
    ),
  )
  const isText = $derived(/\.(?:md|markdown|mdx)$/iu.test(path))
  const rendered = $derived(isText && look === 'rendered' && !line)

  $effect(() => {
    void version
    const reading = new AbortController()
    const { host, key } = room()
    fetchFile(host.gateway.http, key, path, reading.signal).then(
      (found) => {
        file = found
        problem = undefined
      },
      (error: unknown) => {
        if (!reading.signal.aborted) problem = sayProblem(error)
      },
    )
    return () => reading.abort()
  })

  /**
   * Only a file that is here in full can be kept.
   */
  const whole = $derived(
    file?.kind !== 'image' && file?.truncated ? undefined : file,
  )

  function sayProblem(error: unknown): string {
    const gone =
      error instanceof ApiError && [403, 404].includes(error.status)
    return gone ? m.file_missing() : m.file_failed()
  }

  function linesOf(content: string) {
    return content.split('\n').map((text, index) => ({
      text,
      number: index + 1,
      kind: index + 1 === line ? ('mark' as const) : undefined,
    }))
  }

  async function save(whole: FilePreviewPayload) {
    const content =
      whole.kind === 'image'
        ? await (await fetch(whole.data_url)).blob()
        : whole.content
    saveAs(fileName(whole.path), content)
  }

  /**
   * Brings the line that was asked for to the middle.
   */
  function reach(node: HTMLElement) {
    node
      .querySelector('[data-kind="mark"]')
      ?.scrollIntoView({ block: 'center' })
  }
</script>

<div class="head">
  <p class="where" title={file?.path ?? path}>
    {file?.display_path ?? path}
  </p>
  {#if file}<span class="ui-fact">{fileSize(file.size)}</span>{/if}
  <CopyButton text={file?.path ?? path} label={m.file_copy_path()} />
  <Button
    size="sm"
    variant="ghost"
    icon
    aria-label={m.file_mention()}
    onclick={() => room().mention(file?.display_path ?? path)}
  >
    <AtSign size={14} aria-hidden="true" />
  </Button>
  {#if whole}
    <Button
      size="sm"
      variant="ghost"
      icon
      aria-label={m.ui_download()}
      onclick={() => save(whole)}
    >
      <Download size={14} aria-hidden="true" />
    </Button>
  {/if}
</div>
{#if isText && !line}
  <div class="look">
    <ToggleGroup
      bind:value={look}
      options={[
        { value: 'rendered', label: m.file_rendered() },
        { value: 'source', label: m.file_source() },
      ]}
    />
  </div>
{/if}
<div class="body">
  {#if problem}
    <p class="ui-empty">{problem}</p>
  {:else if file?.kind === 'image'}
    {const src = $derived(file.data_url)}
    {const name = $derived(file.display_path)}
    <button
      type="button"
      class="image ui-enter"
      aria-label={m.view_open()}
      onclick={() => viewer.show([{ name, src }])}
    >
      <img {src} alt={name} />
    </button>
  {:else if file}
    {#if file.truncated}<p class="note">{m.file_truncated()}</p>{/if}
    {#if rendered}
      <div class="prose">
        <Markdown text={file.content} files={room().files} />
      </div>
    {:else}
      {#key line}
        <div {@attach reach}>
          <Listing
            lines={linesOf(file.content)}
            language={languageOf(path)}
            copy={file.content}
          />
        </div>
      {/key}
    {/if}
  {/if}
</div>

<style>
  @layer components {
    .head {
      display: flex;
      flex-shrink: 0;
      gap: 0.25rem;
      align-items: center;
      padding: 0 0.75rem 0.25rem 1rem;
    }

    .where {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      font-family: var(--font-mono);
      font-size: var(--text-fact);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }

    .look {
      padding: 0 0.75rem 0.5rem;
    }

    .body {
      --margin: 3rem;
      flex: 1;
      min-height: 0;
      padding: 0 0.75rem 2rem;
      overflow: auto;
    }

    .prose {
      padding-inline: 0.25rem;
    }

    .note {
      padding: 0.25rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .image {
      cursor: zoom-in;
    }

    img {
      max-width: 100%;
      border-radius: var(--radius-md);
    }
  }
</style>
