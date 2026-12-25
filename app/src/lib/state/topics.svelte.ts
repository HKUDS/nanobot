import { SvelteMap } from 'svelte/reactivity'

import type { Gateway } from '#lib/api/gateway.js'
import {
  archiveSessions,
  deleteSession,
  fetchSidebar,
  isDialogueRow,
  listSessions,
  saveSidebar,
} from '#lib/api/sessions.js'
import { m } from '#lib/paraglide/messages.js'
import type { ActiveDialogueRow } from '#lib/types/sessions.js'
import type {
  Project,
  Topic,
  TopicGroup,
  TopicState,
} from '#lib/types/topic.js'
import type {
  SidebarStatePayload,
  WorkbenchTabState,
} from '#lib/types/workspaces.js'
import { messageOf } from '#lib/utils/guard.js'
import { fileName, samePath } from '#lib/utils/path.js'
import { timeOf } from '#lib/utils/time.js'

import type { ChatSummary } from '../../../../packages/client-core/sessions'

const NO_SIDEBAR: SidebarStatePayload = {
  schema_version: 1,
  pinned_keys: [],
  session_order: [],
  title_overrides: {},
  project_name_overrides: {},
  tags_by_key: {},
  collapsed_groups: {},
  workbench: { version: 1, tabs: {} },
  view: {
    density: 'comfortable',
    show_archived: false,
    sort: 'updated_desc',
  },
}

const RANK: Record<TopicState, number> = {
  stuck: 0,
  unread: 1,
  running: 2,
  queued: 3,
  idle: 4,
}

export interface PaneSet {
  others: readonly string[]
  /**
   * The part of the width each has, but for the last.
   */
  shares: readonly number[]
}

type SortMode = SidebarStatePayload['view']['sort']

const COMPARE: Record<SortMode, (a: Topic, b: Topic) => number> = {
  updated_desc: (a, b) => b.updatedAt - a.updatedAt,
  created_desc: (a, b) => b.createdAt - a.createdAt,
  title_asc: (a, b) => a.title.localeCompare(b.title),
  manual: () => 0,
}

function without<T>(record: Record<string, T>, key: string) {
  return Object.fromEntries(
    Object.entries(record).filter(([name]) => name !== key),
  )
}

function isStuck({ recoveryState: state }: ChatSummary): boolean {
  return state?.status === 'awaiting_user' || state?.status === 'failed'
}

/**
 * The gateway keeps a topic in one set of panes only, so it has to leave
 * the one it was in. A set ends when its first topic goes, or its last
 * other.
 */
function release(
  tab: WorkbenchTabState,
  taken: readonly string[],
): WorkbenchTabState | undefined {
  const [first = ''] = tab.paneKeys
  const paneKeys = tab.paneKeys.filter((key) => !taken.includes(key))
  if (taken.includes(first) || paneKeys.length < 2) return undefined
  if (paneKeys.length === tab.paneKeys.length) return tab
  return { ...tab, paneKeys, layoutPaneKeys: paneKeys, splitRatios: [] }
}

/**
 * Every topic on the gateway, with what the user has made of them: names,
 * pins, tags and order. All of that is stored on the gateway, so it is the
 * same in every window.
 */
export class Topics {
  loading = $state(true)
  problem = $state<string>()
  sidebar = $state.raw<SidebarStatePayload>(NO_SIDEBAR)
  /**
   * The folder used when no project was chosen.
   */
  home = $state('')
  #sessions = $state.raw<readonly ChatSummary[]>([])
  #rows = $state.raw<ReadonlyMap<string, ActiveDialogueRow>>(new Map())
  #automations = $state.raw<Readonly<Record<string, number>>>({})
  readonly #running = new SvelteMap<string, boolean>()
  /**
   * Made here a moment ago and maybe not yet in the gateway's list.
   */
  readonly #fresh = new Map<string, ChatSummary>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #saving = Promise.resolve()

