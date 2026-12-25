import { m } from '#lib/paraglide/messages.js'

const REASONS: Record<string, () => string> = {
  launcher_missing: m.sandbox_launcher_missing,
  path_not_absolute: m.sandbox_path_not_absolute,
  not_executable: m.sandbox_not_executable,
  path_unavailable: m.sandbox_path_unavailable,
  agent_writable: m.sandbox_agent_writable,
  unprotected_installation: m.sandbox_unprotected_installation,
  platform_unsupported: m.sandbox_platform_unsupported,
  probe_failed: m.sandbox_probe_failed,
  probe_timeout: m.sandbox_probe_timeout,
  start_failed: m.sandbox_start_failed,
}

/**
 * Why commands cannot be kept apart from the rest of the computer. The
 * settings and a failed command name the reasons alike, except that the
 * latter also says what it is about.
 */
export function sandboxReason(code: string): string | undefined {
  return REASONS[code.replace(/^sandbox_/, '')]?.()
}
