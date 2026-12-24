<script lang="ts">
  import favicon from '#lib/assets/favicon.svg'
  import { getLocale, getTextDirection } from '#lib/paraglide/runtime.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const locale = getLocale()
  const direction = getTextDirection(locale)

  $effect(() => {
    document.documentElement.lang = locale
    document.documentElement.dir = direction
  })
</script>

<svelte:head>
  <link rel="icon" href={favicon} />
</svelte:head>

{@render children()}
