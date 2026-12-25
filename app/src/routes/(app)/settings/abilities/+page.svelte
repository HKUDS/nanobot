<script lang="ts">
  import Globe from '@lucide/svelte/icons/globe'
  import ImagePlus from '@lucide/svelte/icons/image-plus'
  import Mic from '@lucide/svelte/icons/mic'

  import ImageFields from '#lib/components/settings/image-fields.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import VoiceFields from '#lib/components/settings/voice-fields.svelte'
  import WebFields from '#lib/components/settings/web-fields.svelte'
  import { m } from '#lib/paraglide/messages.js'
</script>

<Section title={m.abilities_web()} icon={Globe}><WebFields /></Section>
<Section title={m.abilities_images()} icon={ImagePlus}>
  <ImageFields />
</Section>
<Section title={m.abilities_voice()} icon={Mic}><VoiceFields /></Section>
