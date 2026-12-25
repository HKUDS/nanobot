<script lang="ts">
  interface Props {
    /**
     * What went wrong, in plain words.
     */
    title: string
    /**
     * What it means for the person: what was kept, what was not done.
     */
    note?: string
    /**
     * The exact error, for looking up or reporting.
     */
    detail?: string
    class?: string
  }

  let { title, note, detail, class: className = '' }: Props = $props()
</script>

<!--
  Where a turn stopped. It stays in the thread as a record; the way forward
  is offered in the console, like any other reply.
-->
<div class="failure {className}" role="alert">
  <span class="sign ui-fact" aria-hidden="true">!</span>
  <div class="words">
    <p class="title">{title}</p>
    {#if note}<p class="note">{note}</p>{/if}
    {#if detail}<p class="detail ui-fact">{detail}</p>{/if}
  </div>
</div>

<style>
  @layer components {
    .failure {
      display: grid;
      grid-template-columns: var(--fold) minmax(0, 1fr);
    }

    .sign {
      padding: 0.5rem 0.5rem 0;
      background: color-mix(in oklab, var(--danger-soft), var(--danger) 9%);
      font-weight: 700;
      line-height: var(--line-sm);
      text-align: end;
      color: color-mix(in oklab, var(--danger) 70%, var(--ink));
    }

    .words {
      padding: 0.5rem var(--hang) 0.625rem;
      background: var(--danger-soft);
      font-size: var(--text-sm);
    }

    .title {
      font-weight: 600;
    }

    .note {
      text-wrap: pretty;
      color: var(--ink-2);
    }

    .detail {
      margin-block-start: 0.25rem;
      overflow-wrap: anywhere;
      white-space: normal;
      color: var(--ink-2);
    }
  }
</style>
