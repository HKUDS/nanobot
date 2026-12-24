<script lang="ts">
  import type { Snippet } from 'svelte'
  import type {
    HTMLAnchorAttributes,
    HTMLButtonAttributes,
  } from 'svelte/elements'

  /**
   * `live` acts on an agent that is running now, such as Stop.
   */
  type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'live' | 'danger'
  type ButtonSize = 'sm' | 'md' | 'lg'

  interface SharedProps {
    variant?: ButtonVariant
    size?: ButtonSize
    /**
     * Square, for a single icon. Needs an aria-label.
     */
    icon?: boolean
    disabled?: boolean
    class?: string
    children?: Snippet
  }

  type Props =
    | (SharedProps &
        Omit<HTMLButtonAttributes, 'class' | 'disabled'> & {
          href?: undefined
        })
    | (SharedProps &
        Omit<HTMLAnchorAttributes, 'class' | 'href'> & {
          href: string
        })

  let {
    variant = 'secondary',
    size = 'md',
    icon = false,
    disabled = false,
    href,
    class: className = '',
    children,
    ...rest
  }: Props = $props()
</script>

{#if href !== undefined}
  <a
    {...rest as HTMLAnchorAttributes}
    href={disabled ? undefined : href}
    aria-disabled={disabled ? 'true' : undefined}
    tabindex={disabled ? -1 : undefined}
    class="button {className}"
    data-variant={variant}
    data-size={size}
    data-icon={icon || undefined}
  >
    {@render children?.()}
  </a>
{:else}
  <button
    type="button"
    {...rest as HTMLButtonAttributes}
    {disabled}
    class="button {className}"
    data-variant={variant}
    data-size={size}
    data-icon={icon || undefined}
  >
    {@render children?.()}
  </button>
{/if}

<style>
  @layer components {
    .button {
      --height: var(--control-md);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.375rem;
      height: var(--height);
      padding-inline: 0.75rem;
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
      text-decoration: none;
      white-space: nowrap;
      cursor: default;
      user-select: none;
      transition:
        background-color var(--time-tint) linear,
        color var(--time-tint) linear,
        opacity var(--time-tint) linear;

      &:active {
        translate: 0 1px;
      }

      &:disabled,
      &[aria-disabled='true'] {
        opacity: 0.4;
        pointer-events: none;
      }

      &[data-size='sm'] {
        --height: var(--control-sm);
        gap: 0.25rem;
        padding-inline: 0.5rem;
        border-radius: var(--radius-sm);
        font-size: var(--text-xs);
        line-height: var(--line-xs);
      }

      &[data-size='lg'] {
        --height: var(--control-lg);
        padding-inline: 1rem;
      }

      &[data-icon] {
        width: var(--height);
        padding-inline: 0;
      }

      &[data-variant='primary'] {
        background: var(--inverse);
        color: var(--ink-inverse);
        box-shadow: var(--lift-solid);

        &:hover {
          background: var(--inverse-hover);
        }
      }

      &[data-variant='secondary'] {
        background: var(--key);
        box-shadow: var(--lift-1);

        &:hover {
          background: var(--key-hover);
        }

        /* Pressed flush: the lower edge disappears. */
        &:active,
        &[data-state='open'] {
          background: var(--key-press);
          box-shadow: 0 0 0 1px var(--line);
        }
      }

      &[data-variant='ghost'] {
        color: var(--ink-2);

        &:hover {
          background: var(--hover);
          color: var(--ink);
        }

        &:active,
        &[data-state='open'] {
          background: var(--well-hover);
          color: var(--ink);
        }
      }

      &[data-variant='live'] {
        background: var(--ember-soft);
        color: var(--ember-text);

        &:hover {
          background: var(--ember-soft-hover);
        }
      }

      &[data-variant='danger'] {
        background: var(--danger-solid);
        color: var(--danger-ink);

        &:hover {
          background: var(--danger-solid-hover);
        }
      }
    }
  }
</style>
