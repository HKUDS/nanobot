import { createContext } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'

import {
  fetchBootstrap,
  needsSecret,
  savedSecret,
  saveSecret,
  takeSecretFromLink,
} from '#lib/api/bootstrap.js'
import { Gateway } from '#lib/api/gateway.js'
import { fetchSettings } from '#lib/api/settings.js'
import { threadPath } from '#lib/api/thread.js'
import { fetchWorkspaces } from '#lib/api/workspaces.js'
import type { CliAppsPayload } from '#lib/types/apps.js'
import type { BootstrapResponse } from '#lib/types/bootstrap.js'
import type { McpPresetsPayload } from '#lib/types/mcp.js'
import type {
  RuntimeConfigValue,
  SettingsPayload,
} from '#lib/types/settings.js'
import type { WorkspacesPayload } from '#lib/types/workspaces.js'
import { messageOf } from '#lib/utils/guard.js'
import { lasting } from '#lib/utils/lasting.svelte.js'

import type { RunState } from '../../../../packages/client-core/client-run-ledger'
import type { ClientSubagentTasks } from '../../../../packages/client-core/client-subagent-tasks'
import { Automations } from './automations.svelte.js'
import { Backdrop } from './backdrop.svelte.js'
import { Catalog } from './catalog.svelte.js'
import { Channels } from './channels.svelte.js'
import { createCrews } from './crew.svelte.js'
import { Hosts } from './hosts.svelte.js'
import { LinkIndex } from './link-facts.js'
import { Post } from './post.svelte.js'
import { Thread } from './thread.svelte.js'
import { Topics } from './topics.svelte.js'
import { Updates } from './updates.svelte.js'

/**
 * Topics kept ready, so going back to one is immediate.
 */
const KEPT_THREADS = 10

/**
 * The gateway may answer calmly that something did not work.
 */
function check(result: { ok: boolean; message?: string } | undefined) {
  if (result && !result.ok) throw new Error(result.message)
}

/**
 * One gateway as the interface sees it.
 */
export class Host {
  readonly gateway: Gateway
  readonly topics: Topics
  readonly links: LinkIndex
  readonly catalog: Catalog
  readonly channels: Channels
  readonly post: Post
  readonly crews: ClientSubagentTasks
  readonly automations: Automations
  readonly backdrop: Backdrop
  readonly hosts: Hosts
  readonly updates: Updates
  status = $state('idle')
  bootstrap = $state.raw<BootstrapResponse>()
  settings = $state.raw<SettingsPayload>()
  restarting = $state(false)
  workspaces = $state.raw<WorkspacesPayload>()
  readonly #runs = new SvelteMap<string, RunState>()
  readonly #threads = new Map<string, Thread>()
  #renewal: ReturnType<typeof setTimeout> | undefined

  constructor(base: string, secret: string, bootstrap: BootstrapResponse) {
    this.gateway = new Gateway(base, secret, bootstrap)
    this.topics = new Topics(this.gateway)
    this.links = new LinkIndex(this.gateway.http)
    this.catalog = new Catalog(this.gateway.http)
    this.channels = new Channels(this.gateway, (news) => {
      this.takeRestart(news)
    })
    this.crews = createCrews(this.gateway)
    this.automations = new Automations(this.gateway)
    this.backdrop = new Backdrop(this.gateway)
    this.hosts = new Hosts(this.gateway)
    this.updates = new Updates(this.gateway)
    this.bootstrap = bootstrap
    this.gateway.status.on((status) => {
      this.status = status
      this.#comeBack(status)
    })
    this.gateway.running.on((chatId) => {
      this.#runs.set(chatId, this.gateway.runs.getSnapshot(chatId))
    })
    // Only now, so it hears of a run after it was noted above.
    this.post = new Post(this)
    this.gateway.renewed.on((body) => {
      this.bootstrap = body
      this.#renewLater()
    })
    this.gateway.news.on((event) => {
      if (event.event === 'runtime_model_updated') void this.loadSettings()
    })
  }

  readonly online = $derived(this.status === 'open')

  readonly capabilities = $derived(
    new Set(this.bootstrap?.terminal?.webui?.capabilities),
  )

  /**
   * Left out by a gateway that cannot look links up.
   */
  readonly lookAt = $derived(
    this.capabilities.has('webui.link-preview.v1')
      ? (url: string) => this.links.look(url)
      : undefined,
  )

  readonly models = $derived(this.settings?.model_presets ?? [])

  start() {
    this.gateway.connect()
    this.#renewLater()
    void this.topics.load()
    this.catalog.want()
    void this.loadSettings()
    void this.loadWorkspaces()
    this.updates.start()
  }

