import type { BootstrapResponse } from '#lib/types/bootstrap.js'

import { ApiError } from './http.js'

const SECRET_KEY = 'nanobot-webui.bootstrap-secret'
const SECRET_PARAM = 'bootstrapSecret'

export function savedSecret(): string {
  try {
    return localStorage.getItem(SECRET_KEY) ?? ''
  } catch {
    return ''
  }
}

export function saveSecret(secret: string) {
  try {
    if (secret) localStorage.setItem(SECRET_KEY, secret)
    else localStorage.removeItem(SECRET_KEY)
  } catch {
    // Private windows may refuse. The secret then lasts for this page.
  }
}

/**
 * Takes the secret out of a link such as `/#/?bootstrapSecret=…`, and out
 * of the address bar with it.
 */
export function takeSecretFromLink(): string {
  const [path, query] = location.hash.split('?', 2)
  const params = new URLSearchParams(query)
  const secret = params.get(SECRET_PARAM)
  if (secret === null) return ''
  params.delete(SECRET_PARAM)
  const rest = params.size > 0 ? `${path}?${params}` : path
  const hash = rest === '#/' ? '' : rest
  history.replaceState(
    history.state,
    '',
    `${location.pathname}${location.search}${hash}`,
  )
  return secret.trim()
}

export async function fetchBootstrap(
  base: string,
  secret: string,
  signal?: AbortSignal,
): Promise<BootstrapResponse> {
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(`${base}/webui/bootstrap`, {
    credentials: 'same-origin',
    headers: secret ? { 'X-Nanobot-Auth': secret } : {},
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    throw new ApiError(response.status, `HTTP ${response.status}`)
  }
  return (await response.json()) as BootstrapResponse
}

export function needsSecret(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  )
}

/**
 * Where the socket is. Served by the gateway, that is this very page's
 * host: it is the one address known to be reachable from here. A
 * development server stands in front of the gateway, so there its own
 * address is used.
 */
export function socketUrl(body: BootstrapResponse, base: string): string {
  const url = new URL(body.ws_path, new URL(base || '/', location.href))
  if (import.meta.env.DEV && !base && body.ws_url) url.href = body.ws_url
  else url.protocol = url.protocol.replace('http', 'ws')
  url.searchParams.set('token', String(body.token))
  return url.href
}
