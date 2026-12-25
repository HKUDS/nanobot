import { SvelteSet } from 'svelte/reactivity'

import {
  actOnAutomation,
  type AutomationAction,
  fetchAutomations,
  moveAutomation,
  updateAutomation,
} from '#lib/api/automations.js'
import type { Gateway } from '#lib/api/gateway.js'
import type {
  AutomationChatUpdate,
  AutomationsPayload,
  AutomationUpdatePayload,
  SessionAutomationJob,
} from '#lib/types/automations.js'

import { Shelf } from './shelf.svelte.js'

/**
 * What runs by itself, for every topic.
 */
export class Automations {
  readonly #shelf: Shelf<AutomationsPayload>
  /**
   * Deleted by the user, who can still change their mind.
   */
  readonly #hidden = new SvelteSet<string>()

  constructor(private readonly gateway: Gateway) {
    this.#shelf = new Shelf(() => fetchAutomations(gateway.http))
  }

  readonly jobs = $derived.by<readonly SessionAutomationJob[]>(() =>
    (this.#shelf.current?.jobs ?? []).filter(
      ({ id }) => !this.#hidden.has(id),
    ),
  )

  get known(): boolean {
    return this.#shelf.current !== undefined
  }

  load(): Promise<void> {
    return this.#shelf.load()
  }

  of(sessionKey: string): SessionAutomationJob[] {
    return this.jobs.filter(
      ({ origin }) => origin?.session_key === sessionKey,
    )
  }

  hide(id: string, hidden: boolean) {
    if (hidden) this.#hidden.add(id)
    else this.#hidden.delete(id)
  }

  async act(action: AutomationAction, id: string) {
    this.#shelf.current = await actOnAutomation(this.gateway, action, id)
  }

  async update(id: string, values: AutomationUpdatePayload) {
    this.#shelf.current = await updateAutomation(this.gateway, id, values)
  }

  async move(id: string, values: AutomationChatUpdate) {
    this.#shelf.current = await moveAutomation(this.gateway, id, values)
  }
}
