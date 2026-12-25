import { isRecord } from '#lib/utils/guard.js'

const TIMEOUT_MS = 20_000

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

interface Options {
  body?: unknown
  headers?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
}

type Query = Record<string, string | number | boolean | null | undefined>

/**
 * Builds a path with only the parameters that have a value.
 */
export function withQuery(path: string, query: Query): string {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(name, String(value))
    }
  }
  const text = params.toString()
  return text ? `${path}?${text}` : path
}

/**
 * A blob carries its own type, so the headers are left to the caller.
 */
function post(body: unknown): RequestInit {
  const type = 'application/json'
  return {
    method: 'POST',
    body: new Blob([JSON.stringify(body)], { type }),
  }
}

function explain(text: string): string {
  try {
    const body: unknown = JSON.parse(text)
    if (isRecord(body) && typeof body.error === 'string') return body.error
  } catch {
    // Not JSON, so the body is the explanation.
  }
  return text
}

async function failure(response: Response): Promise<ApiError> {
  const text = explain((await response.text()).trim())
  return new ApiError(
    response.status,
    text.slice(0, 500) || `HTTP ${response.status}`,
  )
}

/**
 * Reads from one gateway. The token is asked for on every call, because the
 * gateway replaces it while the page is open.
 */
export class Http {
  constructor(
    readonly base: string,
    private readonly token: () => string,
  ) {}

  send(path: string, options: Options = {}): Promise<Response> {
    const { body, headers, signal, timeoutMs = TIMEOUT_MS } = options
    const timeout = AbortSignal.timeout(timeoutMs)
    return fetch(`${this.base}${path}`, {
      ...(body === undefined ? {} : post(body)),
      headers: { ...headers, Authorization: `Bearer ${this.token()}` },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  }

  async json<T>(path: string, options?: Options): Promise<T> {
    const response = await this.send(path, options)
    if (!response.ok) throw await failure(response)
    const type = response.headers.get('content-type') ?? ''
    if (!type.includes('json')) {
      throw new ApiError(502, `Unexpected ${type || 'response'}`)
    }
    return (await response.json()) as T
  }

  /**
   * A media address from the gateway, made absolute for another host.
   */
  media(url: string): string {
    return url.startsWith('/') ? `${this.base}${url}` : url
  }
}
