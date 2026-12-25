<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import { SvelteSet } from 'svelte/reactivity'

  import FileEdit from '#lib/components/thread/file-edit.svelte'
  import Media from '#lib/components/thread/media.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { glide, linger, soft } from '#lib/utils/motion.js'
  import {
    changedFiles,
    mediaIn,
    readFiles,
  } from '#lib/utils/thread-files.js'

  import PathName from './path-name.svelte'

  interface Props {
    /**
     * Only what one turn did.
     */
    turnId?: string
  }

  let { turnId }: Props = $props()

  const room = getRoom()
  const turns = $derived(
    room().thread.turns.filter(({ id }) => !turnId || id === turnId),
  )
  const changed = $derived(changedFiles(turns))
  const read = $derived.by(() => {
    const written = new Set(changed.map(({ path }) => path))
    return readFiles(turns).filter((path) => !written.has(path))
  })
  const media = $derived(mediaIn(turns))
  const empty = $derived(changed.length + read.length + media.length === 0)

  const toggled = new SvelteSet<string>()

  /**
   * One turn was opened to see what it did, so that is shown at once.
   */
  function isOpen(path: string): boolean {
    return toggled.has(path) !== (turnId !== undefined)
  }

  function toggle(path: string) {
    if (!toggled.delete(path)) toggled.add(path)
  }
</script>

<div class="files" {@attach glide}>
  {#if turnId}
    <p class="scope" transition:soft>
      <span>{m.files_one_turn()}</span>
      <Button
        size="sm"
        variant="ghost"
        onclick={() => room().turnTo({ type: 'files' })}
      >
        {m.files_all_turns()}
      </Button>
    </p>
  {/if}

  {#if empty}
    <p class="ui-empty" transition:soft>{m.files_empty()}</p>
  {/if}

  {#if changed.length > 0}
    <section transition:soft {@attach glide}>
      <h3>{m.files_changed()}</h3>
      {#each changed as file (file.path)}
        {const open = $derived(isOpen(file.path))}
        <div class="file" transition:soft>
          <button
            type="button"
            class="row"
            aria-expanded={open}
            onclick={() => toggle(file.path)}
          >
            <span class="chevron" aria-hidden="true">
              <ChevronRight size={14} />
            </span>
            <PathName path={file.path} folder={room().project} />
            <span class="ui-fact">
              {#if file.added}<span class="added">+{file.added}</span>{/if}
              {#if file.deleted}
                <span class="deleted">−{file.deleted}</span>
              {/if}
            </span>
          </button>
          <div
            class="ui-reveal"
            data-open={open || undefined}
            inert={!open}
          >
            <div class="edits">
              {#if open}
                <div class="changes" out:linger>
                  {#each file.edits as edit (edit.call_id)}
                    <FileEdit {edit} />
                  {/each}
                </div>
              {/if}
              <Button
                size="sm"
                variant="ghost"
                onclick={() => room().openFile(file.path)}
              >
                {m.agent_open_file()}
              </Button>
            </div>
          </div>
        </div>
      {/each}
    </section>
  {/if}

  {#if media.length > 0}
    <section transition:soft {@attach glide}>
      <h3>{m.files_attached()}</h3>
      <div class="media"><Media {media} compact /></div>
    </section>
  {/if}

  {#if read.length > 0}
    <section transition:soft {@attach glide}>
      <h3>{m.files_read()}</h3>
      {#each read as path (path)}
        <button
          type="button"
          class="row"
          transition:soft
          data-plain
          onclick={() => room().openFile(path)}
        >
          <PathName {path} folder={room().project} />
        </button>
      {/each}
    </section>
  {/if}
</div>

<style>
  @layer components {
    .files {
      flex: 1;
      padding: 0.25rem 0.75rem 2rem;
      overflow-y: auto;
    }

    .scope {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-inline-start: 0.375rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    section + section {
      margin-block-start: var(--space-4);
    }

    h3 {
      padding: 0.25rem 0.375rem;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .row {
      display: grid;
      grid-template-columns: 1rem minmax(0, 1fr) auto;
      gap: 0.25rem;
      align-items: center;
      width: 100%;
      min-height: var(--row);
      padding-inline: 0.25rem 0.5rem;
      border-radius: var(--radius-md);
      text-align: start;
      cursor: default;

      &:hover {
        background: var(--hover);
      }

      &[data-plain] {
        grid-template-columns: minmax(0, 1fr);
        padding-inline-start: 1.5rem;
      }
    }

    .chevron {
      display: grid;
      color: var(--ink-3);
      transition: rotate var(--time-move) var(--glide);

      [aria-expanded='true'] > & {
        rotate: 90deg;
      }
    }

    .added {
      color: var(--success);
    }

    .deleted {
      color: var(--danger);
    }

    .changes {
      display: grid;
      gap: var(--space-1);
      min-width: 0;
    }

    .edits {
      --margin: 2.75rem;
      display: grid;
      gap: var(--space-1);
      justify-items: stretch;
      padding-inline-start: 0.25rem;

      & > :global(.button) {
        justify-self: start;
        margin-inline-start: 0.75rem;
      }

      [data-open] > & {
        padding-block: 0.25rem 0.75rem;
      }
    }

    .media {
      padding: 0.25rem 0.375rem;
    }
  }
</style>
