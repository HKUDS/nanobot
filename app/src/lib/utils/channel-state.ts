import { m } from '#lib/paraglide/messages.js'
import type {
  NanobotChannelInstanceInfo,
  NanobotFeatureInfo,
} from '#lib/types/channels.js'

const STATES: Record<string, () => string> = {
  running: m.channel_running,
  starting: m.channel_starting,
  failed: m.channel_failed,
}

type Running = NanobotFeatureInfo | NanobotChannelInstanceInfo

function idleState(channel: Running): string {
  if ('restart_pending' in channel && channel.restart_pending) {
    return m.channel_restart()
  }
  return channel.configured ? m.channel_ready() : m.channel_stopped()
}

/**
 * How a channel stands, in a word or two.
 */
export function channelState(channel: Running): string {
  const known = STATES[channel.runtime_status ?? '']
  return known?.() ?? idleState(channel)
}

export function isUsed(channel: NanobotFeatureInfo): boolean {
  const set = channel.instances?.some(({ configured }) => configured)
  return channel.enabled || channel.configured === true || set === true
}
