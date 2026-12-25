<script lang="ts">
  import AppWindow from '@lucide/svelte/icons/app-window'
  import Box from '@lucide/svelte/icons/box'
  import MessageSquare from '@lucide/svelte/icons/message-square'
  import SquareSlash from '@lucide/svelte/icons/square-slash'
  import WandSparkles from '@lucide/svelte/icons/wand-sparkles'

  import Glider from '#lib/components/ui/glider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type {
    Suggestion,
    SuggestionKind,
    Suggestions,
  } from '#lib/state/suggestions.svelte.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { soft } from '#lib/utils/motion.js'

  interface Props {
    id: string
    suggestions: Suggestions
    onTake: (item: Suggestion) => void
  }

  let { id, suggestions, onTake }: Props = $props()

  const icons: Record<SuggestionKind, IconComponent> = {
    command: SquareSlash,
    skill: WandSparkles,
    topic: MessageSquare,
    app: AppWindow,
    model: Box,
  }

  function keepInView(current: boolean) {
    return (node: HTMLElement) => {
      if (current) node.scrollIntoView({ block: 'nearest' })
    }
  }
</script>

<!-- The field keeps the focus, so the list follows its keys. -->
<div
  {id}
  class="suggestions ui-float ui-list"
  transition:soft
  role="listbox"
  aria-label={m.compose_suggestions()}
>
  <Glider target=":scope > [aria-selected='true']" />
  {#each suggestions.items as item, index (item.id)}
    {const Icon = $derived(icons[item.kind])}
    {const current = $derived(item === suggestions.current)}
    <div
      id="{id}-{index}"
      class="ui-item"
      role="option"
      tabindex="-1"
      aria-selected={current}
      onpointermove={() => (suggestions.index = index)}
      onpointerdown={(event) => {
        event.preventDefault()
        onTake(item)
      }}
      {@attach keepInView(current)}
    >
      <Icon size={16} aria-hidden="true" />
      <span class="label">{item.label}</span>
      <span class="detail">{item.detail}</span>
      <span class="ui-fact">{item.insert.trim()}</span>
    </div>
  {/each}
</div>

<style>
  @layer components {
    .suggestions {
      position: absolute;
      inset: auto 0 calc(100% + 0.5rem);
      max-height: min(19rem, 45cqb);
      overflow-y: auto;
    }

    .label {
      flex-shrink: 0;
      max-width: 50%;
      overflow: hidden;
      font-weight: 500;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .detail {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }
  }
</style>
