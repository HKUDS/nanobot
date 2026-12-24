<script lang="ts">
  import Bell from '@lucide/svelte/icons/bell'
  import Copy from '@lucide/svelte/icons/copy'
  import Cpu from '@lucide/svelte/icons/cpu'
  import GitFork from '@lucide/svelte/icons/git-fork'
  import Lightbulb from '@lucide/svelte/icons/lightbulb'
  import Monitor from '@lucide/svelte/icons/monitor'
  import Moon from '@lucide/svelte/icons/moon'
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal'
  import Pencil from '@lucide/svelte/icons/pencil'
  import Plus from '@lucide/svelte/icons/plus'
  import RotateCw from '@lucide/svelte/icons/rotate-cw'
  import SquarePen from '@lucide/svelte/icons/square-pen'
  import Sun from '@lucide/svelte/icons/sun'
  import Trash2 from '@lucide/svelte/icons/trash-2'

  import Failure from '#lib/components/agent/failure.svelte'
  import Picture from '#lib/components/agent/picture.svelte'
  import Subtasks from '#lib/components/agent/subtasks.svelte'
  import Trace from '#lib/components/agent/trace.svelte'
  import NanobotLogo from '#lib/components/brand/nanobot-logo.svelte'
  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Accordion from '#lib/components/ui/accordion.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Checkbox from '#lib/components/ui/checkbox.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import Combobox from '#lib/components/ui/combobox.svelte'
  import Command, {
    type CommandGroupEntry,
  } from '#lib/components/ui/command.svelte'
  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Label from '#lib/components/ui/label.svelte'
  import Meter from '#lib/components/ui/meter.svelte'
  import Popover from '#lib/components/ui/popover.svelte'
  import RadioGroup from '#lib/components/ui/radio-group.svelte'
  import ScrollArea from '#lib/components/ui/scroll-area.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Separator from '#lib/components/ui/separator.svelte'
  import Slider from '#lib/components/ui/slider.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import Tabs from '#lib/components/ui/tabs.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import {
    getLocale,
    locales,
    setLocale,
    type Locale,
  } from '#lib/paraglide/runtime.js'
  import { toastStore, type ToastTone } from '#lib/state/toast.svelte.js'
  import type {
    Picture as PictureData,
    Subtask,
    TraceStep,
  } from '#lib/types/agent.js'
  import type {
    DisclosureItem,
    MenuEntry,
    OptionItem,
    OverlaySide,
  } from '#lib/types/ui.js'
  import { applyTheme, type ThemePreference } from '#lib/utils/theme.js'

  import Scene from './scene.svelte'
  import { scenarios } from './script.js'

  const quickTrace: readonly TraceStep[] = [
    { id: 'a', state: 'done', verb: 'Thought', ms: 1300 },
  ]
  const longTrace: readonly TraceStep[] = [
    { id: 'a', state: 'done', verb: 'Thought', ms: 6000 },
    {
      id: 'b',
      state: 'done',
      verb: 'Listed',
      subject: 'docs/',
      ms: 9000,
    },
    {
      id: 'c',
      state: 'done',
      verb: 'Ran',
      subject: 'make index',
      ms: 48_000,
    },
    {
      id: 'd',
      state: 'done',
      verb: 'Read',
      subject: 'docs/index.json',
      ms: 7000,
    },
    {
      id: 'e',
      state: 'done',
      verb: 'Edited',
      subject: 'docs/README.md',
      ms: 16_000,
    },
  ]
  const failedTrace: readonly TraceStep[] = [
    {
      id: 'a',
      state: 'done',
      verb: 'Read',
      subject: 'package.json',
      ms: 900,
    },
    {
      id: 'b',
      state: 'failed',
      verb: 'Ran',
      subject: 'bun run build',
      ms: 2400,
    },
  ]

  const scenarioOptions = scenarios.map(({ id, label }) => ({
    value: id,
    label,
  }))
  const allTasks: readonly Subtask[] = [
    { id: 'a', title: 'Queued', state: 'queued', ms: 0 },
    {
      id: 'b',
      title: 'Running',
      state: 'running',
      ms: 8200,
      note: 'Reading docs/index.md',
    },
    { id: 'c', title: 'Being stopped', state: 'stopping', ms: 9100 },
    {
      id: 'd',
      title: 'Finished',
      state: 'done',
      ms: 14_000,
      note: 'Found two broken links.',
    },
    {
      id: 'e',
      title: 'Ran out of turns',
      state: 'incomplete',
      ms: 61_000,
      note: 'Checked 40 of 52 pages.',
    },
    {
      id: 'f',
      title: 'Failed',
      state: 'error',
      ms: 3000,
      note: 'No answer from nas.local.',
    },
    { id: 'g', title: 'Stopped by you', state: 'cancelled', ms: 2100 },
    {
      id: 'h',
      title: 'Cut off by a restart',
      state: 'interrupted',
      ms: 5400,
    },
  ]
  const makingPicture: PictureData = {
    name: 'new.png',
    alt: 'An image being made',
    width: 1200,
    height: 750,
  }
  const brokenPicture: PictureData = {
    ...makingPicture,
    name: 'gone.png',
    alt: 'A chart of backup sizes',
    src: 'data:image/png;base64,',
  }

  let scenarioId = $state(scenarios[0].id)
  let changed = $state(false)
  const scenario = $derived(
    scenarios.find(({ id }) => id === scenarioId) ?? scenarios[0],
  )
  let theme = $state('system')
  let activeLocale = $state<string>(getLocale())

  let textValue = $state('nanobot-workspace')
  let noteValue = $state(
    'Keep answers short. Ask before touching anything outside the project.',
  )
  let switchOn = $state(true)
  let switchOff = $state(false)
  let checkA = $state(true)
  let checkB = $state(false)
  let checkMixed = $state(true)
  let radioValue = $state('workspace')
  let radioInline = $state('auto')
  let sliderValue = $state(64)
  let togglePressed = $state(false)
  let density = $state('comfortable')
  let selectValue = $state('')
  let modelValue = $state('claude-sonnet')
  let dialogOpen = $state(false)
  let dialogSize = $state<'sm' | 'md' | 'lg'>('md')
  let alertOpen = $state(false)
  let dangerAlertOpen = $state(false)
  let popoverOpen = $state(false)
  let tabValue = $state('overview')
  let verticalTab = $state('general')
  let accordionValue = $state('runtime')
  let collapsibleOpen = $state(true)
  let commandValue = $state('')

  const themeOptions: readonly OptionItem[] = [
    { value: 'system', label: 'System', icon: Monitor },
    { value: 'light', label: 'Light', icon: Sun },
    { value: 'dark', label: 'Dark', icon: Moon },
  ]

  const localeOptions: readonly OptionItem[] = locales.map((code) => ({
    value: code,
    label: code,
  }))

  const accessOptions: readonly OptionItem[] = [
    {
      value: 'workspace',
      label: 'Workspace only',
      description:
        'Restrict file and shell commands to the selected folder.',
    },
    {
      value: 'full',
      label: 'Full access',
      description: 'Allow commands outside the workspace when permitted.',
    },
    {
      value: 'readonly',
      label: 'Read only',
      description: 'Inspection only (disabled example).',
      disabled: true,
    },
  ]

  const inlineRadioOptions: readonly OptionItem[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ]

  const densityOptions: readonly OptionItem[] = [
    { value: 'compact', label: 'Compact' },
    { value: 'comfortable', label: 'Comfortable' },
    { value: 'spacious', label: 'Spacious' },
  ]

  const channelOptions: readonly OptionItem[] = [
    { value: 'telegram', label: 'Telegram' },
    { value: 'discord', label: 'Discord' },
    { value: 'slack', label: 'Slack' },
    { value: 'feishu', label: 'Feishu' },
    { value: 'matrix', label: 'Matrix (disabled)', disabled: true },
  ]

  const modelOptions: readonly OptionItem[] = [
    { value: 'claude-sonnet', label: 'Anthropic · Claude Sonnet' },
    { value: 'claude-opus', label: 'Anthropic · Claude Opus' },
    { value: 'gpt-5', label: 'OpenAI · GPT-5' },
    { value: 'gemini-pro', label: 'Google · Gemini Pro' },
    { value: 'deepseek-r1', label: 'DeepSeek · R1' },
    { value: 'ollama-qwen', label: 'Ollama · Qwen Local' },
  ]

  const menuItems: readonly MenuEntry[] = [
    { type: 'label', id: 'heading-chat', label: 'Conversation' },
    {
      id: 'rename',
      label: 'Rename topic',
      icon: Pencil,
      shortcut: 'R',
      onSelect: () => notify('Renamed topic', 'info'),
    },
    {
      id: 'fork',
      label: 'Fork from reply',
      icon: GitFork,
      shortcut: '⌘F',
      onSelect: () => notify('Forked conversation', 'success'),
    },
    {
      id: 'export',
      label: 'Export transcript',
      icon: Copy,
      disabled: true,
      onSelect: () => notify('Export', 'neutral'),
    },
    { type: 'separator', id: 'sep-1' },
    {
      id: 'delete',
      label: 'Delete topic',
      icon: Trash2,
      shortcut: '⌫',
      tone: 'danger',
      onSelect: () => {
        dangerAlertOpen = true
      },
    },
  ]

  const commandGroups: readonly CommandGroupEntry[] = [
    {
      id: 'navigation',
      heading: 'Quick Actions',
      items: [
        {
          id: 'new-chat',
          label: 'New conversation',
          icon: SquarePen,
          keywords: ['topic', 'create'],
          shortcut: '⌘N',
          onSelect: () => notify('Created new conversation', 'success'),
        },
        {
          id: 'switch-model',
          label: 'Switch model preset',
          icon: Cpu,
          keywords: ['llm', 'provider'],
          shortcut: '⌘M',
          onSelect: () => notify('Opened model switcher', 'info'),
        },
        {
          id: 'disabled-cmd',
          label: 'Disconnected host command',
          disabled: true,
          onSelect: () => notify('Unavailable', 'warning'),
        },
      ],
    },
    {
      id: 'system',
      heading: 'Gateway',
      items: [
        {
          id: 'restart',
          label: 'Restart gateway',
          icon: RotateCw,
          keywords: ['reload', 'service'],
          onSelect: () => notify('Gateway restarting…', 'warning'),
        },
        {
          id: 'diagnostics',
          label: 'Export diagnostics',
          keywords: ['logs', 'debug'],
          onSelect: () => notify('Diagnostics ready', 'neutral'),
        },
      ],
    },
  ]

  const tooltipSides: readonly OverlaySide[] = [
    'top',
    'right',
    'bottom',
    'left',
  ]

  const scrollRows = Array.from(
    { length: 18 },
    (_, index) => `Event #${index + 1} · Gateway stream heartbeat OK`,
  )

  const tabItems: readonly DisclosureItem[] = [
    { value: 'overview', label: 'Overview', content: tabOverview },
    { value: 'models', label: 'Models', content: tabModels },
    { value: 'channels', label: 'Channels', content: tabChannels },
    {
      value: 'locked',
      label: 'Disabled',
      disabled: true,
      content: tabOverview,
    },
  ]

  const verticalTabItems: readonly DisclosureItem[] = [
    { value: 'general', label: 'General', content: tabOverview },
    { value: 'sandbox', label: 'Sandbox', content: tabModels },
    { value: 'memory', label: 'Memory', content: tabChannels },
  ]

  const accordionItems: readonly DisclosureItem[] = [
    {
      value: 'runtime',
      label: 'Gateway runtime status',
      content: accordionRuntime,
    },
    {
      value: 'sandbox',
      label: 'Workspace isolation policy',
      content: accordionSandbox,
    },
    {
      value: 'disabled',
      label: 'Disabled section',
      disabled: true,
      content: accordionRuntime,
    },
  ]

  function pickTheme(next: string) {
    theme = next
    void applyTheme(next as ThemePreference)
  }

  function applyLocale(next: string) {
    activeLocale = next
    void setLocale(next as Locale)
  }

  function notify(title: string, tone: ToastTone) {
    toastStore.push({
      title,
      description: `Preview notification (${tone})`,
      tone,
    })
  }

  function notifyWithAction() {
    toastStore.push({
      title: 'Conversation archived',
      description: 'You can restore it anytime from Archive.',
      tone: 'neutral',
      action: {
        label: 'Undo',
        onClick: () => notify('Restored conversation', 'success'),
      },
    })
  }

  function notifyPersistent() {
    toastStore.push({
      id: 'preview-offline',
      title: 'Gateway disconnected',
      description: 'Attempting to reconnect with event replay…',
      tone: 'warning',
      persistent: true,
      action: {
        label: 'Dismiss',
        onClick: () => toastStore.dismiss('preview-offline'),
      },
    })
  }

  function openDialog(size: 'sm' | 'md' | 'lg') {
    dialogSize = size
    dialogOpen = true
  }
