import type { Gateway } from '#lib/api/gateway.js'
import { ApiError } from '#lib/api/http.js'
import { checkVersion, UpdatesApi } from '#lib/api/updates.js'
import type {
  UpdateJob,
  UpdateReview,
  VersionCheck,
} from '#lib/types/updates.js'
import { messageOf } from '#lib/utils/guard.js'
import { recall, remember } from '#lib/utils/storage.js'

import { Shelf } from './shelf.svelte.js'

/**
 * Where an update stands, as far as the user is concerned.
 */
export type UpdateState =
  | 'checking'
  | 'confirm'
  | 'guide'
  | 'blocked'
  | 'preparing'
  | 'installing'
  | 'working'
  | 'reconnecting'
  | 'done'
  | 'restored'
  | 'failed_early'
  | 'failed_late'
  | 'problem'

const EVERY = 1500
const KEY = 'update'
const HIDDEN = 'update-hidden'

const FAILED = new Set([
  'preparation_failed',
  'handoff_failed',
  'restart_failed',
  'failed',
  'cancelled',
])

const PHASES: Record<string, UpdateState> = {
  preparation_requested: 'preparing',
  preparing: 'preparing',
  installing: 'installing',
  succeeded: 'reconnecting',
  restarting: 'reconnecting',
}

function isOver({ recorded_phase: phase, ...job }: UpdateJob) {
  return !job.recovery_active && FAILED.has(phase)
}

function endOf(job: UpdateJob): UpdateState | undefined {
  const runs = (version?: string) => job.running_version === version
  if (job.service_restored && runs(job.previous_version)) return 'restored'
  if (job.recorded_phase !== 'succeeded') return undefined
  return runs(job.target_version) ? 'done' : undefined
}

function stateOf(job: UpdateJob): UpdateState {
  const end = endOf(job)
  if (end) return end
  if (isOver(job)) {
    return job.mutation_started ? 'failed_late' : 'failed_early'
  }
  return PHASES[job.recorded_phase] ?? 'working'
}

function reviewed({ plan, ...allowed }: UpdateReview): UpdateState {
  const free = allowed.installation_allowed && allowed.execution_available
  if (free && !plan.execution_blocked_reason) return 'confirm'
  return plan.guide ? 'guide' : 'blocked'
}

/**
 * Asking again does not help with these.
 */
function isFinal(error: unknown): boolean {
  return error instanceof ApiError && [403, 404, 409].includes(error.status)
}

export class Updates {
  readonly api: UpdatesApi
  readonly shelf: Shelf<VersionCheck>
  open = $state(false)
  review = $state.raw<UpdateReview>()
  job = $state.raw<UpdateJob>()
  problem = $state('')
  /**
   * The gateway is away. It restarts on the way.
   */
  away = $state(false)
  #hidden = $state(recall(HIDDEN, { version: '' }).version)
  #timer: ReturnType<typeof setTimeout> | undefined
  /**
   * The one the user said yes to. Only that one goes on by itself.
   */
  #agreed: string | undefined

  constructor(gateway: Gateway) {
    this.api = new UpdatesApi(gateway)
    this.shelf = new Shelf(() => checkVersion(gateway.http))
  }

  readonly available = $derived.by(
    () => this.shelf.current?.updateAvailable?.latestVersion,
  )

  /**
   * Worth mentioning without being asked.
   */
  readonly news = $derived(
    this.available !== undefined && this.available !== this.#hidden,
  )

  readonly state = $derived.by<UpdateState>(() => {
    if (this.problem) return 'problem'
    if (this.job) return this.away ? 'reconnecting' : stateOf(this.job)
    return this.review ? reviewed(this.review) : 'checking'
  })

  /**
   * One may have been under way when the page was loaded again.
   */
  start() {
    void this.shelf.load()
    const { id } = recall(KEY, { id: '' })
    if (id) void this.#follow(id)
  }

  stop() {
    clearTimeout(this.#timer)
  }

  hide() {
    this.#hidden = this.available ?? ''
    remember(HIDDEN, { version: this.#hidden })
  }

  /**
   * Looks at what an update would do, before anything is done.
   */
  async begin() {
    this.open = true
    this.problem = ''
    const old = this.job
    if (old && !isOver(old)) return
    this.review = undefined
    this.job = undefined
    try {
      if (old) await this.api.settle(old.id)
      this.#keep('')
      this.review = await this.api.plan()
    } catch (error) {
      this.problem = messageOf(error)
    }
  }

  async confirm() {
    const id = this.review?.plan.id
    if (!id) return
    this.#agreed = id
    this.#keep(id)
    try {
      const { job } = await this.api.prepare(id)
      this.job = job
    } catch {
      // It may have been heard all the same, so look.
    }
    await this.#follow(id)
  }

  #keep(id: string) {
    remember(KEY, { id })
  }

  async #follow(id: string) {
    clearTimeout(this.#timer)
    try {
      await this.#look(id)
      this.away = false
    } catch (error) {
      if (isFinal(error)) {
        this.#lose(error)
        return
      }
      this.away = true
    }
    if (this.job && this.#ended(this.job)) return
    this.#timer = setTimeout(() => void this.#follow(id), EVERY)
  }

  async #look(id: string) {
    const { job } = await this.api.job(id)
    this.job = job
    if (job.recorded_phase === 'ready') await this.#execute(job)
  }

  /**
   * Nobody knows of it any more. That only matters to who was watching.
   */
  #lose(error: unknown) {
    this.#keep('')
    this.problem = this.job ? messageOf(error) : ''
  }

  #ended(job: UpdateJob): boolean {
    if (!endOf(job) && !isOver(job)) return false
    this.#keep('')
    this.open = true
    return true
  }

  async #execute({ id, execution_confirmation_id: sent }: UpdateJob) {
    if (sent || this.#agreed !== id) return
    this.#agreed = undefined
    const { job } = await this.api.execute(id)
    this.job = job
  }
}