  stop() {
    clearTimeout(this.#renewal)
    this.updates.stop()
    for (const thread of this.#threads.values()) thread.dispose()
    this.gateway.close()
  }

  async loadSettings() {
    this.settings = await fetchSettings(this.gateway.http)
  }

  /**
   * Changes a setting. The gateway answers with how everything stands now.
   */
  async change(action: string, payload: Record<string, unknown> = {}) {
    const next = await this.gateway.mutate<SettingsPayload>(
      `settings.${action}`,
      payload,
    )
    this.settings = { ...this.settings, ...next }
  }

  /**
   * Things kept outside the settings may need a restart too.
   */
  takeRestart({
    requires_restart: needed,
  }: {
    requires_restart?: boolean
  }) {
    if (!this.settings || needed === undefined) return
    this.settings = { ...this.settings, requires_restart: needed }
  }

  /**
   * Keeps what a change to the servers answers with.
   */
  takeServers(payload: McpPresetsPayload) {
    this.catalog.servers.current = payload
    this.takeRestart(payload)
    check(payload.last_action)
    check(payload.hot_reload)
  }

  takeApps(payload: CliAppsPayload) {
    this.catalog.apps.current = payload
    check(payload.last_action)
  }

  setRuntime(path: string, value: RuntimeConfigValue): Promise<void> {
    return this.change('runtime_config.update', {
      values: { [path]: value },
    })
  }

  /**
   * Starts the gateway over. It says nothing once it is on its way, so what
   * counts is whether the connection comes back.
   */
  async restart() {
    this.restarting = true
    try {
      const chatId =
        this.topics.open.at(0)?.chatId ??
        (await this.gateway.createTemporaryChat())
      await this.gateway.command(chatId, '/restart')
    } catch (error) {
      if (!this.online) return
      this.restarting = false
      throw error
    }
  }

  #comeBack(status: string) {
    if (status !== 'open' || !this.settings) return
    this.restarting = false
    void this.loadSettings()
  }

  async loadWorkspaces() {
    this.workspaces = await fetchWorkspaces(this.gateway.http)
    this.topics.home = this.workspaces.default_scope.project_path
  }

  run(chatId: string): RunState {
    return this.#runs.get(chatId) ?? this.gateway.runs.getSnapshot(chatId)
  }

  /**
   * The conversation of a topic, read again only if it was not kept.
   */
  thread(chatId: string): Thread {
    const known = this.#threads.get(chatId)
    const thread = known ?? this.#openThread(chatId)
    // The one used last is the last to be dropped.
    this.#threads.delete(chatId)
    this.#threads.set(chatId, thread)
    this.#dropOld()
    return thread
  }

  forget(chatId: string) {
    this.#threads.get(chatId)?.dispose()
    this.#threads.delete(chatId)
  }

  /**
   * Of a private topic nothing is kept.
   */
  leave(chatId: string) {
    if (!this.gateway.isTemporary(chatId)) return
    this.gateway.discardTemporary(chatId)
    this.forget(chatId)
  }

  #openThread(chatId: string): Thread {
    const key = this.topics.byChat.get(chatId)?.key ?? `websocket:${chatId}`
    const thread = lasting(
      () => new Thread(this.gateway, chatId, threadPath(key)),
    )
    thread.open()
    return thread
  }

  #dropOld() {
    for (const [chatId, thread] of this.#threads) {
      if (this.#threads.size <= KEPT_THREADS) return
      if (this.run(chatId).active) continue
      thread.dispose()
      this.#threads.delete(chatId)
    }
  }

  #renewLater() {
    clearTimeout(this.#renewal)
    const seconds = this.gateway.bootstrap.expires_in ?? 300
    this.#renewal = setTimeout(
      () => {
        this.gateway.renew().catch(() => {
          this.#renewLater()
        })
      },
      Math.max(20, seconds * 0.7) * 1000,
    )
  }
}

type Entrance = 'starting' | 'locked' | 'unreachable' | 'open'

/**
 * The way in: finds the gateway, asks for the secret if it wants one, and
 * opens a host.
 */
export class Door {
  entrance = $state<Entrance>('starting')
  problem = $state<string>()
  refused = $state(false)
  host = $state.raw<Host>()

  constructor(readonly base = '') {}

  async open(typed?: string) {
    const linked = this.base ? '' : takeSecretFromLink()
    const secret = [typed, linked, savedSecret()].find(Boolean) ?? ''
    try {
      const body = await fetchBootstrap(this.base, secret)
      if (!this.base) saveSecret(secret)
      this.#enter(new Host(this.base, secret, body))
    } catch (error) {
      this.#refuse(error, typed !== undefined)
    }
  }

  #refuse(error: unknown, typed: boolean) {
    const locked = needsSecret(error)
    this.refused = locked && typed
    this.entrance = locked ? 'locked' : 'unreachable'
    this.problem = messageOf(error)
  }

  signOut() {
    saveSecret('')
    this.leave()
    this.entrance = 'locked'
  }

  leave() {
    this.host?.stop()
    this.host = undefined
  }

  #enter(host: Host) {
    this.leave()
    this.host = host
    this.entrance = 'open'
    this.refused = false
    host.start()
  }
}

export const [getHost, setHost] = createContext<() => Host>()
export const [getDoor, setDoor] = createContext<Door>()
