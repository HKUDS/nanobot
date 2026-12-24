<script lang="ts">
  import ImageFields from '#lib/components/settings/image-fields.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import VoiceFields from '#lib/components/settings/voice-fields.svelte'
  import WebFields from '#lib/components/settings/web-fields.svelte'
  import { m } from '#lib/paraglide/messages.js'
</script>

<Section title={m.abilities_web()}><WebFields /></Section>
<Section title={m.abilities_images()}><ImageFields /></Section>
<Section title={m.abilities_voice()}><VoiceFields /></Section>
