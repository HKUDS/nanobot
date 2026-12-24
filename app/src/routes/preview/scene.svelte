<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import Ellipsis from '@lucide/svelte/icons/ellipsis'
  import FolderOpen from '@lucide/svelte/icons/folder-open'
  import Image from '@lucide/svelte/icons/image'
  import Paperclip from '@lucide/svelte/icons/paperclip'
  import Pencil from '@lucide/svelte/icons/pencil'
  import Plus from '@lucide/svelte/icons/plus'
  import { onDestroy, onMount, tick } from 'svelte'
  import { expoOut } from 'svelte/easing'
  import { prefersReducedMotion } from 'svelte/motion'
  import type { TransitionConfig } from 'svelte/transition'

  import Console from '#lib/components/agent/console.svelte'
  import Failure from '#lib/components/agent/failure.svelte'
  import Listing from '#lib/components/agent/listing.svelte'
  import Picture from '#lib/components/agent/picture.svelte'
  import Prose from '#lib/components/agent/prose.svelte'
  import Subtasks from '#lib/components/agent/subtasks.svelte'
  import Trace from '#lib/components/agent/trace.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import Meter from '#lib/components/ui/meter.svelte'
  import type {
    Activity,
    Picture as PictureData,
    Subtask,
    TraceStep,
  } from '#lib/types/agent.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { formatDuration } from '#lib/utils/duration.js'

  import type {
    Beat,
    Block,
    Choice,
    Scenario,
    Script,
    SubtaskPlan,
    Turn,
  } from './script.js'

  interface Props {
    /**
     * Read once. Use a new scene for another scenario.
     */
    scenario: Scenario
    autoplay?: boolean
  }

  let { scenario, autoplay = false }: Props = $props()

  type BeatOf<T extends Beat['type']> = Extract<Beat, { type: T }>

  const TICK_MS = 100

  // svelte-ignore state_referenced_locally
  const { before, script: opening } = scenario

  let turns = $state<Turn[]>([...before])
  let activity = $state<Activity>('idle')
  let status = $state('')
  let choices = $state.raw<readonly Choice[]>([])
  // svelte-ignore state_referenced_locally
  let draft = $state(scenario.draft)
  // svelte-ignore state_referenced_locally
  let attachments = $state.raw<readonly PictureData[]>(
    scenario.attachments ?? [],
  )
  let attempt = $state<string>()
  let model = $state('Sonnet')
  let context = $state(0.38)
  let run = 0
  let thread: HTMLElement
  let field = $state<HTMLTextAreaElement>()

  const busy = $derived(activity !== 'idle')
  const fact = $derived(attempt ?? formatDuration(turns.at(-1)?.ms ?? 0))

  const attachItems: readonly MenuEntry[] = [
    { id: 'file', label: 'Attach file', icon: Paperclip, onSelect: noop },
    { id: 'image', label: 'Add image', icon: Image, onSelect: noop },
    {
      id: 'folder',
      label: 'Choose project',
      icon: FolderOpen,
      shortcut: '⌘O',
      onSelect: noop,
    },
  ]
  const topicItems: readonly MenuEntry[] = [
    { id: 'rename', label: 'Rename', icon: Pencil, onSelect: noop },
    {
      id: 'project',
      label: 'Change project',
      icon: FolderOpen,
      onSelect: noop,
    },
  ]
  const modelItems: readonly MenuEntry[] = [
    { type: 'label', id: 'heading', label: 'Model for this topic' },
    ...['Sonnet', 'Opus', 'Qwen Local'].map((name) => ({
      id: name,
      label: name,
      onSelect: () => {
        model = name
      },
    })),
  ]

  function noop() {
    // The scene only demonstrates how things look and move.
  }

  /**
   * Waits, and says whether this run is still the one on stage.
   */
  async function pause(ms: number, owner: number): Promise<boolean> {
    await new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
    const turn = turns.at(-1)
    if (owner !== run || !turn) return false
    turn.ms = (turn.ms ?? 0) + ms
    return true
  }

  function toEnd() {
    thread.scrollTo({
      top: thread.scrollHeight,
      behavior: prefersReducedMotion.current ? 'instant' : 'smooth',
    })
  }

  /**
   * Adds a block and hands back its live copy.
   */
  async function show<T extends Block>(turn: Turn, block: T): Promise<T> {
    const live = $state(block)
    turn.blocks.push(live)
    await tick()
    toEnd()
    return live
  }

  async function playStep(
    turn: Turn,
    beat: BeatOf<'step'>,
    owner: number,
  ): Promise<boolean> {
    const step = $state<TraceStep>({
      ...beat.step,
      ms: 0,
      state: 'running',
    })
    turn.steps.push(step)
    ;({ activity } = beat)
    status = beat.now
    while (step.ms < beat.step.ms) {
      // Time passes in order.
      // oxlint-disable-next-line no-await-in-loop
      if (!(await pause(TICK_MS, owner))) return false
      step.ms += TICK_MS
    }
    step.state = beat.fails ? 'failed' : 'done'
    return true
  }

  async function playText(
    turn: Turn,
    beat: BeatOf<'text'>,
    owner: number,
  ): Promise<boolean> {
    const block = await show(turn, {
      type: 'text' as const,
      words: [] as string[],
    })
    activity = 'working'
    status = 'Writing'
    for (const word of beat.text.split(' ')) {
      // oxlint-disable-next-line no-await-in-loop
      if (!(await pause(38, owner))) return false
      block.words.push(word)
      toEnd()
    }
    return true
  }

  async function playRetry(
    _turn: Turn,
    beat: BeatOf<'retry'>,
    owner: number,
  ): Promise<boolean> {
    activity = 'waiting'
    attempt = `${beat.attempt} of ${beat.attempts}`
    for (let left = beat.seconds; left > 0; left -= 1) {
      status = `${beat.reason}. Trying again in ${left}s`
      // oxlint-disable-next-line no-await-in-loop
      if (!(await pause(1000, owner))) return false
    }
    attempt = undefined
    status = 'Trying again'
    return pause(500, owner)
  }

  function isRunning(task: Subtask): boolean {
    return task.state === 'running'
  }

  /**
   * Starts the next one if there is room, then moves all that are running.
   */
  function advance(
    tasks: Subtask[],
    plans: readonly SubtaskPlan[],
    atOnce: number,
  ) {
    const planned = new Map(plans.map((plan) => [plan.id, plan]))
    const next = tasks.find((task) => task.state === 'queued')
    if (next && tasks.filter(isRunning).length < atOnce) {
      next.state = 'running'
      next.note = planned.get(next.id)?.doing
    }
    for (const task of tasks.filter(isRunning)) {
      work(task, planned.get(task.id))
    }
  }

  function work(task: Subtask, plan?: SubtaskPlan) {
    task.ms += TICK_MS
    if (!plan || task.ms < plan.ms) return
    task.state = plan.ends
    task.note = plan.result
  }

  function isActive(task: Subtask): boolean {
    return task.state === 'queued' || task.state === 'running'
  }

  async function playSubtasks(
    turn: Turn,
    beat: BeatOf<'subtasks'>,
    owner: number,
  ): Promise<boolean> {
    const { tasks } = await show(turn, {
      type: 'subtasks' as const,
      tasks: beat.plans.map(({ id, title }): Subtask => ({
        id,
        title,
        state: 'queued',
        ms: 0,
      })),
    })
    activity = 'working'
    while (tasks.some(isActive)) {
      status = `Waiting for ${tasks.filter(isActive).length} subagents`
      // oxlint-disable-next-line no-await-in-loop
      if (!(await pause(TICK_MS, owner))) return false
      advance(tasks, beat.plans, beat.atOnce)
    }
    return true
  }

  async function playPicture(
    turn: Turn,
    beat: BeatOf<'picture'>,
    owner: number,
  ): Promise<boolean> {
    const { src, ...rest } = beat.picture
    activity = 'working'
    status = beat.now
    const { pictures } = await show(turn, {
      type: 'pictures' as const,
      pictures: [rest as PictureData],
    })
    if (!(await pause(beat.ms, owner))) return false
    pictures[0] = { ...rest, src }
    return true
  }

  async function playBlock(
    turn: Turn,
    beat: Exclude<Beat, BeatOf<'step' | 'retry'>>,
    owner: number,
  ): Promise<boolean> {
    if (beat.type === 'text') return playText(turn, beat, owner)
    if (beat.type === 'subtasks') return playSubtasks(turn, beat, owner)
    if (beat.type === 'picture') return playPicture(turn, beat, owner)
    await show(turn, beat)
    return true
  }

  async function playBeat(
    turn: Turn,
    beat: Beat,
    owner: number,
  ): Promise<boolean> {
    if (beat.type === 'step') return playStep(turn, beat, owner)
    if (beat.type === 'retry') return playRetry(turn, beat, owner)
    return playBlock(turn, beat, owner)
  }

  function settle(turn: Turn, script: Script) {
    choices = script.choices ?? []
    turn.summary = script.summary
    turn.failed = script.failed
    turn.done = true
    activity = 'idle'
    context += 0.05
  }

  async function play(turn: Turn, script: Script, owner: number) {
    for (const beat of script.beats) {
      // oxlint-disable-next-line no-await-in-loop
      if (!(await playBeat(turn, beat, owner))) return
    }
    settle(turn, script)
    await tick()
    toEnd()
  }

  async function begin(prompt: string, script: Script) {
    run += 1
    const turn = $state<Turn>({
      id: run,
      time: clock(),
      prompt,
      attachments,
      ms: 0,
      steps: [],
      summary: '',
      blocks: [],
      open: false,
      done: false,
    })
    turns.push(turn)
    draft = ''
    attachments = []
    choices = []
    activity = 'thinking'
    await tick()
    toEnd()
    await play(turn, script, run)
  }

  function choose(label: string) {
    const choice = choices.find((other) => other.label === label)
    if (choice) begin(label, choice.next)
  }

  function send() {
    if (busy) return
    begin(draft.trim(), opening)
  }

  /**
   * The console says what is happening now; the thread, what has happened.
   */
  function soFar({ steps }: Turn): string {
    if (steps.length === 0) return 'Just started'
    return steps.length === 1
      ? '1 step so far'
      : `${steps.length} steps so far`
  }

  function clock(): string {
    return new Date().toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    })
  }

  function cancel(task: Subtask) {
    task.state = 'cancelled'
    task.note = undefined
  }

  /**
   * Leaves only what is true once nothing runs any more.
   */
  function close(block: Block): boolean {
    if (block.type === 'subtasks') {
      block.tasks.filter(isActive).forEach(cancel)
    }
    return (
      block.type !== 'pictures' || block.pictures.every(({ src }) => src)
    )
  }

  function stop() {
    run += 1
    activity = 'idle'
    attempt = undefined
    const turn = turns.at(-1)
    if (!turn) return
    turn.summary = 'Stopped'
    turn.done = true
    turn.blocks = turn.blocks.filter(close)
    for (const step of turn.steps) {
      if (step.state === 'running') step.state = 'done'
    }
  }

  /**
   * The words you typed rise out of the console and become the heading.
   */
  function riseFromConsole(node: Element): TransitionConfig {
    if (!field) return { duration: 0 }
    const from = field.getBoundingClientRect()
    const to = node.getBoundingClientRect()
    const x = from.left - to.left
    const y = from.top - to.top
    return {
      duration: prefersReducedMotion.current ? 0 : 460,
      easing: expoOut,
      css: (_, u) => `translate: ${x * u}px ${y * u}px;`,
    }
  }

  onMount(() => {
    // Long enough to read what is about to be sent.
    const timer = autoplay ? setTimeout(send, 1200) : undefined
    return () => clearTimeout(timer)
  })

  onDestroy(() => {
    run += 1
  })