</script>

{#snippet tabOverview()}
  <p class="muted">
    Topics keep their own history, project folder and model.
  </p>
{/snippet}

{#snippet tabModels()}
  <p class="muted">
    A preset pairs a provider with a model and its reasoning effort.
  </p>
{/snippet}

{#snippet tabChannels()}
  <p class="muted">
    Channels bring conversations in from the chat apps you already use.
  </p>
{/snippet}

{#snippet accordionRuntime()}
  <p>The gateway keeps running after you close this window.</p>
{/snippet}

{#snippet accordionSandbox()}
  <p>File edits and shell commands stay inside the selected project.</p>
{/snippet}

<div class="page">
  <header class="top">
    <NanobotLogo size={24} />
    <h1>nanobot</h1>
    <div class="top-controls">
      <ToggleGroup
        value={theme}
        options={themeOptions}
        onValueChange={pickTheme}
        aria-label="Theme"
      />
      <div class="locale">
        <Select
          value={activeLocale}
          options={localeOptions}
          onValueChange={applyLocale}
          aria-label="Language"
        />
      </div>
    </div>
  </header>

  <div class="scenarios">
    <ToggleGroup
      bind:value={scenarioId}
      options={scenarioOptions}
      onValueChange={() => (changed = true)}
      aria-label="Scenario"
    />
  </div>
  {#key scenario}
    <Scene {scenario} autoplay={changed} />
  {/key}

  <main class="specimens">
    <section>
      <h2>Actions</h2>
      <div class="stack">
        <div class="row">
          <Button variant="primary">Primary</Button>
          <Button>Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="danger">Delete</Button>
          <Button variant="live">Stop</Button>
          <Button disabled>Disabled</Button>
          <Button variant="ghost" href="#top">Link</Button>
        </div>
        <div class="row">
          <Button size="sm">Small</Button>
          <Button>Medium</Button>
          <Button size="lg">Large</Button>
          <Button icon aria-label="Add">
            <Plus size={16} aria-hidden="true" />
          </Button>
          <Toggle bind:pressed={togglePressed}>
            <Lightbulb size={16} aria-hidden="true" />
            Reasoning
          </Toggle>
        </div>
      </div>
    </section>

    <section>
      <h2>Agent</h2>
      <div class="stack">
        <div class="row wide">
          <span class="check"><NanobotMark size={20} /> Idle</span>
          <span class="check">
            <NanobotMark size={20} activity="thinking" /> Thinking
          </span>
          <span class="check">
            <NanobotMark size={20} activity="working" /> Working
          </span>
          <span class="check">
            <NanobotMark size={20} activity="waiting" /> Waiting
          </span>
          <span class="check">
            <Meter value={0.38} label="Context used" /> Context
          </span>
        </div>
        <div class="traces">
          <Trace steps={quickTrace} summary="Answered from memory" />
          <Trace steps={longTrace} summary="Rebuilt the index" />
          <Trace steps={failedTrace} summary="The build failed" failed />
          <Failure
            title="The model could not be reached"
            note="Nothing was changed. The answer so far is kept."
            detail="connection · 4 attempts"
          />
          <Subtasks
            tasks={allTasks}
            onStop={(task) => notify(`Stop: ${task.title}`, 'info')}
          />
        </div>
        <div class="two">
          <Picture picture={makingPicture} />
          <Picture picture={brokenPicture} />
        </div>
      </div>
    </section>

    <section>
      <h2>Fields</h2>
      <div class="stack">
        <div class="two">
          <div class="field">
            <Label for="preview-input">Workspace name</Label>
            <Input
              id="preview-input"
              bind:value={textValue}
              placeholder="Enter name…"
            />
          </div>
          <div class="field">
            <Label for="preview-disabled">Disabled</Label>
            <Input
              id="preview-disabled"
              placeholder="Unavailable"
              disabled
            />
          </div>
          <div class="field">
            <Label for="preview-select">Channel</Label>
            <Select
              id="preview-select"
              bind:value={selectValue}
              options={channelOptions}
            />
          </div>
          <div class="field">
            <Label for="preview-combobox">Model</Label>
            <Combobox
              id="preview-combobox"
              bind:value={modelValue}
              options={modelOptions}
            />
          </div>
        </div>
        <div class="field">
          <Label for="preview-textarea">Instructions</Label>
          <Textarea
            id="preview-textarea"
            bind:value={noteValue}
            rows={2}
            placeholder="Write instructions…"
          />
        </div>
      </div>
    </section>

    <section>
      <h2>Choices</h2>
      <div class="stack">
        <div class="row wide">
          <label class="check">
            <Switch bind:checked={switchOn} /> Notifications
          </label>
          <label class="check">
            <Switch bind:checked={switchOff} /> Sound
          </label>
          <label class="check"><Switch checked disabled /> Locked</label>
        </div>
        <div class="row wide">
          <label class="check">
            <Checkbox bind:checked={checkA} /> Skills
          </label>
          <label class="check">
            <Checkbox bind:checked={checkB} /> Memory
          </label>
          <label class="check">
            <Checkbox bind:indeterminate={checkMixed} /> Some
          </label>
          <label class="check"><Checkbox checked disabled /> Locked</label>
        </div>
        <RadioGroup bind:value={radioValue} options={accessOptions} />
        <RadioGroup
          bind:value={radioInline}
          options={inlineRadioOptions}
          orientation="horizontal"
        />
        <ToggleGroup
          bind:value={density}
          options={densityOptions}
          aria-label="Density"
        />
        <div class="field">
          <Label>Context budget, {sliderValue}%</Label>
          <Slider bind:value={sliderValue} aria-label="Context budget" />
        </div>
      </div>
    </section>

    <section>
      <h2>Overlays</h2>
      <div class="stack">
        <div class="row">
          <DropdownMenu items={menuItems} align="start">
            {#snippet trigger(props)}
              <Button {...props}>
                <MoreHorizontal size={16} aria-hidden="true" /> Menu
              </Button>
            {/snippet}
          </DropdownMenu>
          <Popover bind:open={popoverOpen} align="start">
            {#snippet trigger(props)}
              <Button {...props}>Popover</Button>
            {/snippet}
            <div class="stack">
              <Label>Reasoning effort</Label>
              <ToggleGroup
                bind:value={radioInline}
                options={inlineRadioOptions}
                aria-label="Reasoning effort"
              />
            </div>
          </Popover>
          <Button onclick={() => openDialog('sm')}>Small dialog</Button>
          <Button onclick={() => openDialog('md')}>Dialog</Button>
          <Button onclick={() => openDialog('lg')}>Large dialog</Button>
          <Button onclick={() => (alertOpen = true)}>Alert</Button>
          <Button onclick={() => (dangerAlertOpen = true)}>
            Danger alert
          </Button>
        </div>
        <div class="row">
          {#each tooltipSides as side (side)}
            <Tooltip text="Copy message" shortcut="⌘C" {side}>
              {#snippet children(props)}
                <Button {...props} variant="ghost">Tip {side}</Button>
              {/snippet}
            </Tooltip>
          {/each}
        </div>
        <ContextMenu items={menuItems}>
          <div class="context">Right-click here</div>
        </ContextMenu>
      </div>
    </section>

    <section>
      <h2>Notices</h2>
      <div class="row">
        <Button size="sm" onclick={() => notify('Link copied', 'neutral')}>
          <Bell size={14} aria-hidden="true" /> Neutral
        </Button>
        <Button size="sm" onclick={() => notify('Update ready', 'info')}>
          Info
        </Button>
        <Button size="sm" onclick={() => notify('Saved', 'success')}>
          Success
        </Button>
        <Button size="sm" onclick={() => notify('Slowed down', 'warning')}>
          Warning
        </Button>
        <Button size="sm" onclick={() => notify('Not sent', 'danger')}>
          Danger
        </Button>
        <Button size="sm" onclick={notifyWithAction}>Undo</Button>
        <Button size="sm" onclick={notifyPersistent}>Persistent</Button>
        <Button
          size="sm"
          variant="ghost"
          onclick={() => toastStore.clear()}
        >
          Clear
        </Button>
      </div>
    </section>

    <section>
      <h2>Structure</h2>
      <div class="stack">
        <Tabs bind:value={tabValue} items={tabItems} />
        <Separator />
        <Tabs
          bind:value={verticalTab}
          items={verticalTabItems}
          orientation="vertical"
        />
        <Collapsible bind:open={collapsibleOpen} label="Worked for 12s">
          <p>
            Read the workspace, checked the schema and prepared a patch.
          </p>
        </Collapsible>
        <Accordion bind:value={accordionValue} items={accordionItems} />
      </div>
    </section>

    <section>
      <h2>Command</h2>
      <Command bind:value={commandValue} groups={commandGroups} />
    </section>

    <section>
      <h2>Scroll</h2>
      <div class="scroll">
        <ScrollArea orientation="both" class="scroll-box">
          <div class="scroll-inner">
            {#each scrollRows as line (line)}
              <div>{line}</div>
            {/each}
          </div>
        </ScrollArea>
      </div>
    </section>
  </main>
</div>

<Dialog
  bind:open={dialogOpen}
  size={dialogSize}
  title="Choose a project"
  description="nanobot works inside this folder for the current topic."
>
  <div class="field">
    <Label for="dialog-path">Project path</Label>
    <Input id="dialog-path" bind:value={textValue} />
  </div>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (dialogOpen = false)}>
      Cancel
    </Button>
    <Button
      variant="primary"
      onclick={() => {
        dialogOpen = false
        notify('Project changed', 'success')
      }}
    >
      Use folder
    </Button>
  {/snippet}
</Dialog>

<AlertDialog
  bind:open={alertOpen}
  title="Restart the gateway?"
  description="Running replies pause and pick up again afterwards."
  confirmLabel="Restart"
  onConfirm={() => notify('Gateway restarted', 'info')}
/>

<AlertDialog
  bind:open={dangerAlertOpen}
  tone="danger"
  title="Delete this topic?"
  description="Its history and subtasks go with it."
  confirmLabel="Delete"
  onConfirm={() => notify('Topic deleted', 'neutral')}
/>

<style>
  .page {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    max-width: 56rem;
    margin-inline: auto;
    padding: var(--space-4) var(--space-4) 6rem;
  }

  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);

    h1 {
      flex: 1;
      font-size: var(--text-lg);
      font-weight: 600;
      letter-spacing: -0.014em;
      white-space: nowrap;
    }
  }

  .top-controls {
    display: flex;
    gap: var(--space-2);
  }

  .locale {
    width: 6.5rem;
  }

  .specimens {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    padding-block-start: var(--space-4);

    section {
      display: grid;
      grid-template-columns: 8rem minmax(0, 36rem);
      gap: var(--space-3) var(--space-8);
      padding-block: var(--space-5);

      @container (width < 40rem) {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    h2 {
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--control-md);
      color: var(--ink-3);
    }
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);

    &.wide {
      gap: var(--space-3) var(--space-6);
    }
  }

  .traces {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .scenarios {
    margin-block-end: var(--space-3);
    overflow-x: auto;
    scrollbar-width: none;
  }

  .stack {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  .two {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
    gap: var(--space-4);
  }

  .check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
  }

  .context {
    display: grid;
    place-items: center;
    height: 5rem;
    border: 1px dashed var(--edge);
    border-radius: var(--radius-lg);
    font-size: var(--text-sm);
    color: var(--ink-3);
    user-select: none;
  }

  .scroll {
    height: 11rem;
    overflow: hidden;
    border-radius: var(--radius-lg);
    background: var(--well);

    & :global(.scroll-box) {
      height: 100%;
    }
  }

  .scroll-inner {
    min-width: 44rem;
    padding: var(--space-4);
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    line-height: 1.8;
    color: var(--ink-2);
  }

  .muted {
    font-size: var(--text-sm);
    color: var(--ink-2);
  }
</style>
