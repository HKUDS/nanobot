<script lang="ts">
  import type { Snippet } from 'svelte'
  import type {
    HTMLAnchorAttributes,
    HTMLButtonAttributes,
  } from 'svelte/elements'

  type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
  type ButtonSize = 'sm' | 'md' | 'lg' | 'icon'

  interface SharedProps {
    variant?: ButtonVariant
    size?: ButtonSize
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
  >
    {@render children?.()}
  </button>
{/if}

<style>
  @layer components {
    .button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: var(--space-2);
      height: var(--control-md);
      padding-inline: var(--space-3);
      border-radius: var(--radius-md);
      border: 1px solid transparent;
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: 1;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      user-select: none;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        border-color var(--duration-fast) var(--ease-out),
        color var(--duration-fast) var(--ease-out);

      &:disabled,
      &[aria-disabled='true'] {
        opacity: 0.45;
        cursor: not-allowed;
        pointer-events: none;
      }

      &[data-size='sm'] {
        height: var(--control-sm);
        padding-inline: var(--space-2);
        font-size: var(--text-xs);
        border-radius: var(--radius-sm);
      }

      &[data-size='lg'] {
        height: var(--control-lg);
        padding-inline: var(--space-4);
        font-size: var(--text-md);
      }

      &[data-size='icon'] {
        width: var(--control-md);
        padding-inline: 0;
      }

      &[data-variant='primary'] {
        background: var(--accent-solid);
        color: var(--accent-ink);

        &:hover {
          background: var(--accent-solid-hover);
        }
      }

      &[data-variant='secondary'] {
        background: var(--surface-elevated);
        border-color: var(--border-default);
        color: var(--ink-primary);
        box-shadow: var(--shadow-sm);

        &:hover {
          background: var(--surface-subtle);
          border-color: var(--border-strong);
        }
      }

      &[data-variant='ghost'] {
        background: transparent;
        color: var(--ink-secondary);

        &:hover {
          background: var(--surface-hover);
          color: var(--ink-primary);
        }
      }

      &[data-variant='danger'] {
        background: var(--status-danger);
        color: var(--status-danger-ink);

        &:hover {
          background: var(--status-danger-hover);
        }
      }
    }
  }
</style>
