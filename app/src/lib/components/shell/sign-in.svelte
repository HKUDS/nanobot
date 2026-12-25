<script lang="ts">
  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Label from '#lib/components/ui/label.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDoor } from '#lib/state/host.svelte.js'

  const door = getDoor()
  const id = $props.id()

  let secret = $state('')
  let trying = $state(false)

  const locked = $derived(door.entrance === 'locked')

  async function open() {
    trying = true
    await door.open(locked ? secret : undefined)
    trying = false
  }
</script>

<!-- Shown until a gateway answers and lets the user in. -->
<main class="door">
  <form
    class="sheet ui-enter"
    onsubmit={(event) => {
      event.preventDefault()
      void open()
    }}
  >
    <NanobotMark
      size={40}
      activity={door.entrance === 'starting' || trying ? 'working' : 'idle'}
    />
    {#if door.entrance === 'starting'}
      <p class="note" role="status">{m.door_starting()}</p>
    {:else if locked}
      <h1>{m.door_locked()}</h1>
      <p class="note">{m.door_locked_text()}</p>
      <div class="field">
        <Label for="{id}-secret">{m.door_secret()}</Label>
        <Input
          id="{id}-secret"
          type="password"
          autocomplete="current-password"
          bind:value={secret}
        />
        {#if door.refused}
          <p class="wrong" role="alert">{m.door_refused()}</p>
        {/if}
      </div>
      <Button
        variant="primary"
        size="lg"
        type="submit"
        disabled={!secret || trying}
      >
        {m.door_open()}
      </Button>
    {:else}
      <h1>{m.door_unreachable()}</h1>
      <p class="note">{m.door_unreachable_text()}</p>
      <code>nanobot gateway</code>
      {#if door.problem}<p class="ui-fact">{door.problem}</p>{/if}
      <Button variant="primary" size="lg" type="submit" disabled={trying}>
        {m.ui_try_again()}
      </Button>
    {/if}
  </form>
</main>

<style>
  @layer components {
    .door {
      display: grid;
      place-items: center;
      min-height: 100dvh;
      padding: var(--space-4);
      background: var(--plane);
    }

    .sheet {
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
      align-items: start;
      width: min(100%, 22rem);
    }

    h1 {
      margin: var(--space-2) 0 calc(var(--space-2) * -1);
      font-size: 1.375rem;
      font-weight: 650;
      line-height: 1.3;
      letter-spacing: -0.02em;
    }

    .note {
      text-wrap: pretty;
      color: var(--ink-2);
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 0.375rem;
      width: 100%;
    }

    .wrong {
      font-size: var(--text-sm);
      color: var(--danger);
    }

    code {
      padding: 0.375rem 0.625rem;
      border-radius: var(--radius-sm);
      background: var(--well);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      user-select: all;
    }
  }
</style>
