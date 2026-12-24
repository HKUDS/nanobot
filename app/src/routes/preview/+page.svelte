<script lang="ts">
  import Bell from '@lucide/svelte/icons/bell'
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal'
  import Plus from '@lucide/svelte/icons/plus'
  import Sparkles from '@lucide/svelte/icons/sparkles'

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
    DisclosureItem,
    MenuEntry,
    OptionItem,
  } from '#lib/types/ui.js'

  let theme = $state('system')
  let activeLocale = $state<string>(getLocale())

  let textValue = $state('nanobot-workspace')
  let noteValue = $state('Drafting a clean neutral surface.')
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
    { value: 'system', label: 'System' },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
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
      shortcut: 'R',
      onSelect: () => notify('Renamed topic', 'info'),
    },
    {
      id: 'fork',
      label: 'Fork from reply',
      shortcut: '⌘F',
      onSelect: () => notify('Forked conversation', 'success'),
    },
    {
      id: 'export',
      label: 'Export transcript',
      disabled: true,
      onSelect: () => notify('Export', 'neutral'),
    },
    { type: 'separator', id: 'sep-1' },
    {
      id: 'delete',
      label: 'Delete topic',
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
          keywords: ['topic', 'create'],
          shortcut: '⌘N',
          onSelect: () => notify('Created new conversation', 'success'),
        },
        {
          id: 'switch-model',
          label: 'Switch model preset',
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

  function applyTheme(next: string) {
    theme = next
    if (next === 'light' || next === 'dark') {
      document.documentElement.dataset.theme = next
      return
    }
    delete document.documentElement.dataset.theme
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
    Clean neutral container rendered inside a horizontal or vertical tab
    panel.
  </p>
{/snippet}

{#snippet tabModels()}
  <p class="muted">
    Model presets pair a provider, model ID, and optional reasoning
    controls.
  </p>
{/snippet}

{#snippet tabChannels()}
  <p class="muted">
    Channels expose manifest-driven fields, pairing codes, and live checks.
  </p>
{/snippet}

{#snippet accordionRuntime()}
  <p>
    Python gateway owns execution, persistence, scheduling, and delivery.
  </p>
{/snippet}

{#snippet accordionSandbox()}
  <p>
    Workspace-restricted mode keeps file edits and shell commands scoped.
  </p>
{/snippet}

<div class="page">
  <header class="topbar">
    <div>
      <h1>UI Primitives Preview</h1>
      <p class="muted">
        Temporary showcase for all 25 Tier 1 Svelte 5 + Bits UI components
        and global CSS tokens.
      </p>
    </div>

    <div class="topbar-controls">
      <ToggleGroup
        value={theme}
        options={themeOptions}
        onValueChange={applyTheme}
      />
      <div class="locale-picker">
        <Select
          value={activeLocale}
          options={localeOptions}
          onValueChange={applyLocale}
        />
      </div>
    </div>
  </header>

  <main class="grid">
    <section class="card">
      <h2>Button &amp; Toggle</h2>
      <div class="row">
        <Button variant="primary">Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="danger">Danger</Button>
        <Button variant="secondary" disabled>Disabled</Button>
        <Button variant="ghost" href="#buttons">Link button</Button>
      </div>
      <div class="row">
        <Button size="sm">Small</Button>
        <Button size="md">Medium</Button>
        <Button size="lg">Large</Button>
        <Button size="icon" aria-label="Add">
          <Plus size={15} aria-hidden="true" />
        </Button>
      </div>
      <Separator />
      <div class="row">
        <Toggle bind:pressed={togglePressed}>
          <Sparkles size={14} aria-hidden="true" />
          {togglePressed ? 'Reasoning on' : 'Reasoning off'}
        </Toggle>
        <Toggle pressed disabled>Disabled</Toggle>
        <ToggleGroup bind:value={density} options={densityOptions} />
      </div>
    </section>

    <section class="card">
      <h2>Input, Textarea, Label &amp; Separator</h2>
      <div class="stack">
        <div class="field">
          <Label for="preview-input">Workspace name</Label>
          <Input
            id="preview-input"
            bind:value={textValue}
            placeholder="Enter name…"
          />
        </div>
        <div class="row">
          <Input placeholder="Disabled input" disabled />
          <Input value="Read-only value" readonly />
        </div>
        <div class="field">
          <Label for="preview-textarea">System instructions</Label>
          <Textarea
            id="preview-textarea"
            bind:value={noteValue}
            rows={3}
            placeholder="Write instructions…"
          />
        </div>
        <div class="sep-demo">
          <span>Left</span>
          <Separator orientation="vertical" />
          <span>Center</span>
          <Separator orientation="vertical" />
          <span>Right</span>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>Switch, Checkbox &amp; Slider</h2>
      <div class="stack">
        <div class="row">
          <label class="inline-check">
            <Switch bind:checked={switchOn} />
            <span>Checked ({switchOn ? 'on' : 'off'})</span>
          </label>
          <label class="inline-check">
            <Switch bind:checked={switchOff} />
            <span>Unchecked</span>
          </label>
          <label class="inline-check">
            <Switch checked disabled />
            <span>Disabled</span>
          </label>
        </div>
        <Separator />
        <div class="row">
          <label class="inline-check">
            <Checkbox bind:checked={checkA} />
            <span>Checked</span>
          </label>
          <label class="inline-check">
            <Checkbox bind:checked={checkB} />
            <span>Unchecked</span>
          </label>
          <label class="inline-check">
            <Checkbox bind:indeterminate={checkMixed} />
            <span>Indeterminate</span>
          </label>
          <label class="inline-check">
            <Checkbox checked disabled />
            <span>Disabled</span>
          </label>
        </div>
        <Separator />
        <div class="field">
          <Label>Context budget ({sliderValue}%)</Label>
          <Slider
            bind:value={sliderValue}
            min={0}
            max={100}
            step={1}
            aria-label="Context budget"
          />
          <Slider value={35} disabled aria-label="Disabled slider" />
        </div>
      </div>
    </section>

    <section class="card">
      <h2>RadioGroup, Select &amp; Combobox</h2>
      <div class="stack">
        <RadioGroup bind:value={radioValue} options={accessOptions} />
        <Separator />
        <RadioGroup
          bind:value={radioInline}
          options={inlineRadioOptions}
          orientation="horizontal"
        />
        <Separator />
        <div class="two-col">
          <div class="field">
            <Label>Channel (Select)</Label>
            <Select bind:value={selectValue} options={channelOptions} />
          </div>
          <div class="field">
            <Label>Model (Combobox)</Label>
            <Combobox bind:value={modelValue} options={modelOptions} />
          </div>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>Dialog, AlertDialog &amp; Popover</h2>
      <div class="row">
        <Button onclick={() => openDialog('sm')}>Dialog sm</Button>
        <Button onclick={() => openDialog('md')}>Dialog md</Button>
        <Button onclick={() => openDialog('lg')}>Dialog lg</Button>
      </div>
      <div class="row">
        <Button onclick={() => (alertOpen = true)}>Alert default</Button>
        <Button variant="danger" onclick={() => (dangerAlertOpen = true)}>
          Alert danger
        </Button>
        <Popover bind:open={popoverOpen} align="start">
          {#snippet trigger()}
            <Button variant="secondary">Open Popover</Button>
          {/snippet}
          <div class="stack">
            <strong>Model options</strong>
            <p class="muted">
              Inline controls inside a portaled popover surface.
            </p>
            <ToggleGroup bind:value={density} options={densityOptions} />
          </div>
        </Popover>
      </div>

      <Dialog
        bind:open={dialogOpen}
        size={dialogSize}
        title="Configure workspace ({dialogSize})"
        description="Dialog sizes adapt cleanly to content density."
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
              notify('Saved dialog changes', 'success')
            }}
          >
            Save
          </Button>
        {/snippet}
      </Dialog>

      <AlertDialog
        bind:open={alertOpen}
        title="Restart gateway?"
        description="Active streams will pause briefly while the service reloads."
        onConfirm={() => notify('Gateway restarted', 'info')}
      />

      <AlertDialog
        bind:open={dangerAlertOpen}
        tone="danger"
        title="Delete conversation?"
        description="This also removes delegated subagents linked to this topic."
        confirmLabel="Delete"
        onConfirm={() => notify('Conversation deleted', 'danger')}
      />
    </section>

    <section class="card">
      <h2>Menus, Tooltip &amp; Toaster</h2>
      <div class="row">
        <DropdownMenu items={menuItems} align="start">
          {#snippet trigger()}
            <Button>
              <MoreHorizontal size={15} aria-hidden="true" />
              Dropdown menu
            </Button>
          {/snippet}
        </DropdownMenu>

        <Tooltip text="Top tooltip" side="top">
          <Button variant="ghost">Top</Button>
        </Tooltip>
        <Tooltip text="Right tooltip" side="right">
          <Button variant="ghost">Right</Button>
        </Tooltip>
        <Tooltip text="Bottom tooltip" side="bottom">
          <Button variant="ghost">Bottom</Button>
        </Tooltip>
        <Tooltip text="Left tooltip" side="left">
          <Button variant="ghost">Left</Button>
        </Tooltip>
      </div>

      <ContextMenu items={menuItems}>
        <div class="context-zone">
          Right-click inside this surface to test ContextMenu
        </div>
      </ContextMenu>

      <Separator />

      <div class="row">
        <Button
          size="sm"
          onclick={() => notify('Neutral notice', 'neutral')}
        >
          <Bell size={13} aria-hidden="true" /> Neutral
        </Button>
        <Button size="sm" onclick={() => notify('Info notice', 'info')}>
          Info
        </Button>
        <Button size="sm" onclick={() => notify('Saved', 'success')}>
          Success
        </Button>
        <Button
          size="sm"
          onclick={() => notify('Rate limit hit', 'warning')}
        >
          Warning
        </Button>
        <Button
          size="sm"
          onclick={() => notify('Request failed', 'danger')}
        >
          Danger
        </Button>
        <Button size="sm" onclick={notifyWithAction}>Undo action</Button>
        <Button size="sm" onclick={notifyPersistent}>Persistent</Button>
        <Button
          size="sm"
          variant="ghost"
          onclick={() => toastStore.clear()}
        >
          Clear all
        </Button>
      </div>
    </section>

    <section class="card">
      <h2>Tabs, Collapsible &amp; Accordion</h2>
      <Tabs bind:value={tabValue} items={tabItems} />
      <Separator />
      <Tabs
        bind:value={verticalTab}
        items={verticalTabItems}
        orientation="vertical"
      />
      <Separator />
      <Collapsible
        bind:open={collapsibleOpen}
        label="Reasoning trace (3 steps)"
      >
        <p class="muted">
          Inspected workspace, verified schema, and prepared patch.
        </p>
      </Collapsible>
      <Accordion bind:value={accordionValue} items={accordionItems} />
    </section>

    <section class="card">
      <h2>Command &amp; ScrollArea</h2>
      <Command bind:value={commandValue} groups={commandGroups} />
      <Separator />
      <div class="scroll-wrap">
        <ScrollArea orientation="both" class="scroll-box">
          <div class="scroll-inner">
            {#each scrollRows as line (line)}
              <div class="scroll-row">{line}</div>
            {/each}
          </div>
        </ScrollArea>
      </div>
    </section>
  </main>
</div>

<style>
  .page {
    max-width: 74rem;
    margin-inline: auto;
    padding: var(--space-6) var(--space-5) var(--space-8);
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }

  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--space-4);
    padding-block-end: var(--space-4);
    border-block-end: 1px solid var(--border-subtle);

    h1 {
      font-size: 1.25rem;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
  }

  .topbar-controls {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .locale-picker {
    width: 7rem;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr));
    gap: var(--space-4);
    align-items: start;
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-5);
    border-radius: var(--radius-xl);
    border: 1px solid var(--border-subtle);
    background: var(--surface-elevated);

    h2 {
      font-size: var(--text-md);
      font-weight: 600;
    }
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  .stack {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
  }

  .inline-check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .sep-demo {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
    height: 1.25rem;
    font-size: var(--text-sm);
    color: var(--ink-secondary);
  }

  .context-zone {
    padding: var(--space-5);
    border-radius: var(--radius-md);
    border: 1px dashed var(--border-strong);
    background: var(--surface-subtle);
    color: var(--ink-secondary);
    font-size: var(--text-sm);
    text-align: center;
    user-select: none;
  }

  .scroll-wrap {
    height: 10rem;
    border-radius: var(--radius-md);
    border: 1px solid var(--border-subtle);
    background: var(--surface-subtle);
    overflow: hidden;
  }

  .scroll-wrap :global(.scroll-box) {
    height: 100%;
  }

  .scroll-inner {
    padding: var(--space-2) var(--space-3);
    min-width: 34rem;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .scroll-row {
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    color: var(--ink-secondary);
    white-space: nowrap;
  }

  .muted {
    color: var(--ink-secondary);
    font-size: var(--text-sm);
  }
</style>
