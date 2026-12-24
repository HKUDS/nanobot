<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import EyeOff from '@lucide/svelte/icons/eye-off'
  import { onMount } from 'svelte'

  import Composer from '#lib/components/composer/composer.svelte'
  import Page from '#lib/components/shell/page.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { NEW } from '#lib/state/post.svelte.js'
  import { topicLink } from '#lib/utils/links.js'
  import { takeReturned } from '#lib/utils/pairing.js'
  import { agoShort } from '#lib/utils/time.js'

  const host = getHost()

  const RECENT = 4

  const draft = $derived(host().post.draft(NEW))
  const recent = $derived(
    host()
      .topics.all.filter(({ archived }) => !archived)
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, RECENT),
  )
  const hour = new Date().getHours()
  const greeting = [
    { until: 5, say: m.home_evening },
    { until: 12, say: m.home_morning },
    { until: 18, say: m.home_afternoon },
    { until: 24, say: m.home_evening },
  ].find(({ until }) => hour < until)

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
  {#snippet tools()}
    <Toggle
      bind:pressed={
        () => draft.setting.private,
        (value) => (draft.setting = { ...draft.setting, private: value })
      }
    >
      <EyeOff size={16} aria-hidden="true" />
      {m.home_private()}
    </Toggle>
  {/snippet}

  <div class="home">
    <div class="middle">
      <h2 class="ui-enter">
        {draft.setting.private ? m.home_private_note() : greeting?.say()}
      </h2>
      <div class="writer ui-enter" style:--enter-delay="60ms">
        <Composer high />
      </div>
      {#if recent.length > 0 && !draft.setting.private}
        <nav
          class="recent ui-enter"
          style:--enter-delay="120ms"
          aria-label={m.home_continue()}
        >
          {#each recent as topic (topic.key)}
            <a class="ui-margin" href={topicLink(topic.chatId)}>
              <span class="ui-fact">
                {agoShort(topic.updatedAt, minutes.now)}
              </span>
              <span class="title">{topic.title}</span>
            </a>
          {/each}
        </nav>
      {/if}
    </div>
  </div>
</Page>

<style>
  @layer components {
    .home {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
      padding: 1rem 0.75rem;
      overflow-y: auto;
    }

    .middle {
      display: grid;
      gap: var(--space-5);
      width: min(100%, 48.5rem);
      margin: auto;
      transform: translateY(-3vh);
    }

    h2 {
      padding-inline-start: var(--margin);
      font-size: 1.5rem;
      font-weight: 600;
      letter-spacing: -0.02em;
    }

    /* Its suggestions lie over what follows. */
    .writer {
      position: relative;
      z-index: 1;
    }

    .recent > a {
      align-items: baseline;
      padding-block: 0.3125rem;
      border-radius: var(--radius-md);
      text-decoration: none;
      color: var(--ink-2);

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }
    }

    .title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
