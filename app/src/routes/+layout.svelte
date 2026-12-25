<script lang="ts">
  import '../app.css'
  import { page } from '$app/state'
  import { BitsConfig, Tooltip } from 'bits-ui'

  import Toaster from '#lib/components/ui/toaster.svelte'
  import Viewer from '#lib/components/ui/viewer.svelte'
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

<svelte:head></svelte:head>

<BitsConfig defaultLocale={locale}>
  <Tooltip.Provider delayDuration={300}>
    {@render children()}
    <Viewer />
    <Toaster raised={page.route.id === '/(app)/t/[id]'} />
  </Tooltip.Provider>
</BitsConfig>
