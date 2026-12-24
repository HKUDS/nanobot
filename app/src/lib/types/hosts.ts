export interface HostProfile {
  name: string
  /**
   * An alias from the SSH config, or `user@server`.
   */
  host: string
  port: number | null
  ssh_config: string
  identity_file: string
  config_path: string
  runtime_user: string
}

export interface SavedHost extends HostProfile {
  id: string
  connected: boolean
  connection_error?: string
  gateway_id?: string
  /**
   * It let this computer in by a command, and its access runs out.
   */
  paired?: boolean
  authorized_until?: number
  revoke_command?: string
}

export interface HostDirectory {
  available: boolean
  machine_name?: string
  profiles: SavedHost[]
}

export interface HostConnection {
  id: string
  name: string
  url: string
}

export interface HostLocation {
  config_path: string
  runtime_user: string
  service?: string
}

export interface HostInspection {
  hostname: string
  candidates: HostLocation[]
  incomplete: boolean
}

export interface HostFingerprint {
  fingerprint: string
  challenge: string
}

export interface HostDiscovery {
  hosts: { host: string; source: string; ssh_config: string }[]
}

export interface PairInvitation {
  id: string
  /**
   * In seconds.
   */
  expires: number
  command: string
}

export interface PairPreview {
  id: string
  host: string
  hostname: string
  fingerprint: string
  authorized_until: number
}
