<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text'
  import Film from '@lucide/svelte/icons/film'
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { AttachedFile } from '#lib/types/draft.js'
  import { soft } from '#lib/utils/motion.js'
  import { fileSize } from '#lib/utils/number.js'

  interface Props {
    file: AttachedFile
    onRemove: () => void
  }

  let { file, onRemove }: Props = $props()
</script>

<div class="file" title={file.name} transition:soft>
  {#if file.preview}
    <img src={file.preview} alt="" />
  {:else if file.kind === 'video'}
    <span class="icon"><Film size={16} aria-hidden="true" /></span>
  {:else}
    <span class="icon"><FileText size={16} aria-hidden="true" /></span>
  {/if}
  <span class="words">
    <span class="name">{file.name}</span>
    <span class="ui-fact">{fileSize(file.size)}</span>
  </span>
  <Button
    variant="ghost"
    size="sm"
    icon
    aria-label={m.agent_image_remove({ name: file.name })}
    onclick={onRemove}
  >
    <X size={14} aria-hidden="true" />
  </Button>
</div>

<style>
  @layer components {
    .file {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      max-width: 15rem;
      padding: 0.25rem;
      border-radius: var(--radius-md);
      background: var(--well);
    }

    img,
    .icon {
      flex-shrink: 0;
      width: 2.25rem;
      height: 2.25rem;
      border-radius: var(--radius-xs);
    }

    img {
      object-fit: cover;
    }

    .icon {
      display: grid;
      place-items: center;
      background: var(--well);
      color: var(--ink-2);
    }

    .words {
      display: grid;
      min-width: 0;
    }

    .name {
      overflow: hidden;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
