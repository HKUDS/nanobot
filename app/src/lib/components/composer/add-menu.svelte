<script lang="ts">
  import AtSign from '@lucide/svelte/icons/at-sign'
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import Paperclip from '@lucide/svelte/icons/paperclip'
  import Plus from '@lucide/svelte/icons/plus'
  import SquareSlash from '@lucide/svelte/icons/square-slash'
  import SquareTerminal from '@lucide/svelte/icons/square-terminal'
  import Target from '@lucide/svelte/icons/target'
  import WandSparkles from '@lucide/svelte/icons/wand-sparkles'

  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { IconComponent, MenuEntry } from '#lib/types/ui.js'
  import { ACCEPTED } from '#lib/utils/files.js'

  interface Props {
    automation: boolean
    onFiles: (files: FileList) => void
    onAutomation: () => void
    /**
     * Begins the draft with it, or adds it where the caret is.
     */
    onType: (sign: string) => void
  }

  let { automation, onFiles, onAutomation, onType }: Props = $props()

  let picker = $state<HTMLInputElement>()

  function typed(
    sign: string,
    label: string,
    icon: IconComponent,
  ): MenuEntry {
    return {
      id: sign,
      label,
      icon,
      shortcut: sign.trim().length === 1 ? sign : undefined,
      onSelect: () => onType(sign),
    }
  }

  const items = $derived.by((): MenuEntry[] => [
    {
      id: 'files',
      label: m.add_files(),
      icon: Paperclip,
      onSelect: () => picker?.click(),
    },
    { type: 'separator', id: 'names' },
    typed('@', m.add_mention(), AtSign),
    typed('$', m.add_skill(), WandSparkles),
    typed('/', m.add_command(), SquareSlash),
    typed('!', m.add_shell(), SquareTerminal),
    { type: 'separator', id: 'lasting' },
    typed('/goal ', m.add_goal(), Target),
    {
      id: 'automation',
      label: m.add_automation(),
      icon: CalendarClock,
      disabled: automation,
      onSelect: onAutomation,
    },
  ])
</script>

<DropdownMenu {items} side="top" align="start">
  {#snippet trigger(props)}
    <Button {...props} variant="ghost" icon aria-label={m.add_label()}>
      <Plus size={16} aria-hidden="true" />
    </Button>
  {/snippet}
</DropdownMenu>
<input
  bind:this={picker}
  type="file"
  multiple
  hidden
  accept={ACCEPTED}
  onchange={({ currentTarget }) => {
    if (currentTarget.files) onFiles(currentTarget.files)
    currentTarget.value = ''
  }}
/>
