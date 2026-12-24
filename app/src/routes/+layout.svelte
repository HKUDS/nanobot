<script lang="ts">
  import favicon from '#lib/assets/favicon.svg'
  import { getLocale } from '#lib/paraglide/runtime.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const locale = getLocale()

  $effect(() => {
    document.documentElement.lang = locale
  })
</script>

<svelte:head>
  <link rel="icon" href={favicon} />
</svelte:head>

{@render children()}