  constructor(private readonly gateway: Gateway) {
    gateway.running.on((chatId) => {
      this.#running.set(chatId, gateway.runs.getSnapshot(chatId).active)
    })
    gateway.news.on((event) => {
      if (event.event === 'active_dialogues') this.#hear(event.rows)
      if (event.event === 'sidebar_state_updated') {
        this.sidebar = event.state
      }
      if (
        event.event === 'sessions_changed' ||
        event.event === 'session_updated'
      ) {
        this.refresh()
      }
    })
    gateway.status.on((status) => {
      if (status === 'open') this.#catchUp()
    })
  }

  readonly all = $derived.by(() => {
    const pinned = new Set(this.sidebar.pinned_keys)
    return this.#sessions
      .filter(({ parentSessionKey }) => !parentSessionKey)
      .map((session) => this.#topic(session, pinned.has(session.key)))
  })

  readonly byKey = $derived(
    new Map(this.all.map((topic) => [topic.key, topic])),
  )

  readonly byChat = $derived(
    new Map(this.all.map((topic) => [topic.chatId, topic])),
  )

  readonly open = $derived(
    this.all
      .filter(({ archived }) => !archived)
      .toSorted(COMPARE[this.sidebar.view.sort]),
  )

  readonly pinned = $derived(
    this.#ordered(this.open).filter((t) => t.pinned),
  )

  /**
   * What is going on, and what waits for the user.
   */
  readonly active = $derived(
    this.open
      .filter(({ state }) => state !== 'idle')
      .toSorted((a, b) => RANK[a.state] - RANK[b.state]),
  )

  readonly groups = $derived.by(() => {
    const groups = new Map<string, TopicGroup>()
    for (const topic of this.#ordered(this.open)) {
      if (topic.pinned) continue
      const { project } = topic
      const group = groups.get(project.id) ?? {
        project,
        topics: [],
        collapsed: this.sidebar.collapsed_groups[project.id] === true,
      }
      group.topics.push(topic)
      groups.set(project.id, group)
    }
    return [...groups.values()]
  })

  /**
   * What was touched last, but for what the lists above already show.
   */
  readonly recent = $derived(
    this.open
      .filter(({ state, pinned }) => state === 'idle' && !pinned)
      .toSorted(COMPARE.updated_desc),
  )

  /**
   * Every project with all its topics, always in the same order, so each is
   * found where it was.
   */
  readonly projects = $derived.by(() => {
    const all = Map.groupBy(this.open, ({ project }) => project.id)
    return [...all.values()]
      .flatMap(([first, ...rest]) =>
        first ? { project: first.project, topics: [first, ...rest] } : [],
      )
      .toSorted(
        ({ project: a }, { project: b }) =>
          Number(b.id === 'home') - Number(a.id === 'home') ||
          a.name.localeCompare(b.name),
      )
  })

  readonly tags = $derived(
    [...new Set(Object.values(this.sidebar.tags_by_key).flat())].toSorted(),
  )

  async load() {
    try {
      const [sidebar] = await Promise.all([
        fetchSidebar(this.gateway.http),
        this.#read(),
      ])
      this.sidebar = sidebar
      this.problem = undefined
    } catch (error) {
      this.problem = messageOf(error)
    } finally {
      this.loading = false
    }
    void this.#countAutomations()
  }

  /**
   * Reads the list again soon. News often comes in bursts.
   */
  refresh() {
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#read().catch((error: unknown) => {
        this.problem = messageOf(error)
      })
    }, 120)
  }

  find(id: string): Topic | undefined {
    return this.byChat.get(id) ?? this.byKey.get(id)
  }

  isRunning(chatId: string): boolean {
    return this.#running.get(chatId) === true
  }

  /**
   * Shows a topic from the moment it is made.
   */
  add(chatId: string, session: Partial<ChatSummary>) {
    const now = new Date().toISOString()
    const row: ChatSummary = {
      key: `websocket:${chatId}`,
      channel: 'websocket',
      chatId,
      createdAt: now,
      updatedAt: now,
      preview: '',
      ...session,
    }
    this.#fresh.set(row.key, row)
    this.#sessions = [
      row,
      ...this.#sessions.filter(({ key }) => key !== row.key),
    ]
  }

  view(key: string) {
    this.gateway.write({
      type: 'update_active_dialogue',
      key,
      viewed: true,
      unread: false,
    })
  }

  rename(key: string, title: string): Promise<void> {
    const old = this.sidebar.title_overrides
    return this.save({
      title_overrides: title.trim()
        ? { ...old, [key]: title.trim() }
        : without(old, key),
    })
  }

  renameProject(id: string, name: string): Promise<void> {
    const old = this.sidebar.project_name_overrides
    return this.save({
      project_name_overrides: name.trim()
        ? { ...old, [id]: name.trim() }
        : without(old, id),
    })
  }

  async pin(keys: readonly string[], pinned: boolean) {
    const others = this.sidebar.pinned_keys.filter(
      (key) => !keys.includes(key),
    )
    for (const key of keys) {
      this.gateway.write({ type: 'update_active_dialogue', key, pinned })
    }
    await this.save({ pinned_keys: pinned ? [...keys, ...others] : others })
  }

  /**
   * Gives each topic exactly these tags.
   */
  tag(tags: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const all = { ...this.sidebar.tags_by_key, ...Object.fromEntries(tags) }
    return this.save({
      tags_by_key: Object.fromEntries(
        Object.entries(all)
          .filter(([, list]) => list.length > 0)
          .map(([key, list]) => [key, [...list]]),
      ),
    })
  }

  collapse(id: string, collapsed: boolean): Promise<void> {
    return this.save({
      collapsed_groups: {
        ...this.sidebar.collapsed_groups,
        [id]: collapsed,
      },
    })
  }

  sortBy(sort: SortMode): Promise<void> {
    return this.save({ view: { ...this.sidebar.view, sort } })
  }

  /**
   * Puts a topic before another. Moving one by hand ends any other order.
   */
  move(key: string, before: string | null): Promise<void> {
    const order = this.#ordered(this.open)
      .map((topic) => topic.key)
      .filter((item) => item !== key)
    const index = before === null ? -1 : order.indexOf(before)
    order.splice(index < 0 ? order.length : index, 0, key)
    return this.save({
      session_order: order,
      view: { ...this.sidebar.view, sort: 'manual' },
    })
  }

  /**
   * The topics kept beside this one, and how the width is shared.
   */
  beside(chatId: string): PaneSet {
    const { paneKeys = [], splitRatios = [] } = this.#tabOf(chatId) ?? {}
    const others = paneKeys
      .slice(1)
      .flatMap((key) => this.byKey.get(key)?.chatId ?? [])
    return { others, shares: splitRatios }
  }

  #tabOf(chatId: string): Partial<WorkbenchTabState> | undefined {
    const topic = this.byChat.get(chatId)
    return Object.values(this.sidebar.workbench.tabs).find(
      ({ paneKeys }) => topic && paneKeys[0] === topic.key,
    )
  }

  setBeside(chatId: string, others: readonly string[], shares?: number[]) {
    const keyOf = (id: string) => this.byChat.get(id)?.key ?? []
    const [key, ...rest] = [chatId, ...others].flatMap(keyOf)
    if (!key) return Promise.resolve()
    const paneKeys = [key, ...rest]
    const kept = Object.entries(this.sidebar.workbench.tabs).flatMap(
      ([id, tab]) => {
        const left = release(tab, paneKeys)
        return left ? [[id, left] as const] : []
      },
    )
    const tab: WorkbenchTabState = {
      explicit: true,
      title: null,
      paneKeys,
      layoutPaneKeys: paneKeys,
      layout: 'columns',
      splitRatios: shares ?? [],
    }
    const own = rest.length > 0 ? [[`tab:${key}`, tab] as const] : []
    return this.save({
      workbench: {
        version: 1,
        tabs: Object.fromEntries([...kept, ...own]),
      },
    })
  }

  async archive(keys: readonly string[], archived: boolean) {
    await archiveSessions(this.gateway, keys, archived)
    await this.#read()
  }

  /**
   * Deletes a topic. Automations bound to it stop that until the user has
   * agreed to lose them too, and are handed back to ask about.
   */
  async delete(key: string, confirmed: readonly string[] = []) {
    const result = await deleteSession(this.gateway, key, confirmed)
    if (result.blocked_by_automations) return result.automations ?? []
    this.#fresh.delete(key)
    this.#sessions = this.#sessions.filter((row) => row.key !== key)
    return []
  }

  /**
   * Changes are shown at once and stored one after the other.
   */
  save(change: Partial<SidebarStatePayload>): Promise<void> {
    this.sidebar = { ...this.sidebar, ...change }
    const saving = this.#saving.then(async () => {
      this.sidebar = await saveSidebar(this.gateway, this.sidebar)
    })
    // A failed change must not hold back the next one.
    this.#saving = saving.catch(() => this.load())
    return saving
  }

  #catchUp() {
    this.gateway.write({ type: 'get_active_dialogues' })
    if (!this.loading) this.refresh()
  }

  #hear(rows: readonly ActiveDialogueRow[]) {
    this.#rows = new Map(
      rows.filter(isDialogueRow).map((row) => [row.key, row]),
    )
  }

  async #read() {
    const rows = await listSessions(this.gateway.http)
    for (const { key } of rows) this.#fresh.delete(key)
    this.#sessions = [...this.#fresh.values(), ...rows]
  }

  async #countAutomations() {
    try {
      const { counts } = await this.gateway.http.json<{
        counts: Record<string, number>
      }>('/api/webui/automations/counts')
      this.#automations = counts
    } catch {
      // Only a small mark in the list depends on it.
    }
  }

  #ordered(topics: readonly Topic[]): readonly Topic[] {
    if (this.sidebar.view.sort !== 'manual') return topics
    const place = new Map(
      this.sidebar.session_order.map((key, index) => [key, index]),
    )
    return topics.toSorted(
      (a, b) => (place.get(a.key) ?? -1) - (place.get(b.key) ?? -1),
    )
  }

  #topic(session: ChatSummary, pinned: boolean): Topic {
    const { key, chatId, preview } = session
    return {
      key,
      chatId,
      title: this.#title(session),
      preview,
      state: this.#state(session),
      project: this.#project(session),
      pinned,
      archived: session.archived === true,
      tags: this.sidebar.tags_by_key[key] ?? [],
      updatedAt: timeOf(session.updatedAt),
      createdAt: timeOf(session.createdAt),
      automations: this.#automations[key] ?? 0,
      session,
    }
  }

  #title({ key, title, preview }: ChatSummary): string {
    return (
      [this.sidebar.title_overrides[key], title, preview].find(Boolean) ??
      m.topic_untitled()
    )
  }

  #state(session: ChatSummary): TopicState {
    const row = this.#rows.get(session.key)
    const states = {
      stuck: isStuck(session),
      running: this.#isBusy(session),
      queued: row?.queued,
      unread: row?.unread,
    }
    const names = ['stuck', 'running', 'queued', 'unread'] as const
    return names.find((name) => states[name]) ?? 'idle'
  }

  #isBusy({ chatId, key, runStartedAt }: ChatSummary): boolean {
    const known = this.#running.get(chatId)
    if (known !== undefined) return known
    return this.#rows.get(key)?.running ?? typeof runStartedAt === 'number'
  }

  #project({ kind, channel, workspaceScope }: ChatSummary): Project {
    if (kind === 'channel') {
      return { id: `channel:${channel}`, name: channel, channel }
    }
    const path = workspaceScope?.project_path ?? this.home
    const { id, name } = this.#folder(path)
    const own = this.sidebar.project_name_overrides[id]
    return { id, path, name: own ?? name }
  }

  #folder(path: string) {
    return !path || samePath(path, this.home)
      ? { id: 'home', name: m.project_home() }
      : { id: path, name: fileName(path) }
  }
}
