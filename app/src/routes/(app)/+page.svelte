<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import EyeOff from '@lucide/svelte/icons/eye-off'
  import { onMount } from 'svelte'

  import Composer from '#lib/components/composer/composer.svelte'
  import NavIcon from '#lib/components/icons/nav-icon.svelte'
  import Page from '#lib/components/shell/page.svelte'
  import DeskList from '#lib/components/topics/desk-list.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { NEW } from '#lib/state/post.svelte.js'
  import type { Project } from '#lib/types/topic.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { topicLink } from '#lib/utils/links.js'
  import { soft } from '#lib/utils/motion.js'
  import { takeReturned } from '#lib/utils/pairing.js'
  import { samePath } from '#lib/utils/path.js'
  import { places } from '#lib/utils/places.js'

  const host = getHost()

  const draft = $derived(host().post.draft(NEW))
  const topics = $derived(host().topics)

  let composer = $state<Composer>()
  let desk = $state<DeskList>()
  /**
   * A channel has topics, but none can be begun there from here.
   */
  let channel = $state<string>()

  const place = $derived(
    channel ??
      topics.projects.find(({ project: { path } }) => {
        const chosen = draft.setting.scope?.project_path
        return path && chosen && samePath(path, chosen)
      })?.project.id ??
      '',
  )

  function scopeOf(path: string | undefined) {
    if (!path) return
    const { access_mode = 'restricted' } =
      host().workspaces?.default_scope ?? {}
    return { project_path: path, access_mode } as const
  }

  function choose(project: Project | undefined) {
    channel = project?.channel ? project.id : undefined
    draft.setting = { ...draft.setting, scope: scopeOf(project?.path) }
    composer?.focus()
  }

  /**
   * The topic that the new one is to stand beside.
   */
  const partner = $derived(
    draft.setting.private
      ? undefined
      : topics.byChat.get(page.url.searchParams.get('beside') ?? ''),
  )

  async function enter(chatId: string) {
    if (!partner) return goto(topicLink(chatId))
    const set = topics.beside(partner.chatId)
    await topics.setBeside(partner.chatId, {
      ...set,
      others: [...set.others, chatId],
      ratios: [],
    })
    return goto(topicLink(partner.chatId))
  }

  function atEnd(target: EventTarget | null): boolean {
    return (
      target instanceof HTMLTextAreaElement &&
      target.selectionEnd === target.value.length
    )
  }

  /**
   * Down from the last line leads to what was found.
   */
  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' || event.defaultPrevented) return
    if (!atEnd(event.target)) return
    event.preventDefault()
    desk?.enter()
  }

  const hour = new Date().getHours()
  const greeting = [
    { until: 5, say: m.home_evening },
    { until: 12, say: m.home_morning },
    { until: 18, say: m.home_afternoon },
    { until: 24, say: m.home_evening },
  ].find(({ until }) => hour < until)

  const opening = $derived.by(() => {
    if (draft.setting.private) return m.home_private_note()
    if (partner) return m.pane_new_beside({ title: partner.title })
    return greeting?.say()
  })

  /**
   * Links to here can say what the topic is to be about.
   */
  function arrive() {
    if (takeReturned(page.url)) {
      // Another computer lets this one in.
      void goto(`${resolve('/(app)/settings/hosts')}${page.url.hash}`, {
        replace: true,
      })
      return
    }
    const asked = page.url.searchParams
    const project = asked.get('project')
    if (asked.has('automation')) draft.automation = true
    draft.setting = {
      ...draft.setting,
      private: asked.has('private'),
      ...(project
        ? { scope: { project_path: project, access_mode: 'restricted' } }
        : {}),
    }
  }

  // On the first visit the page only comes up once the gateway is reached,
  // long after the navigation.
  onMount(arrive)
  afterNavigate(arrive)
</script>

<Page title={m.nav_new()} bare>
  {#snippet heading()}
    <Swap of={opening}>
      <h1>
        {opening}
      </h1>
    </Swap>
  {/snippet}
  {#snippet tools()}
    <Toggle
      bind:pressed={
        () => draft.setting.private,
        (value) => (draft.setting = { ...draft.setting, private: value })
      }
    >
      <EyeOff size={16} aria-hidden="true" />
      <span class="wide">{m.home_private()}</span>
    </Toggle>
    <nav class="places" aria-label={m.nav_go()}>
      {#each places() as { id, href, label, shortcut } (id)}
        <Tooltip text={label} shortcut={keyLabel(shortcut)}>
          {#snippet children(props)}
            <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
            <a {...props} class="ui-place" {href} aria-label={label}>
              <NavIcon name={id} />
            </a>
          {/snippet}
        </Tooltip>
      {/each}
    </nav>
  {/snippet}

  <div class="home" data-private={draft.setting.private || undefined}>
    <div
      class="writer ui-part"
      role="presentation"
      onkeydown={handleKeydown}
    >
      <Composer bind:this={composer} high onOpen={enter} />
    </div>
    <div class="scroll">
      <div class="column">
        {#if !draft.setting.private}
          <div transition:soft>
            <DeskList
              bind:this={desk}
              text={draft.text}
              {place}
              onPlace={choose}
              onLeave={() => composer?.focus()}
            />
          </div>
        {/if}
      </div>
    </div>
  </div>
</Page>

<style>
  @layer components {
    h1 {
      font-size: var(--text-md);
      font-weight: 600;
    }

    .places {
      display: flex;
    }

    .home {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }

    /*
     * The console begins at the same height whatever is under it. In a
     * private topic nothing is, so what is left above and below evens out,
     * and takes the list along.
     */
    .home::before {
      content: '';
      flex: 0 0 calc(var(--brow) - 3rem - var(--window-top));
      /* The cat needs this much, however low the window. */
      min-height: 2.75rem;
      /* It goes further than most things, and takes longer for it. */
      transition: flex calc(var(--time-settle) * 2) var(--glide);
    }

    .home[data-private]::before {
      flex: 1 0 0px;
    }

    /* Its suggestions lie over what follows. */
    .writer {
      position: relative;
      z-index: 1;
      flex: none;
      width: min(100%, 50rem);
      padding-inline: 0.75rem;
      margin-inline: auto;
    }

    .scroll {
      flex: 1 1 0px;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable both-edges;
    }

    .column {
      position: relative;
      width: min(100%, 50rem);
      padding-inline: 0.75rem;
      margin-inline: auto;
    }

    @media (width < 40rem) {
      .wide {
        display: none;
      }
    }
  }
</style>
