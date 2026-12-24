<script lang="ts">
  import '../app.css'
  import { BitsConfig, Tooltip } from 'bits-ui'

  import favicon from '#lib/assets/favicon.svg'
  import Toaster from '#lib/components/ui/toaster.svelte'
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

<BitsConfig defaultLocale={locale}>
  <Tooltip.Provider delayDuration={300}>
    {@render children()}
    <Toaster />
  </Tooltip.Provider>
</BitsConfig>
