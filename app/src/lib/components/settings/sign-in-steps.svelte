<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'

  interface Props {
    open: boolean
    /**
     * Whom one signs in to.
     */
    name: string
    /**
     * Their page, once it is known.
     */
    page?: string
    /**
     * To be typed there.
     */
    code?: string
    /**
     * What to bring back from there, unless it reports by itself.
     */
    asks?: 'url' | 'code'
    problem?: string
    onAnswer: (answer: string) => void
    onLeave: () => void
  }

  let { open, name, page, code, asks, problem, onAnswer, onLeave }: Props =
    $props()

  /**
   * Each time it opens, nothing is typed yet.
   */
  let answer = $derived.by(() => {
    void open
    return ''
  })
  const label = $derived(
    asks === 'url' ? m.provider_sign_paste_url() : m.provider_sign_paste(),
  )
</script>

<!-- Signing in on the page of someone else, step by step. -->
<Dialog
  {open}
  title={m.provider_sign_title({ name })}
  onOpenChange={(next) => {
    if (!next) onLeave()
  }}
>
  <ol>
    {#if page}
      <li>
        <Button
          variant="primary"
          onclick={() => window.open(page, '_blank', 'noopener')}
        >
          {m.provider_sign_open()}
          <ExternalLink size={14} aria-hidden="true" />
        </Button>
      </li>
    {/if}
    {#if code}
      <li>
        <p>{m.provider_sign_code()}</p>
        <div class="code">
          <span>{code}</span>
          <CopyButton text={code} />
        </div>
      </li>
    {/if}
    {#if asks}
      <li>
        <p>{label}</p>
        <Input bind:value={answer} aria-label={label} />
      </li>
    {/if}
  </ol>
  <p class="state" role="status" data-problem={problem ? '' : undefined}>
    {problem ?? m.provider_sign_waiting()}
  </p>

  {#snippet footer()}
    <Button variant="ghost" onclick={onLeave}>{m.ui_cancel()}</Button>
    {#if asks}
      <Button
        variant="primary"
        disabled={!answer.trim()}
        onclick={() => onAnswer(answer.trim())}
      >
        {m.provider_sign_done()}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    ol {
      display: grid;
      gap: 1rem;
      list-style: none;
    }

    li {
      display: grid;
      gap: 0.5rem;
      justify-items: start;
    }

    .code {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      font-family: var(--font-mono);
      font-size: 1.375rem;
      letter-spacing: 0.06em;
    }

    .state {
      margin-block-start: 1rem;
      font-size: var(--text-sm);
      color: var(--ink-3);

      &[data-problem] {
        color: var(--danger);
      }
    }
  }
</style>
