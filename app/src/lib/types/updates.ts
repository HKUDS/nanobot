export type UpdateChannel = 'stable' | 'preview'

export interface VersionCheck {
  installation_method?: string | null
  can_change_channel?: boolean
  releaseStatus?: {
    channel: UpdateChannel
    revision: number
    currentVersion: string
    state: string
  }
  updateAvailable: {
    currentVersion: string
    latestVersion: string
    releaseUrl?: string
    pypiUrl?: string
  } | null
}

export interface UpdatePlan {
  id: string
  host: string
  running_version: string
  target_version: string
  action: 'upgrade' | 'downgrade' | 'restart' | 'none'
  validity: string
  execution_blocked_reason: string | null
  automatic_recovery?: boolean
  guide?: {
    method: string
    update_command: string | null
    reason: string
  } | null
  profiles: { id: string; restart: boolean }[]
}

export interface UpdateReview {
  plan: UpdatePlan
  installation_allowed: boolean
  execution_available: boolean
}

export interface UpdateJob {
  id: string
  running_version: string
  target_version: string
  previous_version?: string
  recorded_phase: string
  recovery_active?: boolean
  service_restored?: boolean
  mutation_started: boolean
  execution_confirmation_id: string | null
  recovery_command?: string
}