</script>

<div class="scene">
  <header class="topic">
    <h2>{scenario.topic}</h2>
    <span class="ui-fact project">{scenario.project}</span>
    <DropdownMenu items={topicItems} align="end">
      {#snippet trigger(props)}
        <Button {...props} variant="ghost" icon aria-label="Topic options">
          <Ellipsis size={16} aria-hidden="true" />
        </Button>
      {/snippet}
    </DropdownMenu>
  </header>

  <div class="thread" bind:this={thread}>
    {#each turns as turn (turn.id)}
      <article class="turn">
        <header class="prompt ui-margin">
          <time class="ui-fact">{turn.time}</time>
          <h3 in:riseFromConsole>{turn.prompt}</h3>
        </header>
        {#if turn.attachments?.length}
          <div class="given">
            {#each turn.attachments as attachment (attachment.name)}
              <Picture picture={attachment} compact />
            {/each}
          </div>
        {/if}
        <Trace
          steps={turn.steps}
          summary={turn.done ? turn.summary : soFar(turn)}
          ms={turn.ms}
          failed={turn.failed}
          bind:open={turn.open}
        />
        {#each turn.blocks as block, index (index)}
          {#if block.type === 'text'}
            <div class="said">
              <Prose words={block.words} live={!turn.done} />
            </div>
          {:else if block.type === 'listing'}
            <div class="shown"><Listing {...block.listing} /></div>
          {:else if block.type === 'failure'}
            <div class="shown"><Failure {...block.failure} /></div>
          {:else if block.type === 'subtasks'}
            <div class="shown">
              <Subtasks
                tasks={block.tasks}
                onStop={turn.done ? undefined : cancel}
              />
            </div>
          {:else}
            <div class="shown given">
              {#each block.pictures as picture (picture.name)}
                <Picture {picture} />
              {/each}
            </div>
          {/if}
        {/each}
      </article>
    {/each}
  </div>

  <div class="dock">
    <Console
      bind:draft
      bind:field
      {activity}
      {status}
      choices={choices.map(({ label }) => label)}
      {attachments}
      fact={busy ? fact : undefined}
      placeholder={
        choices.length > 0
          ? 'Or say something else'
          : 'Ask nanobot anything'
      }
      label="Message"
      onSend={send}
      onStop={stop}
      onChoose={choose}
      onDetach={(gone) => {
        attachments = attachments.filter((other) => other !== gone)
      }}
    >
      {#snippet tools()}
        <DropdownMenu items={attachItems} side="top" align="start">
          {#snippet trigger(props)}
            <Button {...props} variant="ghost" icon aria-label="Add">
              <Plus size={16} aria-hidden="true" />
            </Button>
          {/snippet}
        </DropdownMenu>
        <DropdownMenu items={modelItems} side="top" align="start">
          {#snippet trigger(props)}
            <Button {...props} variant="ghost">
              {model}
              <ChevronDown size={14} aria-hidden="true" />
            </Button>
          {/snippet}
        </DropdownMenu>
        <span class="context">
          <Meter value={context} label="Context used" />
          <span class="ui-fact">{Math.round(context * 100)}%</span>
        </span>
      {/snippet}
    </Console>
  </div>
</div>

<style>
  .scene {
    position: relative;
    display: flex;
    flex-direction: column;
    height: min(46rem, 86dvh);
    overflow: hidden;
    border-radius: var(--radius-xl);
    background: var(--plane);
    box-shadow: var(--lift-2);
  }

  .topic {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    height: calc(2.75rem + 1px);
    padding-inline: var(--space-5) var(--space-2);
    font-size: var(--text-sm);
    border-block-end: 1px solid var(--line);

    h2 {
      font-size: inherit;
      font-weight: 600;
    }
  }

  .project {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .thread {
    flex: 1;
    min-height: 0;
    padding: 0 var(--space-5) 11rem;
    overflow-y: auto;
    scrollbar-width: none;
  }

  .turn {
    max-width: 46rem;
    margin-inline: auto;
    padding-block-end: var(--space-8);
  }

  /* What you asked stays in view for as long as its answer does. */
  .prompt {
    position: sticky;
    inset-block-start: 0;
    z-index: 1;
    align-items: baseline;
    padding-block: var(--space-5) var(--space-3);
    background: linear-gradient(
      var(--plane) calc(100% - 0.75rem),
      transparent
    );

    h3 {
      font-size: var(--text-lg);
      font-weight: 650;
      line-height: var(--line-lg);
      letter-spacing: -0.014em;
      text-wrap: pretty;
    }
  }

  .said {
    margin-inline-start: var(--margin);
    padding-block: var(--space-2);
  }

  .given {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-inline-start: var(--margin);
    padding-block: 0 var(--space-2);
  }

  .shown {
    padding-block: var(--space-2) var(--space-3);
    animation: arrive var(--time-move) var(--glide);
  }

  @keyframes arrive {
    from {
      opacity: 0;
      translate: 0 0.25rem;
    }
  }

  .dock {
    position: absolute;
    inset-inline: var(--space-3);
    inset-block-end: var(--space-3);
    z-index: 2;
    max-width: 46rem;
    margin-inline: auto;
  }

  .context {
    display: inline-flex;
    flex: 1;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-2);
    min-width: 0;
    padding-inline-end: var(--space-2);
  }

  @media (width < 40rem) {
    .thread {
      padding-inline: var(--space-3);
    }

    .topic {
      padding-inline-start: var(--space-4);
    }
  }
</style>
