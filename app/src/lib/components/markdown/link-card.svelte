<script lang="ts">
  import { LinkPreview } from 'bits-ui'

  import type { LinkFacts } from '#lib/types/markdown.js'
  import type { TriggerSnippet } from '#lib/types/ui.js'

  interface Props {
    href: string
    look: (url: string) => Promise<LinkFacts | undefined>
    children: TriggerSnippet
  }

  let { href, look, children }: Props = $props()

  /**
   * The gateway only ever sends a small picture of its own making.
   */
  const PICTURE = /^data:image\/(?:png|jpeg|webp|gif);base64,/u

  const address = $derived(new URL(href))
  const picture = (facts: LinkFacts | undefined) =>
    facts?.image && PICTURE.test(facts.image) ? facts.image : undefined
</script>

{#snippet where()}
  <p class="where">{address.host}<span>{address.pathname}</span></p>
{/snippet}

<!-- Where a link leads, before one follows it. -->
<LinkPreview.Root openDelay={450} closeDelay={120}>
  <LinkPreview.Trigger>
    {#snippet child({ props })}
      {@render children(props)}
    {/snippet}
  </LinkPreview.Trigger>
  <LinkPreview.Portal>
    <LinkPreview.Content side="top" sideOffset={8} collisionPadding={12}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="card ui-float">
            {#await look(href)}
              {@render where()}
            {:then facts}
              {const image = $derived(picture(facts))}
              {#if image}
                <img src={image} alt="" class="ui-enter" />
              {/if}
              {#if facts}
                <div class="about ui-enter">
                  <p class="title">{facts.title}</p>
                  {#if facts.description}
                    <p class="text">{facts.description}</p>
                  {/if}
                </div>
              {/if}
              {@render where()}
            {/await}
          </div>
        </div>
      {/snippet}
    </LinkPreview.Content>
  </LinkPreview.Portal>
</LinkPreview.Root>

<style>
  @layer components {
    .card {
      width: 20rem;
      max-width: calc(100vw - 1.5rem);
      overflow: hidden;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
    }

    img {
      display: block;
      width: 100%;
      max-height: 10rem;
      object-fit: cover;
    }

    .about {
      padding: 0.625rem 0.75rem 0;
    }

    .title,
    .text {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      overflow-wrap: anywhere;
    }

    .title {
      font-weight: 600;
    }

    .text {
      margin-block-start: 0.125rem;
      -webkit-line-clamp: 3;
      line-clamp: 3;
      color: var(--ink-2);
    }

    .where {
      overflow: hidden;
      padding: 0.5rem 0.75rem;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      white-space: nowrap;

      & > span {
        color: var(--ink-3);
      }
    }
  }
</style>
